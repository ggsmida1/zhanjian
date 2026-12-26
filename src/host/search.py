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
