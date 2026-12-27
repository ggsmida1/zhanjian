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
                          verify_at=p, retry_missing=reveal)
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


def slice_page(root, items, current, anchor, offset, limit, verify_at=None, fallback=False,
               retry_missing=False):
    anchor_missing = False
    if anchor is not None:
        index = next((i for i, item in enumerate(items) if item[0] == anchor), None)
        # A reveal can target a new entry. A versioned lookup can also
        # lose an existing entry without changing a coarse directory stamp.
        if index is None and retry_missing:
            return None
        if verify_at is not None and index is not None:
            name, folder = items[index]
            try:
                entry = verify_at / name
                mode = entry.lstat().st_mode
                if stat.S_ISLNK(mode) or stat.S_ISDIR(mode) != folder:
                    return None
                # On Windows lstat can still succeed after a case-only rename.
                if os.name == 'nt' and entry.resolve(strict=True).name != name:
                    return None
            except (OSError, RuntimeError):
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
