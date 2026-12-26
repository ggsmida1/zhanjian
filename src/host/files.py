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
