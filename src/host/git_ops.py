def run_git_show(command, timeout, **options):
    """Bound read-only Git output without waiting for a large result to finish."""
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
                # The caller labels patch previews and rejects incomplete structured data.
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
    # Use the actual subcommand after our read-only options. Never terminate
    # a Git write merely because it emitted more output than the UI can show.
    command = args[1:] if args[0] == '--no-optional-locks' else args
    if command and command[0] == '-c':
        command = command[2:]
    bounded_read = preview_op or (command and command[0] in (
        'blame', 'for-each-ref', 'log', 'status', 'ls-files'))
    timeout = 45 if deadline is None else min(45, deadline - time.monotonic())
    if timeout <= 0:
        raise ValueError('批量查询超时，请单独重试此仓库')
    try:
        run = run_git_show if bounded_read else sp.run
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
    dirty, warning = git(folder, 'status', '--porcelain=v1', '-z', '--untracked-files=normal',
                         report_warnings=True)
    if warning:
        # Git can return zero after skipping an unreadable subtree.
        raise ValueError('无法确认工作区干净，已阻止切换分支：' + warning[:500])
    if dirty:
        count = len([entry for entry in dirty.split('\0') if entry])
        raise ValueError(f'工作区有 {count} 项未提交改动，已阻止切换分支。请先自行提交或处理改动后重试')

    # A clean status omits ignored settings and build outputs. Let checkout
    # check for collisions against the destination tree before it writes.
    if remote_ref is not None:
        # -b refuses to replace a branch created since the listing. Never fetch here.
        git(folder, 'checkout', '--quiet', '--no-overwrite-ignore', '--track', '-b', requested, remote_ref)
    else:
        git(folder, 'checkout', '--quiet', '--no-overwrite-ignore', '--no-guess', requested)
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


def tip_before_status(folder, branch, deadline):
    # Avoid an extra Git process for the common loose local branch. Let Git
    # resolve packed refs, linked worktrees, symbolic refs and unborn HEAD.
    meta = resolve_git_dir(folder)
    if meta is not None and branch and not branch.startswith('HEAD ('):
        try:
            validate_file_name(branch)
            ref = meta / 'refs' / 'heads' / branch
            if stat.S_ISREG(ref.lstat().st_mode):
                with ref.open('rb') as stream:
                    oid = stream.read(66).strip().decode('ascii')
                if COMMIT_ID.fullmatch(oid):
                    return oid
        except (OSError, ValueError):
            pass
    return current_tip(folder, deadline)


def changes(p, tracked_only=False, report_warnings=False, branch=False, deadline=None,
            write_snapshot=False, names=()):
    mode = '-uno' if tracked_only else '-uall' if names else '-unormal'
    write_snapshot = write_snapshot and report_warnings and branch and not tracked_only and not names
    initial_index = index_identity(p) if write_snapshot else None
    fast_branch = read_head_branch(p) if branch else None
    initial_tip = tip_before_status(p, fast_branch, deadline) if write_snapshot else None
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
        # Moving the tip alone changes what a commit would contain without
        # replacing the index or changing the current branch name.
        tip = current_tip(p, deadline)
        if initial_index != index_identity(p) or read_head_branch(p) != branch_name:
            result['warning'] = '查询期间暂存区或分支已变化，请刷新后核对'
        elif tip != initial_tip:
            result['warning'] = '查询期间基线已变化，请刷新后核对'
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


@contextmanager
def git_write_guard(folder):
    # Git locks the index during individual commands. Hold our own per-worktree
    # guard across the snapshot checks and command so another helper cannot
    # stage unreviewed files between the last check and commit.
    meta = resolve_git_dir(folder)
    if meta is None:
        raise ValueError('未识别 Git 仓库，请刷新后重试')
    busy = '此仓库正在执行其他 Git 写入，请刷新后重试'
    if os.name == 'nt':
        try:
            fd = os.open(meta / 'workbench-write.lock',
                         os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_TEMPORARY, 0o600)
        except FileExistsError as exc:
            raise ValueError(busy) from exc
    else:
        import fcntl
        fd = os.open(meta, os.O_RDONLY | os.O_DIRECTORY)
    try:
        if os.name != 'nt':
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise ValueError(busy) from exc
        yield
    finally:
        os.close(fd)


