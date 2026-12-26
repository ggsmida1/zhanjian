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
    job=None
    try:
        cmd=sys.stdin.buffer.read().decode()
        args=['powershell.exe','-NoLogo','-NoProfile','-NonInteractive','-Command',
              '[Console]::OutputEncoding=[Text.Encoding]::UTF8; '+cmd+'\nif (!$?) {if ($LASTEXITCODE) {exit $LASTEXITCODE}; exit 1}'] if os.name=='nt' else ['bash','-lc',cmd]
        proc=subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT,
                              start_new_session=os.name!='nt',
                              creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        if os.name=='nt':
            try:
                import ctypes
                k32=ctypes.windll.kernel32
                k32.CreateJobObjectW.restype=ctypes.c_void_p
                k32.CreateJobObjectW.argtypes=[ctypes.c_void_p,ctypes.c_wchar_p]
                k32.AssignProcessToJobObject.argtypes=[ctypes.c_void_p,ctypes.c_void_p]
                k32.TerminateJobObject.argtypes=[ctypes.c_void_p,ctypes.c_uint]
                k32.CloseHandle.argtypes=[ctypes.c_void_p]
                h=k32.CreateJobObjectW(None,None)
                if h and k32.AssignProcessToJobObject(h,int(proc._handle)):
                    job=(k32,h)
                elif h:
                    k32.CloseHandle(h)
            except Exception:
                job=None
        record('pid',{'runner':os.getpid(),'child':proc.pid,'pgid':proc.pid if os.name!='nt' else None})
        if (folder/'stopped').exists():
            try:
                if os.name=='nt':
                    if job:
                        job[0].TerminateJobObject(job[1],1)
                    subprocess.run(['taskkill','/F','/T','/PID',str(proc.pid)],
                                   stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                                   creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
                else:
                    os.killpg(proc.pid,signal.SIGTERM)
            except OSError:
                pass
        code=proc.wait()
        if (folder/'stopped').exists():
            if job:
                try:
                    job[0].TerminateJobObject(job[1],1)
                except Exception:
                    pass
            log.write('\n[Workbench] 构建已手动停止\n'.encode('utf8'))
            if code==0:
                code=-15
    except Exception as e:
        log.write(str(e).encode())
        code=127
    finally:
        if job:
            try:
                job[0].CloseHandle(job[1])
            except Exception:
                pass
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
