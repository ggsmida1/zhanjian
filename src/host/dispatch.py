GIT_READS = ('repos', 'status', 'history', 'diff', 'show', 'blame')
GIT_OPERATIONS = GIT_READS + ('branches', 'switch', 'stageFiles', 'unstageFiles', 'commitStaged')


def handle_repos(root, q):
    result = discover(root, q.get('hints', []))
    if q.get('includeHead') is True and result['dirs']:
        # The status scan may take seconds or time out. The visible branch only needs HEAD.
        target = result['dirs'][0]
        try:
            result['head'] = dict(path=target, branch=read_head_branch(git_folder(root, target)))
        except (OSError, ValueError):
            pass  # Individual status requests surface missing/inaccessible repositories.
    return result


def handle_exact_read(root, q):
    try:
        return exact_read(root, q.get('path'), q.get('scope', ''), q.get('view'))
    except UnicodeDecodeError as exc:
        raise ValueError('仅支持 UTF-8 文本，可按回车搜索') from exc
    except (OSError, RuntimeError) as exc:
        raise ValueError('文件不存在或无法访问，可按回车搜索') from exc
    except ValueError as exc:
        raise ValueError(f'{exc}，可按回车搜索') from exc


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
        return handle_exact_read(root, q)
    if op == 'repos':
        return handle_repos(root, q)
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
        return save(p, q)
    if op == 'status':
        return git_status_request(p, q)
    if op in ('stageFiles', 'unstageFiles', 'commitStaged', 'switch'):
        with git_write_guard(p):
            if op == 'switch':
                return switch_branch(p, q.get('branch'), q.get('remoteRef'))
            if op == 'commitStaged':
                return commit_staged(p, q)
            return change_index(p, q)
    if op == 'branches':
        return local_branches(p)
    if op == 'blame':
        return blame_file(p, q.get('file', ''))
    if op == 'history':
        return git_history(p, q)
    if op == 'show' and COMMIT_ID.fullmatch(q['commit']):
        return git_show(p, q)
    if op == 'diff':
        return git_diff(p, q)
    if op == 'start':
        if 'spec' in q:
            q = dict(q, command=build_command(root, q['spec']))
        return task(q, root)
    raise ValueError('不支持的操作')


def respond(raw, stream=False, cache=None, cancelled=None, git_stream=False):
    try:
        q = json.loads(raw)
        if git_stream and q['op'] not in GIT_OPERATIONS:
            raise ValueError('Git 通道不支持此操作')
        if stream and q['op'] not in ('ls', 'read', 'terminalDir'):
            raise ValueError('只读目录通道')
        if cancelled is not None and q['op'] != 'search':
            raise ValueError('只读搜索通道')
        return json.dumps({'data': handle(q, cache if stream else None, cancelled)}, ensure_ascii=False, separators=(',', ':'))
    except Exception as exc:
        return json.dumps({'error': str(exc)}, ensure_ascii=False, separators=(',', ':'))


def write_all(out, data):
    # Python -u exposes raw stdout. A successful write can consume only
    # part of the buffer, including part of a multibyte character.
    view = memoryview(data)
    while view:
        sent = out.write(view)
        if not sent:
            raise BrokenPipeError('输出中断')
        view = view[sent:]


def write_reply(text):
    out = sys.stdout.buffer
    write_all(out, text.encode('utf-8'))
    write_all(out, b'\n')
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
