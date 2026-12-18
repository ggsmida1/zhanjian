"""One JSON request per invocation. Runs in the source host's Python 3."""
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
SKIP = {'.repo', '.git', 'node_modules', 'out', 'target', '__pycache__'}
FLAGS = getattr(sp, 'CREATE_NO_WINDOW', 0)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git(folder, *args, missing_ok=False):
    p = sp.run(['git', '--no-pager', '--no-optional-locks', '-C', str(folder),
                '-c', 'core.quotePath=false', '-c', 'color.ui=false', *args],
               capture_output=True, timeout=45, creationflags=FLAGS)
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
        # Check identity *after* the potentially slow read. A second editor
        # can replace the path while our descriptor still reads the old file.
        original = digest(read(p))
        now = p.lstat()
        if (not os.path.samestat(meta, now) or now.st_mtime_ns != meta.st_mtime_ns
                or now.st_mode != meta.st_mode or now.st_nlink != 1
                or now.st_size != meta.st_size or original != q['hash']):
            raise ValueError('文件已被外部修改。草稿仍保留，请复制后重新打开文件比对')
        os.replace(tmp, p)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return digest(data)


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


def search(root, q):
    term = q['term'].lower()
    content = q.get('content')
    result = []
    start = time.monotonic()
    for base, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in SKIP)
        for name in files:
            if len(result) >= 200 or time.monotonic()-start > 10:
                return dict(items=result, partial=True)
            p = Path(base) / name
            rel = p.relative_to(root).as_posix()
            if not content:
                if term in name.lower():
                    result.append([rel, 1, ''])
                continue
            try:
                if p.is_symlink() or not p.is_file() or p.stat().st_size > LIMIT:
                    continue
                for i, line in enumerate(p.read_text(encoding='utf8').splitlines()):
                    if term in line.lower():
                        result.append([rel, i+1, line.strip()[:160]])
                        if len(result) >= 200:
                            return dict(items=result, partial=True)
            except (UnicodeError, OSError):
                pass
    return dict(items=result, partial=False)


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
        record('pulse',time.time())
        time.sleep(3)
threading.Thread(target=pulse,daemon=True).start()
with open(folder/'output','ab',buffering=0) as log:
    try:
        cmd=sys.stdin.buffer.read().decode()
        args=['powershell.exe','-NoLogo','-NoProfile','-NonInteractive','-Command',
              '[Console]::OutputEncoding=[Text.Encoding]::UTF8; '+cmd+'\nif (!$?) {exit 1}'] if os.name=='nt' else ['bash','-lc',cmd]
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
        (folder/'output').touch()
        proc = sp.Popen([sys.executable, '-I', '-c', RUN, str(folder)], cwd=root,
                        stdin=sp.PIPE, stdout=sp.DEVNULL, stderr=sp.DEVNULL,
                        start_new_session=os.name != 'nt', creationflags=FLAGS)
        proc.stdin.write(q['command'].encode())
        proc.stdin.close()
        return ident
    offset = int(q['offset'])
    done = folder/'exit'
    pulse = folder/'pulse'
    code = int(done.read_text()) if done.exists() else None
    active = pulse.exists() and time.time()-float(pulse.read_text()) < 12
    with open(folder/'output', 'rb') as f:
        f.seek(offset)
        data = f.read(262144)
        return dict(chunk=base64.b64encode(data).decode(), offset=f.tell(),
                    more=f.tell()<os.fstat(f.fileno()).st_size, code=code, active=active)


def handle(q):
    op = q['op']
    root = Path(q['root']).expanduser()
    if not root.is_absolute() or not root.is_dir():
        raise ValueError('请输入存在的工程绝对路径')
    root = root.resolve()
    p = child(root, q.get('path', ''))
    if op == 'ls':
        items = sorted(([i.name, i.is_dir()] for i in p.iterdir() if i.name not in ('.git','.repo')),
                       key=lambda x:(not x[1], x[0].lower()))
        return dict(root=str(root),items=items)
    if op == 'read':
        data = read(p)
        return dict(text=data.decode('utf8'), hash=digest(data), link=p.is_symlink(),
                    readonly=readonly(p, p.lstat()))
    if op == 'save':
        return save(p,q)
    if op == 'search':
        return search(root,q)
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
    if op in ('start','poll'):
        return task(q,root)
    raise ValueError('不支持的操作')


def respond(raw, stream=False):
    try:
        q = json.loads(raw)
        if stream and q['op'] not in ('ls','read'):
            raise ValueError('只读目录通道')
        return json.dumps({'data':handle(q)})
    except Exception as exc:
        return json.dumps({'error':str(exc)})


if __name__ == '__main__':
    if sys.argv[1:] == ['stream']:
        for raw in sys.stdin.buffer:
            print('WB:' + respond(raw, True), flush=True)
    else:
        print(respond(sys.stdin.buffer.read()))
