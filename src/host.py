"""JSON request helper for the source host's Python 3."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess as sp
import sys
import tempfile
import time
import uuid

LIMIT = 4 * 1024 * 1024
METADATA = {'.repo', '.git'}
SKIP = METADATA | {'node_modules', 'out', 'target', '__pycache__'}
FLAGS = getattr(sp, 'CREATE_NO_WINDOW', 0)


def file_version(data, meta):
    # The editor sends this opaque token back on save. An identical copy
    # installed by checkout or another editor is a different file.
    h = hashlib.sha256(f'{meta.st_dev}:{meta.st_ino}:'.encode('ascii'))
    h.update(data)
    return h.hexdigest()


def git(folder, *args, missing_ok=False):
    # A listed project can disappear during a sync. Never let Git walk up
    # to its parent and report those changes under the missing project.
    env = dict(os.environ, GIT_CEILING_DIRECTORIES=str(folder.parent))
    # Shells and hooks can also export a different checkout's paths.
    for key in ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
                'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'):
        env.pop(key, None)
    p = sp.run(['git', '--no-pager', '--no-optional-locks', '-C', str(folder),
                '-c', 'core.quotePath=false', '-c', 'color.ui=false', *args],
               env=env, capture_output=True, timeout=45, creationflags=FLAGS)
    if missing_ok and p.returncode == 1:
        return None
    if p.returncode:
        raise ValueError(p.stderr.decode('utf8', 'replace')[:500])
    if len(p.stdout) > LIMIT:
        raise ValueError('结果大于 4 MiB，请缩小范围')
    return p.stdout.decode('utf8', 'replace')


def child(root, name):
    p = root / name
    try:
        p.resolve().relative_to(root)
    except ValueError:
        raise ValueError('目标超出当前工程')
    return p


def terminal_dir(root, name):
    if not isinstance(name, str) or '\x00' in name or '\\' in name or re.match('[a-zA-Z]:', name):
        raise ValueError('终端目录必须是工程相对路径')
    if not name:
        return str(root)
    parts = name.split('/')
    for part in parts:
        if part in ('', '.', '..') or (os.name == 'nt' and (
                ':' in part or part.rstrip(' .') != part)):
            raise ValueError('终端目录必须是工程相对路径')
    # Check each component before descending, even if a later link points back.
    folder = root
    try:
        for part in parts:
            folder = (folder / part).resolve(strict=True)
            folder.relative_to(root)
    except ValueError:
        raise ValueError('目标超出当前工程')
    except (OSError, RuntimeError) as exc:
        raise ValueError('终端目录不存在或不可访问') from exc
    if not folder.is_dir() or not os.access(folder, os.X_OK):
        raise ValueError('终端目录不存在或不可访问')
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


def read_reply(p, meta):
    data = read(p)
    return dict(text=data.decode('utf8'), hash=file_version(data, meta), link=p.is_symlink(),
                readonly=readonly(p, meta))


def exact_read(root, name, scope):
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
        if os.path.normcase(part) in (METADATA if i == len(parts) - 1 else SKIP):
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
    return read_reply(p, meta)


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
            os.chown(tmp, meta.st_uid, meta.st_gid)
        shutil.copymode(p, tmp)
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


def discover(root):
    if (root / '.repo').is_dir() and shutil.which('repo'):
        result = sp.run(['repo', 'list', '-p'], cwd=root, capture_output=True, timeout=40, creationflags=FLAGS)
        if result.returncode == 0:
            return {'dirs': result.stdout.decode().splitlines(), 'scope': 'Repo 已检出项目'}
    repos = []
    for base in [root, *[p for p in root.iterdir() if p.name not in SKIP and p.is_dir() and not p.is_symlink()]]:
        if (base / '.git').exists():
            repos.append(base.relative_to(root).as_posix())
    return {'dirs': repos, 'scope': '根目录和一级子目录'}


def changes(p):
    fields = iter(git(p, 'status', '--porcelain=v1', '-z', '-unormal').split('\x00'))
    out = []
    for field in fields:
        if not field:
            continue
        state, name = field[:2], field[3:]
        old = next(fields) if any(c in state for c in 'RC') else ''
        out.append(dict(state=state, name=name, old=old))
    return out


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


RUN = r"""
import os,sys,subprocess,time,json,threading
from pathlib import Path
folder=Path(sys.argv[1])
def record(name,data):
    f=folder/(name+'.tmp')
    f.write_text(json.dumps(data))
    os.replace(f, folder/name)
