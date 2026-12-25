"""JSON request helper for the source host's Python 3."""
import base64
import codecs
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import subprocess as sp
import sys
import tempfile
import time
import uuid

LIMIT = 4 * 1024 * 1024
PREVIEW_BYTES = 256 * 1024
METADATA = {'.repo', '.git'}
SKIP = METADATA | {'node_modules', 'out', 'target', '__pycache__'}
FLAGS = getattr(sp, 'CREATE_NO_WINDOW', 0)
UNDECODABLE = re.compile(r'[\udc80-\udcff]')
GIT_BATCH_SECONDS = 50
COMMIT_ID = re.compile(r'(?:[a-f0-9]{40}|[a-f0-9]{64})')


def file_version(data, meta):
    # The editor sends this opaque token back on save. An identical copy
    # installed by checkout or another editor is a different file.
    h = hashlib.sha256(f'{meta.st_dev}:{meta.st_ino}:'.encode('ascii'))
    h.update(data)
    return h.hexdigest()


def run_git_show(command, timeout, **options):
    """Stop producing a large patch once its preview is full, even on Windows."""
    import queue
    import threading

    completed = queue.Queue()
    deadline = time.monotonic() + timeout
    proc = sp.Popen(command, **options)

    def read(stream):
        try:
            with stream:
                if stream is proc.stdout:
                    data = stream.read(LIMIT + 1)
                else:
                    # Drain diagnostics concurrently so a full pipe cannot stall Git.
                    data = stream.read(2048)
                    while stream.read(65536):
                        pass
            completed.put((stream, data))
        except OSError as exc:
            completed.put((stream, exc))

    try:
        for stream in (proc.stdout, proc.stderr):
            threading.Thread(target=read, args=(stream,), daemon=True).start()
        output = {}
        for _ in range(2):
            stream, data = completed.get(timeout=max(0, deadline - time.monotonic()))
            if isinstance(data, OSError):
                raise data
            if stream is proc.stdout and len(data) > LIMIT:
                # The caller labels this as an incomplete preview.
                return sp.CompletedProcess(command, 0, data, b'')
            output[stream] = data
        code = proc.wait(timeout=max(0, deadline - time.monotonic()))
        return sp.CompletedProcess(command, code, output[proc.stdout], output[proc.stderr])
    except queue.Empty:
        raise sp.TimeoutExpired(command, timeout)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def git(folder, *args, missing_ok=False, report_warnings=False, deadline=None, message=None, raw=False):
    # A listed project can disappear during a sync. Never let Git walk up
    # to its parent and report those changes under the missing project.
    # Git status honors GIT_OPTIONAL_LOCKS starting with Git 2.15. Diff can
    # still rewrite the index stat cache unless autoRefreshIndex is disabled.
    env = dict(os.environ, GIT_CEILING_DIRECTORIES=str(folder.parent), GIT_OPTIONAL_LOCKS='0',
               GIT_TERMINAL_PROMPT='0', LC_MESSAGES='C', LANGUAGE='C')
    # Shells and hooks can also export a different checkout's paths.
    for key in ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
                'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
                'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS',
                'GIT_ICASE_PATHSPECS'):
        env.pop(key, None)
    # Python 3.6 on older BSP hosts predates subprocess.run(capture_output=...).
    preview_op = args[0] in ('show', 'diff')
    timeout = 45 if deadline is None else min(45, deadline - time.monotonic())
    if timeout <= 0:
        raise ValueError('批量查询超时，请单独重试此仓库')
    try:
        run = run_git_show if preview_op else sp.run
        stdin = {'stdin': sp.DEVNULL} if message is None else {'input': message.encode('utf8')}
        p = run(['git', '--no-pager', '-c', 'core.quotePath=false', '-c', 'color.ui=false',
                 '-c', 'log.showSignature=false', '-c', 'diff.autoRefreshIndex=false', *args],
                cwd=str(folder), env=env, stdout=sp.PIPE, stderr=sp.PIPE,
                timeout=timeout, creationflags=FLAGS, **stdin)
    except FileNotFoundError as exc:
        if not folder.is_dir():
            raise ValueError('仓库已移动或无法访问，请刷新 Git') from exc
        raise ValueError('执行端找不到 Git，请检查 Git 安装和 PATH') from exc
    except sp.TimeoutExpired as exc:
        if timeout < 45:
            raise ValueError('批量查询超时，请单独重试此仓库') from exc
        if args[0] == 'status' or args[0] == '--no-optional-locks':
            step = '检查已跟踪文件' if '-uno' in args else '检查工作区和未跟踪文件'
            raise ValueError(step + '超过 45 秒，改动尚未确认') from exc
        if any(op in args[:2] for op in ('commit', 'reset', 'add', 'rm', 'checkout')):
            raise ValueError('Git 写入超过 45 秒，结果未确认，请先核对当前仓库') from exc
        raise ValueError('Git 查询超过 45 秒，请稍后重试') from exc
    if raw:
        if p.returncode:
            detail = p.stderr.decode('utf8', 'replace')[:500].strip()
            if missing_ok:
                low = detail.lower()
                if p.returncode in (1, 128) and any(k in low for k in (
                    'does not exist', 'exists on disk, but not in', 'invalid object name',
                    'bad revision', 'unknown revision', 'not in the index', 'ambiguous argument',
                )):
                    return None
            raise ValueError(detail or f'Git 命令失败（退出码 {p.returncode}）')
        return p.stdout
    if missing_ok and p.returncode == 1:
        return None
    if p.returncode:
        detail = p.stderr.decode('utf8', 'replace')[:500].strip()
        if args[0] == '--no-optional-locks' and '--no-optional-locks' in detail:
            raise ValueError('只读状态查询需要 Git 2.15 或更高版本，请检查执行端的 Git 版本')
        raise ValueError(detail or f'Git 命令失败（退出码 {p.returncode}）')
    if len(p.stdout) > LIMIT:
        if preview_op:
            text = p.stdout[:LIMIT].decode('utf8', 'replace')
            hint = 'git diff --cached' if '--cached' in args else 'git diff'
            if args[0] == 'show':
                rev = args[args.index('--') - 1] if '--' in args and args.index('--') > 1 else args[-1]
                hint = f'git show {rev} --'
            label = '提交内容' if args[0] == 'show' else '差异内容'
            return (f'【{label}超过 4 MiB，预览已截断。可在仓库中运行 {hint} 查看完整内容。】\n'
                    + text + '\n【预览已截断】')
        raise ValueError('结果大于 4 MiB，请缩小范围')
    if report_warnings:
        # Status may still exit successfully after skipping unreadable directories.
        detail = p.stderr.decode('utf8', 'replace').strip()
        # Keep undecodable path bytes distinguishable from a real U+FFFD.
        return p.stdout.decode('utf8', 'surrogateescape'), detail
    return p.stdout.decode('utf8', 'replace')


def child(root, name):
    p = root / name
    try:
        p.resolve().relative_to(root)
    except ValueError:
        raise ValueError('目标超出当前工程')
    return p


def project_directory(root, name):
    if not isinstance(name, str) or '\x00' in name or '\\' in name or re.match('[a-zA-Z]:', name):
        raise ValueError('目录必须是工程相对路径')
    if not name:
        return str(root)
    parts = name.split('/')
    for part in parts:
        if part in ('', '.', '..') or (os.name == 'nt' and (
                ':' in part or part.rstrip(' .') != part)):
            raise ValueError('目录必须是工程相对路径')
    # Check each component before descending, even if a later link points back.
    folder = root
    try:
        for part in parts:
            folder = (folder / part).resolve(strict=True)
            folder.relative_to(root)
    except ValueError:
        raise ValueError('目标超出当前工程')
    except (OSError, RuntimeError) as exc:
        raise ValueError('目录不存在或不可访问') from exc
    if not folder.is_dir() or not os.access(folder, os.X_OK):
        raise ValueError('目录不存在或不可访问')
    return str(folder)


def read(p):
    if not p.is_file() or p.stat().st_size > LIMIT:
        raise ValueError('仅支持 4 MiB 以内普通文件')
    data = p.read_bytes()
    if b'\x00' in data:
        raise ValueError('二进制文件不支持编辑')
    return data


def readonly(p, meta):
    return (not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1
            or not meta.st_mode & 0o222 or not os.access(p, os.W_OK)
            or (hasattr(os, 'geteuid') and meta.st_uid != os.geteuid()))


def read_reply(p, meta, view=None):
    if view not in ('editor', 'head'):
        data = read(p)
        text = data.decode('utf8')
    else:
        info = p.stat() if stat.S_ISLNK(meta.st_mode) else meta
        size = info.st_size
        if not stat.S_ISREG(info.st_mode):
            return dict(problem='special', readonly=True)
        # Do not transfer a whole large file just to show its size. Limit both
        # reads even if the file grows between stat and opening the descriptor.
        large = size > LIMIT
        count = (PREVIEW_BYTES if view == 'head' else 8192) if large else LIMIT + 1
        with p.open('rb') as stream:
            data = stream.read(count)
        if b'\0' in data:
            return dict(problem='binary', size=size, readonly=True)
        if not large and len(data) > LIMIT:
            return dict(problem='large', size=max(size, len(data)), readonly=True)
        try:
            # A prefix may end partway through a UTF-8 character.
            text = codecs.getincrementaldecoder('utf8')().decode(data, final=not large)
        except UnicodeDecodeError:
            return dict(problem='encoding', size=size, readonly=True)
        if large and view == 'head':
            return dict(text=text, size=size, truncated=True, readonly=True)
        if large:
            return dict(problem='large', size=max(size, len(data)), readonly=True)
    return dict(text=text, hash=file_version(data, meta), link=p.is_symlink(),
                readonly=readonly(p, meta))


def open_text(root, name, allow_external_link, expected_link=None, view=None):
    relative = Path(name)
    if relative.anchor or '..' in relative.parts:
        raise ValueError('目标超出当前工程')
    p = root / relative
    target = p.resolve()
    try:
        target.relative_to(root)
    except ValueError:
        # Only a deliberately selected file link may leave the project.
        # Validate the containing directory before inspecting the link itself.
        # A restored tab may follow only the same resolved target it showed before.
        if not allow_external_link and expected_link != str(target):
            raise ValueError('目标超出当前工程') from None
        project_directory(root, '/'.join(relative.parts[:-1]))
        if not p.is_symlink():
            raise ValueError('目标超出当前工程') from None
        if not target.is_file():
            raise ValueError('工程外链接目标不存在或不是普通文件') from None
        return dict(read_reply(target, target.stat(), view), link=True, readonly=True, externalLink=str(target))
    return read_reply(p, p.lstat(), view)