def check_snapshot(folder, expected):
    branch = read_head_branch(folder)
    if (not isinstance(expected, dict) or not branch or branch == '分支名不是 UTF-8' or
            expected.get('branch') != branch or expected.get('index') != index_identity(folder) or
            expected.get('tip') != current_tip(folder)):
        raise ValueError('分支、基线或暂存区已变化，请刷新 Git 后重新核对')


def exact_git_paths(names):
    # A literal pathspec still matches descendants if a file is replaced
    # with a directory. Keep the exclusion in the Git command itself.
    specs = []
    for name in names:
        validate_file_name(name)
        escaped = name.translate(str.maketrans({'[': '[[]', '*': '[*]', '?': '[?]', '\\': '\\\\'}))
        specs.extend([':(literal)' + name, ':(exclude,glob)' + escaped + '/**'])
    return specs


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
    if not adding:
        # Resetting a literal path can restore a whole subtree, even if the
        # directory no longer exists on disk. A rename also resets its old path.
        staged = {}
        for item in status['items']:
            layer = item['state'][0]
            if layer not in ' ?':
                staged[item['name']] = layer
                if layer == 'R':
                    staged[item['old']] = 'D'
        for path, layer in staged.items():
            parent = path.rpartition('/')[0]
            while parent:
                # Restoring a deleted child forces Git to remove an index
                # file at its parent. Removing a newly added child doesn't.
                if ((parent in selected and path not in selected) or
                        (path in selected and layer == 'D' and parent in staged and parent not in selected)):
                    raise ValueError('撤销暂存会影响未选择的文件，请核对相关路径后重试')
                parent = parent.rpartition('/')[0]
    paths = exact_git_paths(sorted(selected)) if adding else [':(literal)' + name for name in sorted(selected)]
    if sum(len(spec.encode('utf8')) + 3 for spec in paths) > (26000 if os.name == 'nt' else 524288):
        raise ValueError('一次选择的路径过多，请分批处理')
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
    except UnicodeDecodeError as exc:
        # Replacement characters can hide a real change between two Git blobs.
        raise ValueError('文件编码非 UTF-8，无法全文对比') from exc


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


def git_status_request(p, q):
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


def git_history(p, q):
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


def commit_full_diff(folder, q):
    rev = q['commit']
    if not isinstance(rev, str) or not COMMIT_ID.fullmatch(rev):
        raise ValueError('提交号无效')
    name = q.get('file') or q.get('name') or ''
    old = q.get('old') or ''
    deleted = q.get('deleted') is True
    if name:
        validate_file_name(name)
    if old:
        validate_file_name(old)
    left_name = old or name
    right_name = '' if deleted else name
    if not left_name and not right_name:
        raise ValueError('缺少要对比的文件路径')
    orig_blob = read_git_blob(folder, f'{rev}^', left_name) if left_name else None
    mod_blob = read_git_blob(folder, rev, right_name) if right_name else None
    short = rev[:8]
    return dict(
        original=orig_blob or '',
        modified=mod_blob or '',
        originalLabel='空文件' if orig_blob is None else f'{short}^',
        modifiedLabel='已删除' if mod_blob is None else short,
    )


def git_show(p, q):
    if q.get('full') is True:
        return commit_full_diff(p, q)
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


def git_diff(p, q):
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
        lines_count = data.count('\n') + int(not data.endswith('\n'))
        body = '+' + (data[:-1] if data.endswith('\n') else data).replace('\n', '\n+')
        if not reply.get('truncated') and not data.endswith('\n'):
            body += '\n\\ No newline at end of file'
        return f'{notice}--- /dev/null\n+++ b/{name}\n@@ -0,0 +1,{lines_count} @@\n{body}\n'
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
    specs = exact_git_paths(paths)
    return git(p, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
               '--src-prefix=a/', '--dst-prefix=b/', *options, '--', *specs)
