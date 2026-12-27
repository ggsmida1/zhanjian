from contextlib import contextmanager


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


def read_checked(p, info, count):
    with p.open('rb') as stream:
        # Never combine data from a replacement with the previous inode's
        # editor version, read-only status, or preview limits.
        opened = os.fstat(stream.fileno())
        if not os.path.samestat(info, opened) or not stat.S_ISREG(opened.st_mode):
            raise ValueError('读取期间文件已变化，请重新打开')
        data = stream.read(count)
        # A read can span several system calls. Do not return mixed bytes
        # as an editable version when a concurrent writer changed the inode.
        after = os.fstat(stream.fileno())
        if (len(data) < min(opened.st_size, count)
                or after.st_size != opened.st_size or after.st_mtime_ns != opened.st_mtime_ns
                # Windows path stat infers execute bits for .cmd/.bat, fstat does not.
                or after.st_nlink != info.st_nlink or (after.st_mode ^ info.st_mode) & 0o222):
            raise ValueError('读取期间文件已变化，请重新打开')
        return data


def read(p, info=None):
    if info is None:
        info = p.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > LIMIT:
        raise ValueError('仅支持 4 MiB 以内普通文件')
    # The file can grow between stat and open, including during save validation.
    data = read_checked(p, info, LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError('仅支持 4 MiB 以内普通文件')
    if b'\x00' in data:
        raise ValueError('二进制文件不支持编辑')
    return data


def readonly(p, meta):
    return (not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1
            or not meta.st_mode & 0o222 or not os.access(p, os.W_OK)
            or (hasattr(os, 'geteuid') and meta.st_uid != os.geteuid()))


def read_reply(p, meta, view=None):
    info = p.stat() if stat.S_ISLNK(meta.st_mode) else meta
    if view not in ('editor', 'head'):
        data = read(p, info)
        text = data.decode('utf8')
    else:
        size = info.st_size
        if not stat.S_ISREG(info.st_mode):
            return dict(problem='special', readonly=True)
        # Do not transfer a whole large file just to show its size. Limit both
        # reads even if the file grows between stat and opening the descriptor.
        large = size > LIMIT
        count = (PREVIEW_BYTES if view == 'head' else 8192) if large else LIMIT + 1
        data = read_checked(p, info, count)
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


@contextmanager
def save_guard(p, meta):
    # Helpers run in separate processes. Serialize the last identity check
    # and rename for this file only, with automatic release on process exit.
    busy = '另一个工作台进程正在保存此文件。草稿仍保留，请重新核对'
    if os.name == 'nt':
        # Holding the source open on Windows would block our own replacement.
        lock = p.with_name(f'.wb-save-{meta.st_dev:x}-{meta.st_ino:x}.lock')
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_TEMPORARY, 0o600)
        except FileExistsError as exc:
            raise ValueError(busy) from exc
    else:
        import fcntl
        fd = os.open(p, os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        if os.name != 'nt':
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise ValueError(busy) from exc
        yield
    finally:
        os.close(fd)


def save(p, q):
    meta = p.lstat()
    data = q['text'].encode()
    if len(data) > LIMIT or b'\0' in data:
        raise ValueError('内容过大或含二进制字符')
    if readonly(p, meta):
        raise ValueError('链接或只读文件，无法保存')
    fd, tmp = tempfile.mkstemp(dir=p.parent, prefix='.wb-')
    identity = None
    try:
        with os.fdopen(fd, 'wb') as out:
            identity = os.fstat(fd)
            out.write(data)
            out.flush()
            # Change permissions on the open file, never on a replacement
            # installed at its temporary name. Windows only exposes readonly.
            if hasattr(os, 'fchown') and (identity.st_uid, identity.st_gid) != (meta.st_uid, meta.st_gid):
                try:
                    os.fchown(fd, meta.st_uid, meta.st_gid)
                except PermissionError as exc:
                    # Applying the old mode to a different group could expose
                    # the draft to readers who could not read the source.
                    raise ValueError('无法保留原文件的所有者或属组，未保存') from exc
            if hasattr(os, 'fchmod'):
                os.fchmod(fd, stat.S_IMODE(meta.st_mode))
            os.fsync(fd)
        # Windows may finalize the write timestamp only when the handle closes.
        written = os.lstat(tmp)
        version = file_version(data, identity)
        source = read(p)
        original = file_version(source, meta)
        # Coarse filesystem timestamps can hide a same-length rewrite. Keep
        # this bounded read outside the lock, then recheck both paths inside.
        if (not os.path.samestat(identity, written) or written.st_size != len(data)
                or read_checked(Path(tmp), written, len(data) + 1) != data):
            raise ValueError('保存临时文件已被外部修改。草稿仍保留，请重试')
        with save_guard(p, meta):
            # A sync tool can preserve both size and mtime while we verify
            # the draft. Compare bytes again, then check the path identity
            # in case another editor replaced it during this last read.
            try:
                changed = original != q['hash'] or read_checked(p, meta, len(source) + 1) != source
            except ValueError:
                changed = True  # Report the same save conflict for a replaced file.
            now = p.lstat()
            if (changed or not os.path.samestat(meta, now) or now.st_mtime_ns != meta.st_mtime_ns
                    or now.st_mode != meta.st_mode or now.st_nlink != 1
                    or now.st_uid != meta.st_uid or now.st_gid != meta.st_gid
                    or now.st_size != meta.st_size):
                raise ValueError('文件已被外部修改。草稿仍保留，请复制后重新打开文件比对')
            staged = os.lstat(tmp)
            if (not os.path.samestat(identity, staged)
                    or staged.st_nlink != 1 or staged.st_size != len(data)
                    or staged.st_uid != meta.st_uid or staged.st_gid != meta.st_gid
                    or staged.st_mtime_ns != written.st_mtime_ns):
                raise ValueError('保存临时文件已被外部修改。草稿仍保留，请重试')
            os.replace(tmp, p)
            tmp = None
    finally:
        if tmp is not None and identity is not None:
            try:
                if os.path.samestat(identity, os.lstat(tmp)):
                    os.unlink(tmp)
            except FileNotFoundError:
                pass
    return version


DISCOVERY_ENTRIES = 4096
DISCOVERY_DIRS = 512
DISCOVERY_PROJECTS = 4096
DISCOVERY_SECONDS = 10
DEPRIORITIZED_PREFIXES = ('external/', 'prebuilts/', 'cts/', 'platform_testing/', 'toolchain/', 'test/')