def exact_read(root, name, scope, view=None, *, search_filters=True):
    if not isinstance(name, str) or not isinstance(scope, str) or (scope and not name.startswith(scope + '/')):
        raise ValueError('路径不在当前搜索范围内')
    parts = name.split('/')
    for i, part in enumerate(parts):
        if part in ('', '.', '..') or '\\' in part or '\x00' in part or re.match('[a-zA-Z]:', part):
            raise ValueError('请输入工程相对文件路径')
        if os.name == 'nt':
            device = part.partition('.')[0].rstrip(' ').upper()
            if (part.rstrip(' .') != part or re.search(r'[<>:"|?*\x00-\x1f]', part) or
                    re.fullmatch(r'CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³]', device)):
                raise ValueError('Windows 路径无效')
        component = os.path.normcase(part)
        if component in METADATA:
            raise ValueError('不能直接读取版本管理元数据')
        if search_filters and i < len(parts) - 1 and component in SKIP:
            raise ValueError('路径属于搜索忽略项')
    # Inspect each parent without following links before touching its child.
    p = root
    for i, part in enumerate(parts):
        p = p / part
        meta = p.lstat()
        if stat.S_ISLNK(meta.st_mode) or (os.name == 'nt' and
                meta.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise ValueError('直接打开不支持链接')
        if i < len(parts) - 1 and not stat.S_ISDIR(meta.st_mode):
            raise ValueError('路径中包含非目录项')
    if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1:
        raise ValueError('仅支持非链接普通文件')
    # Windows Path equality ignores case. Compare the actual spelling instead.
    if str(p.resolve(strict=True)) != str(p):
        raise ValueError('请核对路径大小写')
    return read_reply(p, meta, view)


def save(p, q):
    meta = p.lstat()
    data = q['text'].encode()
    if len(data) > LIMIT or b'\0' in data:
        raise ValueError('内容过大或含二进制字符')
    if readonly(p, meta):
        raise ValueError('链接或只读文件，无法保存')
    fd, tmp = tempfile.mkstemp(dir=p.parent, prefix='.wb-')
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        if hasattr(os, 'chown'):
            try:
                os.chown(tmp, meta.st_uid, meta.st_gid)
            except PermissionError:
                pass
        os.chmod(tmp, stat.S_IMODE(meta.st_mode))
        # os.replace keeps the temporary file's identity. Looking it up by
        # destination path after publication could pick up a later writer.
        version = file_version(data, os.stat(tmp))
        # Check identity *after* the potentially slow read. A second editor
        # can replace the path while our descriptor still reads the old file.
        original = file_version(read(p), meta)
        now = p.lstat()
        if (not os.path.samestat(meta, now) or now.st_mtime_ns != meta.st_mtime_ns
                or now.st_mode != meta.st_mode or now.st_nlink != 1
                or now.st_size != meta.st_size or original != q['hash']):
            raise ValueError('文件已被外部修改。草稿仍保留，请复制后重新打开文件比对')
        os.replace(tmp, p)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return version


DISCOVERY_ENTRIES = 4096
DISCOVERY_DIRS = 512
DISCOVERY_PROJECTS = 4096
DISCOVERY_SECONDS = 10
DEPRIORITIZED_PREFIXES = ('external/', 'prebuilts/', 'cts/', 'platform_testing/', 'toolchain/', 'test/')


def ordinary_dir(folder):
    info = folder.lstat()
    return stat.S_ISDIR(info.st_mode) and not (
        os.name == 'nt' and info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def parse_repo_manifest(meta, warn, deadline):
    """Fallback XML parser when .repo/project.list has not been generated yet."""
    import xml.etree.ElementTree as ET

    candidates = [meta / 'manifest.xml', meta / 'manifests' / 'default.xml']
    entry = next((p for p in candidates if p.exists()), None)
    if entry is None:
        return None
    boundary = meta.resolve()
    manifests_root = (meta / 'manifests').resolve()
    seen, paths = set(), []
    remaining = LIMIT

    def visit(xml_path):
        nonlocal remaining
        if len(seen) >= 64 or remaining <= 0 or time.monotonic() >= deadline:
            warn('Repo XML 清单检查达到上限')
            return
        try:
            real = xml_path.resolve(strict=True)
            real.relative_to(boundary)
            if xml_path != entry:
                real.relative_to(manifests_root)
            if real in seen:
                return
            seen.add(real)
            if not real.is_file() or real.stat().st_size > remaining:
                warn(f'清单文件过大或类型异常，已跳过 {xml_path.name}')
                return
            with real.open('rb') as stream:
                raw = stream.read(remaining + 1)
            remaining -= len(raw)
            if remaining < 0:
                warn('Repo XML 清单合计超过 4 MiB')
                return
            text = raw.decode('utf-8-sig')
            if '<!DOCTYPE' in text:
                warn(f'清单包含不支持的文档类型，已跳过 {xml_path.name}')
                return
            root_elem = ET.fromstring(text)
        except (OSError, ValueError, RuntimeError, ET.ParseError):
            warn(f'清单文件缺失、越界或解析失败，已跳过 {xml_path.name}')
            return
        for child_elem in root_elem:
            if len(paths) >= DISCOVERY_PROJECTS or time.monotonic() >= deadline:
                warn('Repo XML 清单检查达到上限')
                return
            if child_elem.tag == 'include':
                inc = child_elem.attrib.get('name', '').strip()
                if inc and not Path(inc).anchor and '\\' not in inc and '..' not in inc.split('/'):
                    visit(meta / 'manifests' / inc)
                else:
                    warn('Repo XML 包含无效的 include 路径')
            elif child_elem.tag == 'project':
                rel = (child_elem.attrib.get('path') or child_elem.attrib.get('name') or '').strip()
                if rel:
                    paths.append(rel)
                if not rel or child_elem.find('project') is not None:
                    warn('Repo XML 包含无法识别或嵌套的项目')
            elif child_elem.tag in ('remove-project', 'extend-project', 'submanifest'):
                warn('Repo XML 仅解析 project 和 include，部分项目需核对')

    visit(entry)
    if (meta / 'local_manifests').is_dir() or (meta / 'local_manifest.xml').exists():
        warn('另有本地 Repo 清单，请核对未列出的项目')
    return paths


def repo_projects(folder, timeout, warn, deadline):
    """Repo's local checkout list avoids starting the launcher for each refresh."""
    meta = folder / '.repo'
    listing = meta / 'project.list'
    try:
        info = listing.lstat()
    except FileNotFoundError:
        # Only the user's configured launcher is eligible. Never add checkout
        # directories to the executable search path when opening a project.
        repo_cmd = shutil.which('repo')
        if repo_cmd:
            candidate = Path(repo_cmd).resolve()
            try:
                candidate.relative_to(folder)
            except ValueError:
                repo_cmd = str(candidate)
            else:
                repo_cmd = None
        if not repo_cmd:
            parsed = parse_repo_manifest(meta, warn, deadline)
            if parsed is not None:
                if not parsed:
                    raise ValueError('Repo 清单为空')
                return 'manifest.xml', parsed
            raise ValueError('缺少 project.list，未找到 repo 命令')
        if timeout <= 0:
            raise ValueError('repo 查询时间已用完')
        result = sp.run([repo_cmd, 'list', '-p'], cwd=str(folder), stdin=sp.DEVNULL,
                        stdout=sp.PIPE, stderr=sp.PIPE, timeout=timeout, creationflags=FLAGS)
        if result.returncode:
            detail = result.stderr[:256].decode('utf8', 'replace').strip()
            raise ValueError(f'repo list -p 失败（{result.returncode}）{detail}')
        raw, source = result.stdout, 'repo list -p'
    else:
        if stat.S_ISLNK(info.st_mode) or (os.name == 'nt' and
                                         info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            real = listing.resolve(strict=True)
            try:
                real.relative_to(meta.resolve())
            except ValueError:
                raise ValueError('project.list 链接超出 .repo 目录')
            info = real.lstat()
            listing = real
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('project.list 不是普通文件')
        with listing.open('rb') as stream:
            raw, source = stream.read(LIMIT + 1), 'project.list'
    if len(raw) > LIMIT:
        raise ValueError('Repo 清单超过 4 MiB')
    if not raw.strip():
        raise ValueError('Repo 清单为空')
    # Check UTF-8 validity line-by-line only if surrogate bytes appear; reject a wholly invalid binary file.
    text = raw.decode('utf-8-sig', 'surrogateescape')
    lines = []
    for line in text.split('\n'):
        if UNDECODABLE.search(line):
            warn('Repo 清单中有非 UTF-8 路径，已跳过')
        elif line.rstrip('\r'):
            lines.append(line.rstrip('\r'))
    if not lines:
        raise ValueError('Repo 清单不是有效的 UTF-8 文本')
    return source, lines


def discover(root, hints=()):
    """Bounded checkout discovery. Only in-project paths are eligible for status."""
    deadline = time.monotonic() + DISCOVERY_SECONDS
    sources, warnings, scopes = {}, [], []
    checked, directories, names = {}, {}, {}
    projects_left, launcher_left = DISCOVERY_PROJECTS, 3

    def warn(message):
        if message not in warnings:
            if len(warnings) < 5:
                warnings.append(message)
            elif len(warnings) == 5:
                warnings.append('另有未检查的路径，请缩小工程范围')

    def marker(folder):
        # .git can be a file (worktree/submodule) or a link (Android Repo).
        # Git status separately verifies the repository and reports broken markers.
        if folder not in checked:
            try:
                (folder / '.git').lstat()
                checked[folder] = True
            except (FileNotFoundError, NotADirectoryError):
                checked[folder] = False
            except OSError as exc:
                warn(f'无法检查 {folder} 的 .git：{exc}')
                checked[folder] = False
        return checked[folder]

    def record(folder, source):
        if marker(folder):
            name = names.setdefault(folder, folder.relative_to(root).as_posix())
            if source in ('project.list', 'repo list -p', 'manifest.xml') or name not in sources:
                sources[name] = source
            return True
        return False

    def locate(base, name, hint=False):
        # Validate relative components before descending, including prefixes of
        # stale manifest entries. Do not follow directory links out of the tree.
        if not isinstance(name, str) or len(name) > 4096:
            return False
        parts = name.split('/')
        if (len(parts) > 64 or '\\' in name or '\0' in name or
                re.match(r'^[a-zA-Z]:', name) or any(
                    not part or part == '..' or os.path.normcase(part) in METADATA or
                    (os.name == 'nt' and part != '.' and
                     (':' in part or part.rstrip(' .') != part)) for part in parts)):
            return False
        folder = base
        for part in parts[:-1] if hint else parts:
            if part == '.':
                continue
            folder = folder / part
            ok = directories.get(folder)
            if ok is None:
                if time.monotonic() >= deadline:
                    return False
                try:
                    ok = ordinary_dir(folder)
                except OSError:
                    ok = False
                directories[folder] = ok
            if not ok:
                return False
            if hint:
                record(folder, '文件路径')
        return folder

    def read_projects(base):
        nonlocal projects_left, launcher_left
        meta = base / '.repo'
        try:
            if not ordinary_dir(meta):
                warn(f'已跳过非常规目录 {meta}')
                return
        except FileNotFoundError:
            return
        except OSError as exc:
            warn(f'无法检查 {meta}：{exc}')
            return
        started = time.monotonic()
        try:
            source, paths = repo_projects(base, min(launcher_left, deadline - started), warn, deadline)
        except sp.TimeoutExpired:
            warn(f'{meta} 的 repo list -p 超时')
            return
        except (ValueError, OSError, RuntimeError) as exc:
            warn(f'{meta}：{exc}')
            return
        finally:
            launcher_left -= time.monotonic() - started
        if source not in scopes:
            scopes.append(source)
        # Ensure active BSP subtrees (device, hardware, kernel, packages, system, vendor)
        # are checked before hundreds of alphabetical external/* and prebuilts/* entries.
        ordered = sorted(
            (p for p in paths if p),
            key=lambda p: 1 if p.startswith(DEPRIORITIZED_PREFIXES) else 0,
        )
        skipped = 0
        for path in ordered:
            if projects_left <= 0 or time.monotonic() >= deadline:
                warn('Repo 清单检查达到上限，请缩小工程范围')
                break
            projects_left -= 1
            folder = locate(base, path)
            if not folder or not record(folder, source):
                skipped += 1
        if skipped:
            warn(f'{meta} 有 {skipped} 项无效、未检出或无法访问')

    parent = None
    root_repo = record(root, '工程根')

    if not isinstance(hints, (list, tuple)):
        raise ValueError('仓库定位路径必须是列表')
    if hints:
        scopes.append('文件路径')
        if len(hints) > 32:
            warn('仅检查前 32 个文件路径')
        for name in hints[:32]:
            if time.monotonic() >= deadline or not locate(root, name, hint=True):
                warn('部分文件路径无法定位仓库')

    # Breadth-first, so a large vendor subtree cannot consume every slot
    # before sibling Android roots are seen. Never walk an entire BSP.
    # A single Git worktree is common on older BSP hosts. Inspect only its
    # immediate children plus the explicit file hints, never its full tree.
    depth_limit = 1 if root_repo else 4
    limit_notice = '目录探测达到上限，请定位具体文件或缩小工程范围'
    queue, entries_left = [(root, 0)], DISCOVERY_ENTRIES
    for folder, depth in queue:
        if time.monotonic() >= deadline:
            warn('发现仓库超时，请缩小工程范围')
            break
        found = record(folder, '目录探测')
        if depth <= 1 or (not root_repo and depth <= 2):
            if not (depth and found):
                read_projects(folder)
        if depth >= depth_limit or (depth and found):
            continue
        if not entries_left:
            warn(limit_notice)
            continue
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    if not entries_left or time.monotonic() >= deadline:
                        warn(limit_notice)
                        break
                    entries_left -= 1
                    if os.path.normcase(entry.name) in SKIP:
                        continue
                    try:
                        if not entry.is_dir(follow_symlinks=False):
                            continue
                        if os.name == 'nt':
                            st = entry.stat(follow_symlinks=False)
                            if st.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                                continue
                    except OSError as exc:
                        warn(f'无法检查 {entry.path}：{exc}')
                        continue
                    if UNDECODABLE.search(entry.name):
                        warn('已跳过非 UTF-8 目录名，请在执行端核对')
                        continue
                    child_path = Path(entry.path)
                    # Manifest checkouts are already recorded and never walked into.
                    # Do not let 400+ external/* projects exhaust DISCOVERY_DIRS.
                    if checked.get(child_path) is True:
                        continue
                    if len(queue) >= DISCOVERY_DIRS:
                        entries_left = 0
                        warn(limit_notice)
                        break
                    queue.append((child_path, depth + 1))
        except OSError as exc:
            warn(f'无法列出 {folder}：{exc}')

    if not root_repo and 'project.list' not in scopes and 'manifest.xml' not in scopes and 'repo list -p' not in scopes:
        # A nested checkout does not account for changes in the containing tree.
        # Offer to reopen the parent without querying outside the project.
        for ancestor in list(root.parents)[:32]:
            if time.monotonic() >= deadline:
                break
            if marker(ancestor):
                parent = str(ancestor)
                warn(f'当前工程位于上级仓库内，请打开仓库根目录 {parent} 查看完整改动')
                break

    scopes.append('根目录和一级子目录' if root_repo else '根目录及最多 4 层子目录（子仓内不递归）')
    result = dict(dirs=list(sources), scope=' · '.join(scopes), sources=sources,
                  warnings=warnings, partial=bool(warnings), batch=True)
    if parent:
        result['parentRoot'] = parent
    return result


def git_folder(root, name):
    # A directory from an earlier scan may now be a link to a sibling checkout.
    # Match discovery's rules without rejecting .git files or links inside it.
    if name in ('', '.'):
        return root
    if (not isinstance(name, str) or Path(name).anchor or
            any(part in ('', '.', '..') or (os.name == 'nt' and part.rstrip(' .') != part)
                for part in name.split('/')) or
            (os.name == 'nt' and ('\\' in name or ':' in name))):
        raise ValueError('仓库路径无效，请刷新 Git')
    folder = root
    try:
        for part in name.split('/'):
            folder = folder / part
            if not ordinary_dir(folder):
                raise ValueError('仓库目录已变化，请刷新 Git')
        (folder / '.git').lstat()
    except OSError as exc:
        raise ValueError('仓库已移动或无法访问，请刷新 Git') from exc
    return folder


def resolve_git_dir(folder):
    """Locate the actual Git metadata directory (.git dir, symlink, or gitdir file)."""
    dot = folder / '.git'
    try:
        info = dot.lstat()
    except OSError:
        return None
    if stat.S_ISREG(info.st_mode):
        try:
            with dot.open('rb') as stream:
                raw = stream.read(4097)
        except OSError:
            return None
        if len(raw) > 4096 or not raw.startswith(b'gitdir:'):
            return None
        target = raw[7:].strip().decode('utf8', 'surrogateescape')
        if UNDECODABLE.search(target):
            return None
        git_dir = Path(target)
        return git_dir if git_dir.is_absolute() else (folder / git_dir)
    if stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        return dot if dot.is_dir() else None
    return None


def read_head_branch(folder):
    """Read HEAD directly to avoid status --branch commit-graph ahead/behind walks on Git < 2.23."""
    git_dir = resolve_git_dir(folder)
    if git_dir is None:
        return None
    try:
        path = git_dir / 'HEAD'
        if not stat.S_ISREG(path.lstat().st_mode):
            return None
        with path.open('rb') as stream:
            raw = stream.read(1025)
        if len(raw) > 1024:
            return None
        head = raw.strip().decode('utf8', 'surrogateescape')
    except OSError:
        return None
    if head.startswith('ref:'):
        ref = head[4:].strip()
        branch_name = ref[11:] if ref.startswith('refs/heads/') else ref
        return '分支名不是 UTF-8' if UNDECODABLE.search(branch_name) else branch_name
    if re.fullmatch(r'[0-9a-fA-F]{40,64}', head):
        return f'HEAD ({head[:8].lower()})'
    return None


def local_branches(folder):
    """Read the current HEAD, local branches and already fetched remote refs."""
    current = read_head_branch(folder) or ''
    rows, _ = git(folder, 'for-each-ref', '--format=%(refname)%09%(objectname:short)%09%(symref)',
                  'refs/heads', 'refs/remotes', report_warnings=True)
    branches, tracking = [], []
    for row in rows.split('\n'):
        fields = row.split('\t')
        if len(fields) != 3 or fields[2] or UNDECODABLE.search(row):
            continue
        ref, revision, _ = fields
        if ref.startswith('refs/heads/'):
            branches.append(dict(name=ref[len('refs/heads/'):], revision=revision))
        elif ref.startswith('refs/remotes/'):
            remote, _, name = ref[len('refs/remotes/'):].partition('/')
            if remote and name and name != 'HEAD' and not name.startswith('-'):
                tracking.append(dict(ref=ref, name=name, revision=revision))
    local = {branch['name'] for branch in branches}
    return dict(current=current, detached=current.startswith('HEAD ('), branches=branches,
                tracking=[row for row in tracking if row['name'] not in local and row['name'] != current])


def switch_branch(folder, requested, remote_ref=None):
    """Use an exact, freshly listed ref only when the complete worktree is clean."""
    if (not isinstance(requested, str) or not requested or requested.startswith('-') or
            len(requested) > 1024 or UNDECODABLE.search(requested)):
        raise ValueError('目标分支无效，请重新选择')
    info = local_branches(folder)
    if remote_ref is not None:
        if not any(row['name'] == requested and row['ref'] == remote_ref for row in info['tracking']):
            raise ValueError('远程分支已变化或本地分支已存在，请刷新分支列表')
    elif not any(row['name'] == requested for row in info['branches']):
        raise ValueError('目标本地分支不存在或已变化，请刷新分支列表')
    if info['current'] == requested:
        return dict(branch=requested, changed=False)

    # Treat staged, unstaged, conflicted and untracked paths alike. Git's
    # normal untracked mode reports a whole untracked directory as one item,
    # avoiding a costly recursive walk through large BSP trees.
    dirty = git(folder, 'status', '--porcelain=v1', '-z', '--untracked-files=normal')
    if dirty:
        count = len([entry for entry in dirty.split('\0') if entry])
        raise ValueError(f'工作区有 {count} 项未提交改动，已阻止切换分支。请先自行提交或处理改动后重试')

    if remote_ref is not None:
        # -b refuses to replace a branch created since the listing. Never fetch here.
        git(folder, 'checkout', '--quiet', '--track', '-b', requested, remote_ref)
    else:
        git(folder, 'checkout', '--quiet', '--no-guess', requested)
    current = read_head_branch(folder)
    if current != requested:
        raise ValueError('Git 命令已返回，但当前分支未能核实，请刷新 Git 状态')
    return dict(branch=current, changed=True)


def precommit_header(folder):
    """Summarize target branch and base HEAD commit above a repo-level staged diff."""
    lines = []
    branch_name = read_head_branch(folder)
    if branch_name:
        lines.append(f'分支: {branch_name}')
    try:
        base = git(folder, '-c', 'log.mailmap=false', 'log', '-1', '--no-decorate',
                   '--date=short', '--encoding=UTF-8', '--format=%h %ad %an · %s',
                   'HEAD', '--').strip()
        if base:
            lines.append(f'基线: {base}')
    except ValueError:
        if git(folder, 'rev-parse', '--quiet', '--verify', 'HEAD', missing_ok=True) is None:
            lines.append('基线: 尚无初始提交（将创建首个提交）')
    return '\n'.join(lines)


def index_identity(folder):
    """Detect an index replacement without hashing the entire BSP index on each read."""
    meta = resolve_git_dir(folder)
    if meta is None:
        raise ValueError('未识别 Git 仓库，请刷新后重试')
    if meta is None:
        raise ValueError('未找到 Git 仓库，请刷新')
    repo = meta.stat()
    try:
        with (meta / 'index').open('rb') as stream:
            info = os.fstat(stream.fileno())
            # Include Git's index trailer for changes with identical size and timestamps.
            stream.seek(max(0, info.st_size - 32))
            token = (info.st_ino, info.st_mtime_ns, info.st_size, stream.read(32).hex())
    except FileNotFoundError:
        token = None  # Empty repository with no index yet.
    return hashlib.sha256(repr((repo.st_dev, repo.st_ino, token)).encode('ascii')).hexdigest()


def current_tip(folder, deadline=None):
    return (git(folder, 'rev-parse', '--quiet', '--verify', 'HEAD', missing_ok=True,
                deadline=deadline) or '').strip()


def changes(p, tracked_only=False, report_warnings=False, branch=False, deadline=None,
            write_snapshot=False, names=()):
    mode = '-uno' if tracked_only else '-uall' if names else '-unormal'
    write_snapshot = write_snapshot and report_warnings and branch and not tracked_only and not names
    initial_index = index_identity(p) if write_snapshot else None
    fast_branch = read_head_branch(p) if branch else None
    # Fall back to status --branch only when .git/HEAD could not be read directly.
    need_git_branch = branch and fast_branch is None
    args = ['-c', 'status.aheadBehind=false', 'status', '--branch'] if need_git_branch else ['status']
    # Old Git silently ignores GIT_OPTIONAL_LOCKS. Require explicit support for
    # read-only status, without imposing this version check on history or diffs.
    paths = ['--'] + [':(literal)' + name for name in names] if names else []
    text, warning = git(p, '--no-optional-locks', *args, '--porcelain', '-z', mode, *paths,
                        report_warnings=True, deadline=deadline)
    if need_git_branch and text.startswith('## '):
        header, _, text = text.partition('\x00')
        branch_name = header[3:].split('...', 1)[0]
        # Porcelain v1 has used both prefixes for unborn branches.
        branch_name = re.sub(r'^(No commits yet on|Initial commit on) ', '', branch_name)
        if UNDECODABLE.search(branch_name):
            branch_name = '分支名不是 UTF-8'
    else:
        branch_name = fast_branch or ''
        if fast_branch is not None and read_head_branch(p) != fast_branch:
            branch_name = ''
            warning = ('查询期间分支已变化，请刷新 Git 核对结果\n' + warning).strip()
    fields = iter(text.split('\x00'))
    out, skipped = [], 0
    for field in fields:
        if not field:
            continue
        state, name = field[:2], field[3:]
        old = next(fields) if any(c in state for c in 'RC') else ''
        if UNDECODABLE.search(name) or UNDECODABLE.search(old):
            skipped += 1
            continue
        out.append(dict(state=state, name=name, old=old))
    if skipped:
        message = f'有 {skipped} 项路径不是 UTF-8，为避免打开错误文件已跳过，请在执行端核对'
        if not report_warnings:
            raise ValueError(message)
        warning = (message + '\n' + warning).strip()
    if not report_warnings:
        return out
    result = dict(items=out, warning=warning if len(warning) <= 500 else warning[:499] + '…')
    if branch:
        result['branch'] = branch_name
    if write_snapshot and out and not warning and branch_name:
        # Do not spawn an extra rev-parse for each of thousands of clean repositories.
        tip = current_tip(p, deadline)
        if initial_index != index_identity(p) or read_head_branch(p) != branch_name:
            result['warning'] = '查询期间暂存区或分支已变化，请刷新后核对'
        else:
            result['snapshot'] = dict(branch=branch_name, tip=tip, index=initial_index)
    return result


def validate_file_name(name):
    if (not isinstance(name, str) or not name or '\0' in name or Path(name).anchor or
            UNDECODABLE.search(name) or any(part in ('', '.', '..') or part.lower() == '.git'
                                            for part in name.split('/')) or
            (os.name == 'nt' and ('\\' in name or ':' in name or
                                   any(part.rstrip(' .') != part for part in name.split('/'))))):
        raise ValueError('Git 文件路径无效，请刷新')


def check_snapshot(folder, expected):
    branch = read_head_branch(folder)
    if (not isinstance(expected, dict) or not branch or branch == '分支名不是 UTF-8' or
            expected.get('branch') != branch or expected.get('index') != index_identity(folder) or
            expected.get('tip') != current_tip(folder)):
        raise ValueError('分支、基线或暂存区已变化，请刷新 Git 后重新核对')


def change_index(folder, q):
    names = q.get('names')
    if not isinstance(names, list) or not names:
        raise ValueError('请选择要处理的文件')
    for name in names:
        validate_file_name(name)
    if sum(len(n.encode('utf8')) + 16 for n in names) > (26000 if os.name == 'nt' else 524288):
        raise ValueError('一次选择的路径过多，请分批处理')
    adding = q['op'] == 'stageFiles'
    expected = q.get('expected')
    check_snapshot(folder, expected)
    for name in names:
        # Even a literal Git pathspec for a directory includes all its children.
        path = folder / name
        parent = folder
        for part in name.split('/')[:-1]:
            parent = parent / part
            if parent.is_symlink() or (parent.exists() and
                                       (not ordinary_dir(parent) or (parent / '.git').exists())):
                raise ValueError('路径跨越链接或子仓库，请刷新 Git')
        if path.is_dir() and not path.is_symlink():
            raise ValueError('请选择具体文件，目录和子模块请在对应仓库处理')
    # Unstaging a rename restores both sides. Get the old path from Git, not the caller.
    status = changes(folder, tracked_only=not adding, report_warnings=True, names=names if adding else ())
    if status['warning']:
        raise ValueError(status['warning'])
    by_name = {a['name']: a for a in status['items']}
    selected = set(names)
    for name in names:
        item = by_name.get(name)
        state = item['state'] if item else '  '
        if state in ('DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'):
            raise ValueError('请先解决合并冲突')
        if (adding and state[1] == ' ') or (not adding and state[0] in ' ?'):
            raise ValueError('文件状态已变化，请刷新 Git 后核对')
        if not adding and state[0] == 'R':
            validate_file_name(item['old'])
            selected.add(item['old'])
    paths = [':(literal)' + name for name in sorted(selected)]
    check_snapshot(folder, expected)
    if adding:
        git(folder, 'add', '-A', '--', *paths)
    elif expected['tip']:
        git(folder, 'reset', '-q', 'HEAD', '--', *paths)
    else:
        git(folder, 'rm', '--cached', '-q', '-f', '--', *paths)
    return dict(changed=True)


def commit_staged(folder, q):
    message = q.get('message')
    if not isinstance(message, str) or not message.strip() or '\0' in message:
        raise ValueError('请填写提交说明')
    expected = q.get('expected')
    check_snapshot(folder, expected)
    if expected['branch'].startswith('HEAD ('):
        raise ValueError('当前为分离 HEAD，请先切换分支')
    meta = resolve_git_dir(folder)
    if meta is None:
        raise ValueError('未识别 Git 仓库，请刷新后重试')
    if any((meta / name).exists() for name in ('MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
                                                'rebase-merge', 'rebase-apply', 'sequencer')):
        raise ValueError('仓库有尚未结束的合并或变基操作，请在终端完成后刷新')
    if git(folder, 'ls-files', '--unmerged', '-z'):
        raise ValueError('请先解决合并冲突')
    if not git(folder, 'diff', '--cached', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--'):
        raise ValueError('没有已暂存的改动')
    check_snapshot(folder, expected)
    # No pathspec, -a, --amend or --no-verify. Read the message on stdin, including newlines.
    git(folder, 'commit', '--quiet', '--cleanup=whitespace', '-F', '-', message=message)
    try:
        tip = current_tip(folder)
    except (OSError, ValueError) as exc:
        raise ValueError('提交结果未确认，请核对当前分支与最新提交') from exc
    if not tip or tip == expected['tip'] or read_head_branch(folder) != expected['branch']:
        raise ValueError('提交结果未确认，请核对当前分支与最新提交')
    return dict(tip=tip)


def batch_changes(root, paths, tracked_only, report_warnings, branch, write_snapshot=False):
    """Run bounded parallel status checks on the source host to cut N+1 SSH round-trips."""
    import concurrent.futures

    if not isinstance(paths, list) or not 1 <= len(paths) <= 4:
        raise ValueError('批量仓库数量无效')
    deadline = time.monotonic() + GIT_BATCH_SECONDS

    def check_one(rel):
        try:
            if time.monotonic() >= deadline:
                raise ValueError('批量查询超时，请单独重试此仓库')
            folder = git_folder(root, rel)
            return dict(path=rel, data=changes(folder, tracked_only, report_warnings, branch, deadline,
                                               write_snapshot))
        except Exception as exc:
            return dict(path=rel, error=str(exc))

    if len(paths) == 1:
        return [check_one(rel) for rel in paths]
    # Wait once for the batch, not once per repository. A stalled filesystem
    # read can outlive its caller. The deadline check in git() prevents a late
    # worker from then starting another expensive status scan.
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=2)
    try:
        jobs = [pool.submit(check_one, rel) for rel in paths]
        done, pending = concurrent.futures.wait(jobs, timeout=max(0, deadline - time.monotonic()))
        for job in pending:
            job.cancel()
        return [job.result() if job in done else
                dict(path=rel, error='批量查询超时，请单独重试此仓库')
                for rel, job in zip(paths, jobs)]
    finally:
        pool.shutdown(wait=False)


def input_closed():
    # One search at a time. The caller waits for a reply before sending
    # another line, so readability during a search signals cancellation.
    fd = sys.stdin.fileno()
    if os.name == 'nt':
        import _winapi
        import msvcrt
        try:
            return bool(_winapi.PeekNamedPipe(msvcrt.get_osfhandle(fd), 0)[0])
        except BrokenPipeError:
            return True
    import select
    return bool(select.select([fd], [], [], 0)[0])


def original_offset(line, position, offset=0):
    # A lowercase hit can even start inside the expansion of one code point.
    # Skip whole blocks first so a long line does not require a Python loop
    # over every character before the hit.
    for start in range(offset, len(line), 4096):
        block = line[start:start+min(position+1, 4096)]
        width = len(block.lower())
        if position < width:
            if width == len(block):
                return start + position
            for index, char in enumerate(block, start):
                position -= len(char.lower())
                if position < 0:
                    return index
        position -= width
    return len(line)


def content_lines(text, term):
    # A normalized editor line can contain only a final LF.
    if '\r' in term or term.find('\n', 0, -1) >= 0:
        return
    trailing_lf = term.endswith('\n')

    # Overlap adjacent blocks so a literal can span the boundary. Greek
    # capital sigma needs context from both sides, even across long runs
    # of combining marks. Fold the whole file for sigma-sensitive queries.
    step = max(128 * 1024, len(term))
    if ('σ' in term or 'ς' in term) and 'Σ' in text:
        step = len(text)
    original, counted, number = 0, 0, 1
    normalized = False
    while original < len(text):
        boundary = min(original + step, len(text))
        block = text[original:boundary + len(term) - 1]
        folded = block.lower()
        at = folded.find(term)
        if at >= 0 and not normalized:
            # Most files do not match. Normalize only after the first hit,
            # then retry this block with the CRLF pairs accounted for.
            normalized = True
            if '\r' in text:
                if len(text) > step:
                    yield number, '', -1  # check the budget before normalization
                # A literal ending in LF can match earlier CR/CRLF lines
                # after normalization. Revisit them only for that query.
                original = 0 if trailing_lf else original - text.count('\r\n', 0, original)
                text = text.replace('\r\n', '\n').replace('\r', '\n')
                continue
        expanded = len(folded) != len(block)
        offset = 0
        while at >= 0:
            hit = (original_offset(text, at - offset, original) if expanded
                   else original + at - offset)
            number += text.count('\n', counted, hit)
            start = max(counted, text.rfind('\n', counted, hit) + 1)
            end = text.find('\n', hit)
            if end < 0:
                end = len(text)
            yield number, text[start:end + trailing_lf], hit - start
            # Resume after the entire matching line, even across blocks.
            counted = original = end + 1
            number += 1
            if original >= boundary:
                break
            offset = folded.find('\n', at) + 1
            at = folded.find(term, offset)
        original = max(original, boundary)
        if original < len(text):
            yield number, '', -1  # let the caller check for cancellation


def search(root, q, cancelled=None):
    term = q['term']
    content = q.get('content')
    if not content and ('/' in term or '\\' in term):
        term = term.replace('\\', '/')
        # Clean pasted relative fragments only. Keep '..' literal and the
        # last component intact, including a trailing slash or hidden name.
        if not term.startswith('/') and not re.match(r'^[a-zA-Z]:', term):
            *folders, name = term.split('/')
            term = '/'.join([p for p in folders if p not in ('', '.')] + [name])
    if not term:
        raise ValueError('请输入搜索内容')
    # A cleaned './name' gets the same filtering and ranking as 'name'.
    by_path = not content and '/' in term
    original_term = term
    typed_name = term.rsplit('/', 1)[-1] if by_path else term
    term = term.lower()
    result = []
    skipped = 0
    deadline = time.monotonic() + 10

    next_check = 0

    def stop_reason():
        nonlocal next_check
        now = time.monotonic()
        if cancelled is not None and now >= next_check:
            if cancelled():
                return 'cancelled'
            next_check = now + 0.025
        if now > deadline:
            return 'timeout'

    def path_order(rel):
        rank, spelling = targets.get(rel.lower(), (2, None))
        return rank, rel != spelling

    def finish(reason=''):
        if reason == 'cancelled':
            result.clear()
        elif by_path:
            result.sort(key=lambda row: path_order(row[0]))
        elif not content:
            # Stable partition across visited directories, including a hit
            # at the truncation boundary. Do not scan ahead for more hits.
            result.sort(key=lambda row: row[0].rsplit('/', 1)[-1].lower() != term)
        if skipped and not reason:
            reason = 'io'
        return dict(items=result[:200], partial=bool(reason), reason=reason, skipped=skipped)

    def file_order(entry):
        name = entry.name.lower()
        rank = path_order(prefix + entry.name) if by_path else name != term
        # Within one directory startup.S and startup.s can be different files,
        # even when the pasted parent directory uses a different spelling.
        return (rank, name, entry.name != typed_name, entry.name)

    def collect_names():
        # Files have passed the entry checks. No further I/O is needed, even
        # if enumeration timed out before the directory was fully read.
        files.sort(key=file_order)
        for entry in files:
            rel = prefix + entry.name
            # Once full, only an exact path can displace an earlier hit.
            if len(result) > 200 and rel.lower() not in targets:
                break
            result.append([rel, 1, ''])
            if len(result) > 200:
                break

    # Close the directory before descending.
    scope = q.get('scope', '')
    targets = {}
    reason = stop_reason()
    if reason:
        return finish(reason)
    try:
        exists = root.is_absolute() and root.is_dir()
        reason = stop_reason()
        if reason:
            return finish(reason)
        if not exists:
            raise ValueError('请输入存在的工程绝对路径')
        root = root.resolve()
    except OSError as exc:
        reason = stop_reason()
        if reason:
            return finish(reason)
        raise ValueError('工程目录不存在或不可访问') from exc
    reason = stop_reason()
    if reason:
        return finish(reason)
    if q.get('path', '') != '':
        child(root, q['path'])
    folder = root
    if not isinstance(scope, str):
        raise ValueError('搜索范围必须是工程内目录')
    if scope:
        # A scoped search can stall before scandir, even on its first lookup.
        reason = stop_reason()
        if reason:
            return finish(reason)
        for part in scope.split('/'):
            if (part in ('', '.', '..') or os.path.normcase(part) in SKIP or '\\' in part or
                    (os.name == 'nt' and (':' in part or part.rstrip(' .') != part))):
                raise ValueError('搜索范围无效或属于忽略目录')
            folder = folder / part
            try:
                info = folder.lstat()
            except OSError as exc:
                reason = stop_reason()
                if reason:
                    return finish(reason)
                raise ValueError('搜索目录不存在或不可访问') from exc
            reason = stop_reason()
            if reason:
                return finish(reason)
            if not stat.S_ISDIR(info.st_mode) or (os.name == 'nt' and
                    info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                raise ValueError('请在普通目录搜索，链接或文件不支持')
        child(root, scope)
    prefix = scope + '/' if scope else ''
    # A pasted path can be relative to either the project or the scope.
    # Follow only eligible entries returned by scandir, never the query.
    if by_path:
        targets = {prefix.lower() + term: (1, prefix + original_term), term: (0, original_term)}
    preferred = []
    pending = [(str(folder), prefix)]
    while pending or preferred:
        reason = stop_reason()
        if reason:
            return finish(reason)
        folder, prefix = (preferred or pending).pop()
        lower_prefix = prefix.lower() if by_path else ''
        dirs = []
        files = []
        try:
            with os.scandir(folder) as entries:
                reason = stop_reason()
                if reason:
                    return finish(reason)
                for entry in entries:
                    reason = stop_reason()
                    if reason:
                        break
                    try:
                        if UNDECODABLE.search(entry.name):
                            skipped += 1
                            continue
                        if entry.name.startswith('.') and os.path.normcase(entry.name) in METADATA:
                            continue
                        if entry.is_symlink():
                            continue
                        meta = entry.stat(follow_symlinks=False) if os.name == 'nt' else None
                        if meta is not None and meta.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            if os.path.normcase(entry.name) not in SKIP:
                                dirs.append(entry)
                        else:
                            name = prefix + entry.name if by_path else entry.name
                            if (content or term in name.lower()) and entry.is_file(follow_symlinks=False):
                                if content:
                                    # Windows already has the size. POSIX DirEntry
                                    # can reuse a cached stat when d_type is unknown.
                                    files.append((name, meta.st_size) if meta is not None else entry)
                                    continue
                                files.append(entry)
                                # Only the first 201 names of a directory can ever
                                # contribute to the final ranking or overflow flag.
                                # Trim in batches, still checking every later entry.
                                if len(files) == 2048:
                                    files.sort(key=file_order)
                                    del files[201:]
                    except OSError:
                        skipped += 1
        except OSError:
            # Enumeration may fail partway through a directory. Keep the
            # entries already collected and mark the search as incomplete.
            skipped += 1
        reason = reason or stop_reason()
        if reason:
            if reason == 'timeout' and not content:
                collect_names()
            return finish(reason)
        if by_path:
            # Promote at most one branch per next component. A parent can
            # already contain 201 matches; never visit unrelated subtrees
            # once full, even when an exact path has yet to be checked.
            parts = {}
            for target, (_, spelling) in targets.items():
                if target.startswith(lower_prefix):
                    part, _, rest = target[len(lower_prefix):].partition('/')
                    if rest:
                        # Prefer the spelling pasted by the user among
                        # case-sensitive siblings, then fall back as before.
                        parts[part] = spelling.split('/')[prefix.count('/')]
            spellings = set(parts.values())
            dirs.sort(key=lambda e: (e.name.lower(), e.name in spellings, e.name), reverse=True)
            for d in dirs:
                child_dir = (d.path, prefix+d.name+'/')
                name = d.name.lower()
                if name in parts:
                    preferred.append(child_dir)
                    del parts[name]
                elif len(result) <= 200:
                    pending.append(child_dir)
        else:
            dirs.sort(key=lambda e: (e.name.lower(), e.name), reverse=True)
            pending.extend((d.path, prefix+d.name+'/') for d in dirs)
        if not content:
            collect_names()
            reason = stop_reason()
            if reason:
                return finish(reason)
            if len(result) > 200 and not preferred:
                return finish('limit')
            continue
        if os.name == 'nt':
            files.sort(key=lambda item: (item[0].lower(), item[0]))
            base = os.path.join(folder, '')
        else:
            files.sort(key=lambda e: (e.name.lower(), e.name))
        for item in files:
            reason = stop_reason()
            if reason:
                return finish(reason)
            try:
                if os.name == 'nt':
                    name, size = item
                    path = base + name
                else:
                    info = item.stat(follow_symlinks=False)
                    if not stat.S_ISREG(info.st_mode):
                        continue
                    name, path, size = item.name, item.path, info.st_size
                rel = prefix + name
                if size > LIMIT:
                    continue
                reason = stop_reason()
                if reason:
                    return finish(reason)
                # Avoid a buffered reader for each small source file. Probe
                # EOF explicitly to handle short reads and concurrent appends.
                with open(path, 'rb', buffering=0) as stream:
                    reason = stop_reason()
                    if reason:
                        return finish(reason)
                    raw = stream.read(size)
                    reason = stop_reason()
                    if reason:
                        return finish(reason)
                    chunk = stream.read(1)
                    if chunk:
                        raw = bytearray(raw)
                        raw.extend(chunk)
                        while len(raw) <= LIMIT:
                            reason = stop_reason()
                            if reason:
                                return finish(reason)
                            chunk = stream.read(min(65536, LIMIT + 1 - len(raw)))
                            if not chunk:
                                break
                            raw.extend(chunk)
                # A slow read can consume the rest of the budget, even if
                # there are too few lines for the periodic check below.
                reason = stop_reason()
                if reason:
                    return finish(reason)
                if len(raw) > LIMIT or b'\0' in raw:
                    continue
                if not raw.isascii():
                    if term.isascii() and '\n' not in term and '\r' not in term:
                        if ('i' not in term or b'\xc4\xb0' not in raw) and ('k' not in term or b'\xe2\x84\xaa' not in raw):
                            if raw.lower().find(term.encode('ascii')) < 0:
                                continue
                    elif term.upper() == term.lower() and '\n' not in term and '\r' not in term:
                        if raw.find(term.encode('utf8')) < 0:
                            continue
                text = raw.decode('utf8')
                if len(raw) >= 128 * 1024:
                    reason = stop_reason()
                    if reason:
                        return finish(reason)
            except UnicodeError:
                continue
            except OSError:
                skipped += 1
                continue
            for i, line, at in content_lines(text, term):
                reason = stop_reason()
                if reason:
                    return finish(reason)
                if at >= 0:
                    if len(result) == 200:
                        return finish('limit')
                    start = max(0, at - min(56, max(0, 160-len(term))))
                    preview = line[start:start+160]
                    # The UI finds the literal query again in this snippet.
                    if not term[0].isspace():
                        preview = preview.lstrip()
                    if not term[-1].isspace():
                        preview = preview.rstrip()
                    result.append([rel, i, preview])
    # The final entry may also have stalled in stat/open or failed to decode.
    return finish(stop_reason() or '')


def build_configs(root):
    """Only offer registered configurations in the current project's subtree or ancestry."""
    work = (Path.home() / 'work').resolve()
    registry = work / 'SC200E/.local-build/configs.tsv'
    if (root != work and work not in root.parents) or not registry.is_file():
        return []
    configs = []
    for row in registry.read_text(encoding='utf-8-sig').splitlines():
        if not row.strip() or row.lstrip().startswith('#'):
            continue
        fields = row.split()
        if len(fields) != 5:
            continue
        platform, branch, variant, _board, sdk = fields
        if platform not in ('SC200E', 'SC200U', 'SG368Z', 'SC60', 'RK3576'):
            continue
        if not all(re.fullmatch(r'[\w][\w.+-]*', s) for s in (branch, variant, sdk)):
            continue
        folder = work / platform / branch / variant
        if root != folder and root not in folder.parents and folder not in root.parents:
            continue
        rk = platform == 'RK3576'
        actions = ['kernel', 'rootfs', 'uboot', 'recovery'] if rk else [
            'settings', 'launcher', 'framework', 'kernel', 'module']
        if platform in ('SC200E', 'SC200U'):
            actions.append('target')
        actions.extend(['incremental', 'package', 'update', 'full'])
        if platform.startswith('SC'):
            actions.append('unpack')
        configs.append(dict(platform=platform, branch=branch, variant=variant, sdk=sdk,
                            folder=str(folder), jobs=8 if rk else 12, actions=actions))
    return configs


def build_config(root, spec):
    for c in build_configs(root):
        folder = Path(c['folder'])
        if spec.get('folder') == c['folder'] and spec.get('sdk') == c['sdk']:
            if folder.resolve() != folder or not folder.is_dir():
                raise ValueError('编译目录已变化，请刷新配置')
            return c
    raise ValueError('配置不属于此工程或已变更，请刷新配置')


def build_command(root, spec):
    c = build_config(root, spec)
    folder = Path(c['folder'])
    script = folder / 'build.sh'
    shared = folder.parents[2] / 'SC200E/.local-build/build.sh'
    if not script.is_file() or script.resolve() != shared.resolve() or not os.access(script, os.X_OK):
        raise ValueError('配置目录的 build.sh 未指向可执行的公共编译脚本')
    action, jobs = spec.get('action'), spec.get('jobs')
    if action not in c['actions'] or type(jobs) is not int or not 1 <= jobs <= 99:
        raise ValueError('不支持该编译目标或并行数')
    args = ['./build.sh', action]
    if action in ('module', 'target'):
        name = spec.get('module', '')
        if (not re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_.+-]*', name) or
                name.startswith('clean') or name.endswith('clean') or name in ('clobber', 'droid', 'dist', 'otapackage')):
            raise ValueError('请指定一个有效的模块名')
        args.append(name)
    args.extend(['-j', str(jobs)])
    if spec.get('dry') is True:
        args.append('--dry-run')
    # Keep the invocation through the per-config link: build.sh uses dirname "$0".
    return 'cd -- ' + shlex.quote(str(folder)) + ' && exec ' + ' '.join(map(shlex.quote, args))


def build_output(root, q):
    folder = Path(build_config(root, q['spec'])['folder'])
    parts = q['path'].split('/')
    if parts[0] not in ('artifacts', 'logs') or any(
            p in ('', '.', '..') or '\\' in p or ':' in p or '\x00' in p for p in parts):
        raise ValueError('无效的输出路径')
    target = folder.joinpath(*parts)
    if target.resolve(strict=True) != target:
        raise ValueError('无法访问链接输出')
    return target


def build_files(root, q):
    folder = build_output(root, q)
    rows = []
    with os.scandir(folder) as entries:
        for e in entries:
            if e.name.startswith('.') or UNDECODABLE.search(e.name):
                continue
            try:
                st = e.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode):
                continue
            is_dir = stat.S_ISDIR(st.st_mode)
            if is_dir or stat.S_ISREG(st.st_mode):
                rows.append([e.name, is_dir, st.st_size, st.st_mtime])
    return sorted(rows, key=lambda x: (not x[1], -x[3], x[0]))


def download_build_file(q, output):
    path = build_output(Path(q['root']).resolve(), q)
    if not path.is_file():
        raise ValueError('请选择普通文件')
    with path.open('rb') as stream:
        before = os.fstat(stream.fileno())
        if before.st_size != q['size'] or before.st_nlink != 1:
            raise ValueError('文件已改变或是硬链接，请刷新目录')
        output.write(f'WB:{before.st_size}\n'.encode())
        shutil.copyfileobj(stream, output, 1024 * 1024)
        after = os.fstat(stream.fileno())
        if after.st_mtime_ns != before.st_mtime_ns or after.st_size != before.st_size:
            raise ValueError('下载期间文件发生变化')


def build_source(root, q):
    c = build_config(root, q['spec'])
    sdk = Path(c['folder']) / c['sdk']
    path = Path(q['path'])
    bases = [sdk]
    if 'target' in c['actions']:
        system, device = ('qssi', 'target') if c['platform'] == 'SC200U' else ('QSSI.13', 'UM.9.15')
        sides = [sdk / system, sdk / device]
        if q['spec'].get('action') in ('target', 'kernel'):
            sides.reverse()
        bases += sides
    for base in bases:
        candidate = (base / path).resolve()
        if root in candidate.parents and sdk in candidate.parents and candidate.is_file():
            return candidate.relative_to(root).as_posix()
    raise ValueError('未在当前工程中找到对应源码 · ' + str(path))


RUN = r"""
import os,sys,subprocess,time,json,threading,signal
from pathlib import Path
folder=Path(sys.argv[1])
def record(name,data):
    f=folder/(name+'.tmp')
    f.write_text(json.dumps(data))
    os.replace(f, folder/name)
stop_pulse=threading.Event()
def pulse():
    while not stop_pulse.is_set():
        try:
            record('pulse',time.time())
        except OSError:
            # Windows readers can briefly block os.replace. A missed beat
            # must not kill heartbeats for the rest of a long build.
            pass
        stop_pulse.wait(3)
pt=threading.Thread(target=pulse,daemon=True)
pt.start()
with open(folder/'output','ab',buffering=0) as log:
    try:
        cmd=sys.stdin.buffer.read().decode()
        args=['powershell.exe','-NoLogo','-NoProfile','-NonInteractive','-Command',
              '[Console]::OutputEncoding=[Text.Encoding]::UTF8; '+cmd+'\nif (!$?) {if ($LASTEXITCODE) {exit $LASTEXITCODE}; exit 1}'] if os.name=='nt' else ['bash','-lc',cmd]
        proc=subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT,
                              start_new_session=os.name!='nt',
                              creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        record('pid',{'runner':os.getpid(),'child':proc.pid,'pgid':proc.pid if os.name!='nt' else None})
        if (folder/'stopped').exists():
            try:
                if os.name=='nt':
                    subprocess.run(['taskkill','/F','/T','/PID',str(proc.pid)],
                                   stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                                   creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
                else:
                    os.killpg(proc.pid,signal.SIGTERM)
            except OSError:
                pass
        code=proc.wait()
        if (folder/'stopped').exists():
            log.write('\n[Workbench] 构建已手动停止\n'.encode('utf8'))
            if code==0:
                code=-15
    except Exception as e:
        log.write(str(e).encode())
        code=127
    finally:
        try:
            (folder/'pid').unlink()
        except OSError:
            pass
stop_pulse.set()
pt.join(timeout=1)
record('exit',code)
"""


def wait_file(path, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists():
            return True
        time.sleep(.05)
    return path.exists()


def read_pid_info(pid_file):
    for _ in range(10):
        try:
            data = json.loads(pid_file.read_text(encoding='utf8'))
            if isinstance(data, dict) and isinstance(data.get('child'), int) and data['child'] > 0:
                return data
            break
        except (OSError, ValueError):
            time.sleep(.05)
    return None


def kill_build_tree(info, done):
    child_pid = info['child']
    pgid = info.get('pgid')
    if os.name == 'nt':
        try:
            sp.run(['taskkill', '/F', '/T', '/PID', str(child_pid)],
                   stdout=sp.DEVNULL, stderr=sp.DEVNULL, creationflags=FLAGS, timeout=10)
        except (OSError, sp.SubprocessError):
            pass
        wait_file(done, 3.0)
        return
    for sig, budget in ((signal.SIGTERM, 2.0), (signal.SIGKILL, 1.5)):
        try:
            if isinstance(pgid, int) and pgid > 0:
                os.killpg(pgid, sig)
            else:
                os.kill(child_pid, sig)
        except ProcessLookupError:
            pass
        except PermissionError:
            try:
                os.kill(child_pid, sig)
            except OSError:
                pass
        except OSError:
            pass
        if wait_file(done, budget):
            return


def task(q, root):
    ident = q.get('id') or uuid.uuid4().hex
    if not re.fullmatch('[0-9a-f]{32}', ident):
        raise ValueError('无效任务 ID')
    folder = Path.home()/'.cache'/'bsp-workbench'/ident
    if q['op'] == 'start':
        cmd = q.get('command')
        if not isinstance(cmd, str) or not cmd.strip():
            raise ValueError('缺少构建命令')
        folder.mkdir(mode=0o700, parents=True)
        (folder/'project').write_text(str(root), encoding='utf8')
        (folder/'output').touch()
        proc = sp.Popen([sys.executable, '-I', '-c', RUN, str(folder)], cwd=root,
                        stdin=sp.PIPE, stdout=sp.DEVNULL, stderr=sp.DEVNULL,
                        start_new_session=os.name != 'nt', creationflags=FLAGS)
        proc.stdin.write(cmd.encode())
        proc.stdin.close()
        return ident
    if not folder.exists():
        if q['op'] == 'cleanBuild':
            return True
        raise ValueError('找不到对应的构建任务')
    # Older builds did not store a project path.
    project = folder/'project'
    if project.exists() and Path(project.read_text(encoding='utf8')) != root:
        raise ValueError('构建日志不属于当前工程')
    done = folder/'exit'
    pulse = folder/'pulse'
    def read_num(path, conv, default=None):
        for attempt in range(3):
            try:
                return conv(path.read_text())
            except FileNotFoundError:
                return default
            except (OSError, ValueError):
                if attempt < 2:
                    time.sleep(.02)
        return default
    if q['op'] == 'cleanBuild':
        if not done.exists():
            raise ValueError('只能清理已结束的构建日志')
        staging = folder.with_name(f'.removing-{uuid.uuid4().hex[:12]}')
        os.replace(folder, staging)
        shutil.rmtree(staging)
        return True
    if q['op'] == 'stop':
        if done.exists():
            return dict(stopped=False, alreadyFinished=True, code=read_num(done, int, 0))
        if pulse.exists():
            last = read_num(pulse, float, 0.0)
            if abs(time.time() - last) > 30:
                raise ValueError('构建进程心跳已超时，无法安全定位原进程，请在主机确认进程状态')
        pid_file = folder/'pid'
        deadline = time.monotonic() + 2.0
        while not pid_file.exists() and not done.exists() and time.monotonic() < deadline:
            time.sleep(.05)
        if done.exists():
            return dict(stopped=False, alreadyFinished=True, code=read_num(done, int, 0))
        info = read_pid_info(pid_file) if pid_file.exists() else None
        if info is None:
            raise ValueError('无法获取构建进程信息，可能由旧版本启动或已退出')
        flag = folder/f'stopped.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp'
        flag.write_text(str(time.time()), encoding='utf8')
        os.replace(flag, folder/'stopped')
        kill_build_tree(info, done)
        return dict(stopped=True, alreadyFinished=False,
                    code=read_num(done, int, None) if done.exists() else None)
    offset = int(q['offset'])
    code = read_num(done, int, None) if done.exists() else None
    active = False
    if code is None and pulse.exists():
        last = read_num(pulse, float, None)
        if last is not None:
            active = 0 <= time.time() - last < 12
    with open(folder/'output', 'rb') as f:
        if not 0 <= offset <= os.fstat(f.fileno()).st_size:
            raise ValueError('构建日志位置无效，请从头读取')
        f.seek(offset)
        data = f.read(262144)
        return dict(chunk=base64.b64encode(data).decode(), offset=f.tell(),
                    more=f.tell()<os.fstat(f.fileno()).st_size, code=code,
                    active=active, stopped=(folder/'stopped').exists())


def dir_stamp(p):
    st = p.stat()
    return st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns


def directory(root, p, q, cache=None, retry=True):
    dirs_only = q.get('dirsOnly', False)
    if type(dirs_only) is not bool:
        raise ValueError('无效的目录筛选参数')
    fallback = q.get('fallback', False)
    if type(fallback) is not bool:
        raise ValueError('无效的目录分页参数')
    paged = any(key in q for key in ('limit', 'offset', 'revision', 'anchor', 'fallback'))
    limit, offset = q.get('limit'), q.get('offset', 0)
    revision, anchor = q.get('revision'), q.get('anchor')
    if paged and (type(limit) is not int or not 1 <= limit <= 1000
                  or type(offset) is not int or offset < 0
                  or (offset and (not revision or anchor is not None))
                  or (fallback and (anchor is None or offset != 0))):
        raise ValueError('无效的目录分页参数')
    stamp = dir_stamp(p) if paged and cache is not None else None
    reveal = (revision is None or fallback) and anchor is not None and offset == 0
    if (cache and stamp is not None and (reveal or cache['revision'] == revision)
            and cache['dirs_only'] == dirs_only
            and cache['path'] == str(p) and cache['stamp'] == stamp
            and time.monotonic() < cache['expires']):
        page = slice_page(root, cache['items'], cache['revision'], anchor, offset, limit,
                          verify_at=p if reveal else None)
        if page is not None:
            return page
    # Expanding a small child should not evict its paginated parent.
    if cache and (cache['path'] == str(p) or time.monotonic() >= cache['expires']):
        cache.clear()
    items = []
    cacheable = stamp is not None
    with os.scandir(p) as entries:
        for e in entries:
            if os.path.normcase(e.name) in METADATA or UNDECODABLE.search(e.name):
                continue
            # A link target can change sort order without changing the parent stamp.
            if cacheable and e.is_symlink():
                cacheable = False
            folder = e.is_dir()
            if folder or not dirs_only:
                items.append([e.name, folder])
    items.sort(key=lambda x: (not x[1], x[0].lower(), x[0]))
    if not paged:
        return dict(root=str(root), items=items)
    # No directory descriptors survive a request. Check the exact visible
    # ordering even when a directory timestamp did not change.
    digest = hashlib.sha256(os.fsencode(p))
    if dirs_only:
        digest.update(b'\0picker')
    for name, folder in items:
        digest.update(b'\0d' if folder else b'\0f')
        digest.update(name.encode('utf8', 'surrogatepass'))
    current = digest.hexdigest()
    if revision is not None and revision != current and not fallback:
        raise ValueError('目录已变化，请刷新后重试')
    if stamp is not None and stamp != dir_stamp(p):
        # Recheck once. A file-only change may not affect a directory picker.
        if retry:
            items.clear()
            return directory(root, child(root, p), q, cache, retry=False)
        raise ValueError('目录已变化，请刷新后重试')
    if cacheable and limit < len(items) <= 10000:
        cache.update(path=str(p), items=items, revision=current, dirs_only=dirs_only,
                     expires=time.monotonic()+5, stamp=stamp)
    return slice_page(root, items, current, anchor, offset, limit, fallback=fallback)


def slice_page(root, items, current, anchor, offset, limit, verify_at=None, fallback=False):
    anchor_missing = False
    if anchor is not None:
        index = next((i for i, item in enumerate(items) if item[0] == anchor), None)
        if verify_at is not None:
            # An unversioned reveal may target a new or replaced entry on a
            # filesystem with coarse timestamps. Fall back to a fresh listing.
            if index is None:
                return None
            name, folder = items[index]
            try:
                mode = (verify_at / name).lstat().st_mode
            except OSError:
                return None
            if stat.S_ISLNK(mode) or stat.S_ISDIR(mode) != folder:
                return None
        if index is None:
            if not fallback:
                raise ValueError('找不到指定目录项，请刷新后重试')
            anchor_missing = True
            offset = 0
        else:
            offset = index // limit * limit
    if offset > len(items):
        raise ValueError('目录分页位置超出范围')
    page = dict(root=str(root), items=items[offset:offset+limit], total=len(items),
                offset=offset, revision=current)
    if anchor_missing:
        page['anchorMissing'] = True
    return page


def read_git_blob(folder, rev, name):
    validate_file_name(name)
    data = git(folder, 'show', f'{rev}:{name}', raw=True, missing_ok=True)
    if data is None:
        return None
    if len(data) > LIMIT:
        raise ValueError('文件大于 4 MiB，无法完整对比，请使用差异片段视图')
    if b'\x00' in data:
        raise ValueError('二进制文件不支持全文对比')
    try:
        return data.decode('utf8')
    except UnicodeDecodeError:
        return data.decode('utf8', 'replace')


def read_worktree_blob(folder, name):
    validate_file_name(name)
    try:
        reply = exact_read(folder, name, '', view='editor', search_filters=False)
    except (OSError, ValueError):
        if not (folder / name).exists():
            return ''
        raise
    if 'problem' in reply:
        problem = reply['problem']
        if problem == 'binary':
            raise ValueError('二进制文件不支持全文对比')
        if problem == 'large':
            raise ValueError('文件大于 4 MiB，无法完整对比，请使用差异片段视图')
        if problem == 'encoding':
            raise ValueError('文件编码非 UTF-8，无法全文对比')
        raise ValueError('非常规文件不支持全文对比')
    return reply.get('text', '')


def full_diff(folder, q):
    name = q['name']
    validate_file_name(name)
    old = q.get('old') or ''
    if old:
        validate_file_name(old)
    stage = bool(q.get('stage', False))
    state = (q.get('state') or '').ljust(2)
    if stage:
        layer = state[0]
        left_name = old if old and layer in ('R', 'C') else name
        original = '' if layer == 'A' else (read_git_blob(folder, 'HEAD', left_name) or '')
        modified = '' if layer == 'D' else (read_git_blob(folder, '', name) or '')
        return dict(original=original, modified=modified, originalLabel='HEAD', modifiedLabel='暂存区')
    if state == '??':
        return dict(original='', modified=read_worktree_blob(folder, name),
                    originalLabel='空文件', modifiedLabel='工作区')
    layer = state[1]
    left_name = old if old and layer in ('R', 'C') else name
    original = read_git_blob(folder, '', left_name)
    if original is None:
        original = read_git_blob(folder, 'HEAD', left_name) or ''
    modified = '' if layer == 'D' else read_worktree_blob(folder, name)
    return dict(original=original, modified=modified,
                originalLabel='暂存区' if state[0] not in (' ', '?') else 'HEAD',
                modifiedLabel='工作区')


def blame_file(folder, name):
    validate_file_name(name)
    try:
        raw = git(folder, 'blame', '--porcelain', '-w', 'HEAD', '--', name)
    except ValueError as exc:
        msg = str(exc)
        if 'no such path' in msg.lower() or 'bad revision' in msg.lower() or 'not a valid object' in msg.lower():
            raise ValueError('该文件尚未提交到 Git，暂无归责信息') from exc
        raise
    if not raw:
        return dict(commits=[], lines=[])
    commits = []
    index = {}
    meta = {}
    lines = []
    current = None
    for row in raw.split('\n'):
        if row.startswith('\t'):
            if current is not None:
                if current not in index:
                    info = meta.get(current, {})
                    ts = info.get('time')
                    date = ''
                    if isinstance(ts, int):
                        try:
                            date = time.strftime('%Y-%m-%d', time.localtime(ts))
                        except (OSError, OverflowError, ValueError):
                            date = ''
                    index[current] = len(commits)
                    commits.append([current, info.get('author', ''), date, info.get('summary', '')])
                lines.append(index[current])
                current = None
            continue
        if current is None:
            parts = row.split()
            if parts and COMMIT_ID.fullmatch(parts[0]):
                current = parts[0]
                meta.setdefault(current, {})
            continue
        if row.startswith('author '):
            meta[current]['author'] = row[7:]
        elif row.startswith('author-time '):
            try:
                meta[current]['time'] = int(row[12:].strip())
            except ValueError:
                pass
        elif row.startswith('summary '):
            meta[current]['summary'] = row[8:]
    return dict(commits=commits, lines=lines)


def handle(q, cache=None, cancelled=None):
    op = q['op']
    root = Path(q['root']).expanduser()
    if op == 'search':
        return search(root, q, cancelled)
    if op in ('poll', 'stop', 'cleanBuild') and root.is_absolute():
        return task(q, root.resolve())
    if not root.is_absolute() or not root.is_dir():
        raise ValueError('请输入存在的工程绝对路径')
    root = root.resolve()
    if op == 'buildConfigs':
        return build_configs(root)
    if op == 'buildFiles':
        return build_files(root, q)
    if op == 'buildTransferSource':
        return str(build_output(root, q))
    if op == 'buildSource':
        return build_source(root, q)
    if op == 'terminalDir':
        return project_directory(root, q.get('path', ''))
    if op == 'read' and q.get('exactPath') is True:
        try:
            return exact_read(root, q.get('path'), q.get('scope', ''), q.get('view'))
        except UnicodeDecodeError as exc:
            raise ValueError('仅支持 UTF-8 文本，可按回车搜索') from exc
        except (OSError, RuntimeError) as exc:
            raise ValueError('文件不存在或无法访问，可按回车搜索') from exc
        except ValueError as exc:
            raise ValueError(f'{exc}，可按回车搜索') from exc
    if op == 'repos':
        result = discover(root, q.get('hints', []))
        if q.get('includeHead') is True and result['dirs']:
            # The status scan may take seconds or time out. The visible branch only needs HEAD.
            target = result['dirs'][0]
            try:
                result['head'] = dict(path=target, branch=read_head_branch(git_folder(root, target)))
            except (OSError, ValueError):
                pass  # Individual status requests surface missing/inaccessible repositories.
        return result
    if op == 'status' and 'paths' in q:
        return batch_changes(root, q['paths'], q.get('trackedOnly') is True,
                             q.get('reportWarnings') is True, q.get('branch') is True,
                             q.get('writeSnapshot') is True)
    path = q.get('path', '')
    if op == 'read':
        return open_text(root, path, q.get('allowExternalLink') is True, q.get('expectedLink'), q.get('view'))
    p = git_folder(root, path) if op in GIT_OPERATIONS else child(root, path)
    if op == 'ls':
        return directory(root, p, q, cache)
    if op == 'save':
        return save(p,q)
    if op == 'status':
        names = []
        if 'file' in q:
            validate_file_name(q['file'])
            if q.get('verifyOwner') is True:
                parent = p
                for part in q['file'].split('/')[:-1]:
                    parent = parent / part
                    try:
                        if not ordinary_dir(parent) or (parent / '.git').exists():
                            return dict(rediscover=True)
                    except OSError:
                        return dict(rediscover=True)
            names.append(q['file'])
        return changes(p, q.get('trackedOnly') is True, q.get('reportWarnings') is True,
                       q.get('branch') is True, write_snapshot=q.get('writeSnapshot') is True,
                       names=names)
    if op in ('stageFiles', 'unstageFiles'):
        return change_index(p, q)
    if op == 'commitStaged':
        return commit_staged(p, q)
    if op == 'branches':
        return local_branches(p)
    if op == 'switch':
        return switch_branch(p, q.get('branch'), q.get('remoteRef'))
    if op == 'blame':
        return blame_file(p, q.get('file', ''))
    if op == 'history':
        limit = q.get('limit', 40)
        skip = q.get('skip', 0)
        tip = q.get('tip')
        file_name = q.get('file')
        if file_name is not None:
            validate_file_name(file_name)
        if tip is not None and (not isinstance(tip, str) or not COMMIT_ID.fullmatch(tip)):
            raise ValueError('提交历史起点无效，请刷新 Git')
        if type(limit) is not int or not 1 <= limit <= 100 or type(skip) is not int or skip < 0:
            raise ValueError('提交历史分页参数无效')
        fmt = '%H%x09%ad%x09%an%x09%s%x1f%D' if q.get('refs') is True else '%H%x09%ad%x09%an%x09%s'
        extra = [f'--skip={skip}'] if skip else []
        if not q.get('refs'):
            extra.append('--no-decorate')
        if file_name is not None:
            extra.append('--follow')
        tail = ['--', ':(literal)' + file_name] if file_name is not None else ['--']
        # Avoid an extra rev-parse subprocess on normal repositories: try git log
        # directly, and only verify HEAD when log fails (e.g. unborn branch).
        try:
            rows = git(p, '-c', 'log.mailmap=false', 'log', f'-{limit}', '-z',
                       '--date=short', '--encoding=UTF-8', *extra, f'--format={fmt}',
                       tip or 'HEAD', *tail)
        except ValueError:
            if tip is not None:
                raise
            if git(p, 'rev-parse', '--quiet', '--verify', 'HEAD', missing_ok=True) is None:
                return []
            raise
        return [row for row in rows.split('\0') if row]
    if op == 'show' and COMMIT_ID.fullmatch(q['commit']):
        file_name = q.get('file')
        if file_name is not None:
            validate_file_name(file_name)
            scoped = git(p, 'show', '--stat=100,80', '-p', '--no-color', '--no-ext-diff', '--no-textconv',
                         '--encoding=UTF-8', '--src-prefix=a/', '--dst-prefix=b/', q['commit'],
                         '--', ':(literal)' + file_name)
            if scoped:
                return scoped
        return git(p, 'show', '--stat=100,80', '-p', '--no-color', '--no-ext-diff', '--no-textconv',
                   '--encoding=UTF-8', '--src-prefix=a/', '--dst-prefix=b/', q['commit'], '--')
    if op == 'diff':
        if q.get('full') is True:
            return full_diff(p, q)
        stage = q.get('stage', False)
        if not stage and q.get('state') == '??':
            name = q['name']
            validate_file_name(name)
            # Git already supplied a specific file. Search exclusions such as
            # Android's target/ do not apply, but path and link checks still do.
            reply = exact_read(p, name, '', view='head', search_filters=False)
            if 'problem' in reply:
                return reply
            data = reply['text']
            if not data:
                return '新文件（空文件） · ' + name
            notice = ''
            if reply.get('truncated'):
                notice = (f'【文件大小 {reply["size"] / (1024 * 1024):.2f} MiB，'
                          f'仅预览前 {PREVIEW_BYTES // 1024} KiB，差异已截断】\n')
            data = data.replace('\r\n', '\n')
            lines = data.count('\n') + int(not data.endswith('\n'))
            body = '+' + (data[:-1] if data.endswith('\n') else data).replace('\n', '\n+')
            if not reply.get('truncated') and not data.endswith('\n'):
                body += '\n\\ No newline at end of file'
            return f'{notice}--- /dev/null\n+++ b/{name}\n@@ -0,0 +1,{lines} @@\n{body}\n'
        if q.get('all') is True:
            options = ['--cached'] if stage else []
            patch_text = git(p, 'diff', '--stat=100,80', '-p', '--no-color', '--no-ext-diff',
                             '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', *options, '--')
            if stage and patch_text:
                header = precommit_header(p)
                if header:
                    if patch_text.startswith('【'):
                        first, _, rest = patch_text.partition('\n')
                        return f'{first}\n{header}\n\n{rest}'
                    return f'{header}\n\n{patch_text}'
            return patch_text
        paths = [q['name']]
        # Restrict both pathspecs to the layer that actually contains the
        # rename. Otherwise an RM looks like an addition in the index.
        layer = q.get('state', '')[:2].ljust(2)[0 if stage else 1]
        options = ['--cached'] if stage else []
        if q.get('old') and layer in ('R', 'C'):
            paths.append(q['old'])
            options.append('--find-renames' if layer == 'R' else '--find-copies')
        # Even a literal pathspec includes descendants. A file replaced by a
        # directory can otherwise show unrelated additions on its deletion row.
        specs = []
        for name in paths:
            validate_file_name(name)
            # "name/" also excludes the gitlink itself. Match only children
            # and escape metacharacters in the literal portion of the glob.
            escaped = name.translate(str.maketrans({'[': '[[]', '*': '[*]', '?': '[?]', '\\': '\\\\'}))
            specs.extend([':(literal)' + name, ':(exclude,glob)' + escaped + '/**'])
        return git(p, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
                   '--src-prefix=a/', '--dst-prefix=b/', *options, '--', *specs)
    if op == 'start':
        if 'spec' in q:
            q = dict(q, command=build_command(root, q['spec']))
        return task(q,root)
    raise ValueError('不支持的操作')


GIT_READS = ('repos', 'status', 'history', 'diff', 'show', 'blame')
GIT_OPERATIONS = GIT_READS + ('branches', 'switch', 'stageFiles', 'unstageFiles', 'commitStaged')


def respond(raw, stream=False, cache=None, cancelled=None, git_stream=False):
    try:
        q = json.loads(raw)
        if git_stream and q['op'] not in GIT_OPERATIONS:
            raise ValueError('Git 通道不支持此操作')
        if stream and q['op'] not in ('ls','read','terminalDir'):
            raise ValueError('只读目录通道')
        if cancelled is not None and q['op'] != 'search':
            raise ValueError('只读搜索通道')
        return json.dumps({'data':handle(q, cache if stream else None, cancelled)}, ensure_ascii=False, separators=(',', ':'))
    except Exception as exc:
        return json.dumps({'error':str(exc)}, ensure_ascii=False, separators=(',', ':'))


def write_reply(text):
    out = sys.stdout.buffer
    out.write(text.encode('utf-8'))
    out.write(b'\n')
    out.flush()


if __name__ == '__main__':
    if sys.argv[1:] == ['build-download']:
        download_build_file(json.loads(sys.stdin.buffer.read()), sys.stdout.buffer)
    elif sys.argv[1:] == ['git-stream']:
        for raw in sys.stdin.buffer:
            write_reply('WB:' + respond(raw, git_stream=True))
    elif sys.argv[1:] == ['stream']:
        cache = {}
        for raw in sys.stdin.buffer:
            write_reply('WB:' + respond(raw, True, cache))
    elif sys.argv[1:] == ['search']:
        write_reply(respond(sys.stdin.buffer.readline(), cancelled=input_closed))
    elif sys.argv[1:] == ['search-stream']:
        for raw in sys.stdin.buffer:
            write_reply('WB:' + respond(raw, cancelled=input_closed))
    else:
        write_reply(respond(sys.stdin.buffer.read()))