def pulse():
    while True:
        try:
            record('pulse',time.time())
        except OSError:
            # Windows readers can briefly block os.replace. A missed beat
            # must not kill heartbeats for the rest of a long build.
            pass
        time.sleep(3)
threading.Thread(target=pulse,daemon=True).start()
with open(folder/'output','ab',buffering=0) as log:
    try:
        cmd=sys.stdin.buffer.read().decode()
        args=['powershell.exe','-NoLogo','-NoProfile','-NonInteractive','-Command',
              '[Console]::OutputEncoding=[Text.Encoding]::UTF8; '+cmd+'\nif (!$?) {if ($LASTEXITCODE) {exit $LASTEXITCODE}; exit 1}'] if os.name=='nt' else ['bash','-lc',cmd]
        code=subprocess.call(args,stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    except Exception as e:
        log.write(str(e).encode())
        code=127
record('exit',code)
"""


def task(q, root):
    ident = q.get('id') or uuid.uuid4().hex
    if not re.fullmatch('[0-9a-f]{32}', ident):
        raise ValueError('无效任务 ID')
    folder = Path.home()/'.cache'/'bsp-workbench'/ident
    if q['op'] == 'start':
        folder.mkdir(mode=0o700, parents=True)
        (folder/'project').write_text(str(root), encoding='utf8')
        (folder/'output').touch()
        proc = sp.Popen([sys.executable, '-I', '-c', RUN, str(folder)], cwd=root,
                        stdin=sp.PIPE, stdout=sp.DEVNULL, stderr=sp.DEVNULL,
                        start_new_session=os.name != 'nt', creationflags=FLAGS)
        proc.stdin.write(q['command'].encode())
        proc.stdin.close()
        return ident
    # Older builds did not store a project path.
    project = folder/'project'
    if project.exists() and Path(project.read_text(encoding='utf8')) != root:
        raise ValueError('构建日志不属于当前工程')
    offset = int(q['offset'])
    done = folder/'exit'
    pulse = folder/'pulse'
    code = int(done.read_text()) if done.exists() else None
    active = False
    if code is None and pulse.exists():
        last = float(pulse.read_text())
        active = 0 <= time.time() - last < 12
    with open(folder/'output', 'rb') as f:
        if not 0 <= offset <= os.fstat(f.fileno()).st_size:
            raise ValueError('构建日志位置无效，请从头读取')
        f.seek(offset)
        data = f.read(262144)
        return dict(chunk=base64.b64encode(data).decode(), offset=f.tell(),
                    more=f.tell()<os.fstat(f.fileno()).st_size, code=code, active=active)


def dir_stamp(p):
    st = p.stat()
    return st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns


def directory(root, p, q, cache=None, retry=True):
    dirs_only = q.get('dirsOnly', False)
    if type(dirs_only) is not bool:
        raise ValueError('无效的目录筛选参数')
    paged = any(key in q for key in ('limit', 'offset', 'revision', 'anchor'))
    limit, offset = q.get('limit'), q.get('offset', 0)
    revision, anchor = q.get('revision'), q.get('anchor')
    if paged and (type(limit) is not int or not 1 <= limit <= 1000
                  or type(offset) is not int or offset < 0
                  or (offset and (not revision or anchor is not None))):
        raise ValueError('无效的目录分页参数')
    stamp = dir_stamp(p) if paged and cache is not None else None
    reveal = revision is None and anchor is not None and offset == 0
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
            if os.path.normcase(e.name) in METADATA:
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
    if revision is not None and revision != current:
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
    return slice_page(root, items, current, anchor, offset, limit)


def slice_page(root, items, current, anchor, offset, limit, verify_at=None):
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
            raise ValueError('找不到指定目录项，请刷新后重试')
        offset = index // limit * limit
    if offset > len(items):
        raise ValueError('目录分页位置超出范围')
    return dict(root=str(root), items=items[offset:offset+limit], total=len(items),
                offset=offset, revision=current)


def handle(q, cache=None, cancelled=None):
    op = q['op']
    root = Path(q['root']).expanduser()
    if op == 'search':
        return search(root, q, cancelled)
    if op == 'poll' and root.is_absolute():
        return task(q, root.resolve())
    if not root.is_absolute() or not root.is_dir():
        raise ValueError('请输入存在的工程绝对路径')
    root = root.resolve()
    if op == 'terminalDir':
        return terminal_dir(root, q.get('path', ''))
    if op == 'read' and q.get('exactPath') is True:
        try:
            return exact_read(root, q.get('path'), q.get('scope', ''))
        except UnicodeDecodeError as exc:
            raise ValueError('仅支持 UTF-8 文本，可按回车搜索') from exc
        except (OSError, RuntimeError) as exc:
            raise ValueError('文件不存在或无法访问，可按回车搜索') from exc
        except ValueError as exc:
            raise ValueError(f'{exc}，可按回车搜索') from exc
    p = child(root, q.get('path', ''))
    if op == 'ls':
        return directory(root, p, q, cache)
    if op == 'read':
        return read_reply(p, p.lstat())
    if op == 'save':
        return save(p,q)
    if op == 'repos':
        return discover(root)
    if op == 'status':
        return changes(p)
    if op == 'history':
        # A repository with an unborn branch has no history. Other errors,
        # including a non-repository path, must still be visible.
        if git(p, 'rev-parse', '--quiet', '--verify', 'HEAD', missing_ok=True) is None:
            return []
        return git(p, 'log', '-40', '--format=%H%x09%as%x09%an%x09%s').splitlines()
    if op == 'show' and re.fullmatch('[a-f0-9]{40,64}',q['commit']):
        return git(p,'show','--no-color','--no-ext-diff','--no-textconv',q['commit'])
    if op == 'diff':
        stage = q.get('stage', False)
        paths = [q['name']]
        # Restrict both pathspecs to the layer that actually contains the
        # rename. Otherwise an RM looks like an addition in the index.
        layer = q.get('state', '')[:2].ljust(2)[0 if stage else 1]
        options = ['--cached'] if stage else []
        if q.get('old') and layer in ('R', 'C'):
            paths.append(q['old'])
            options.append('--find-renames' if layer == 'R' else '--find-copies')
        return git(p, '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
                   *options, '--', *paths)
    if op == 'start':
        return task(q,root)
    raise ValueError('不支持的操作')


def respond(raw, stream=False, cache=None, cancelled=None):
    try:
        q = json.loads(raw)
        if stream and q['op'] not in ('ls','read','terminalDir'):
            raise ValueError('只读目录通道')
        if cancelled is not None and q['op'] != 'search':
            raise ValueError('只读搜索通道')
        return json.dumps({'data':handle(q, cache if stream else None, cancelled)})
    except Exception as exc:
        return json.dumps({'error':str(exc)})


if __name__ == '__main__':
    if sys.argv[1:] == ['stream']:
        cache = {}
        for raw in sys.stdin.buffer:
            print('WB:' + respond(raw, True, cache), flush=True)
    elif sys.argv[1:] == ['search']:
        print(respond(sys.stdin.buffer.readline(), cancelled=input_closed), flush=True)
    elif sys.argv[1:] == ['search-stream']:
        for raw in sys.stdin.buffer:
            print('WB:' + respond(raw, cancelled=input_closed), flush=True)
    else:
        print(respond(sys.stdin.buffer.read()))
