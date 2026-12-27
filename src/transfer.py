"""One local controller and one isolated peer over a single SSH connection."""
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import threading
import time

BLOCK = 256 * 1024
PARTIAL = re.compile(r"\.wb-resume-[0-9a-f]{64}\.part")


def write_all(out, data):
    buf = memoryview(data)
    while buf:
        n = out.write(buf)
        if not n:
            raise EOFError("写入中断")
        buf = buf[n:]


def send(out, obj):
    write_all(out, json.dumps(obj, ensure_ascii=True).encode("ascii") + b"\n")
    out.flush()


def read(inp):
    line = inp.readline(128 * 1024)
    if not line.endswith(b"\n"):
        raise EOFError("传输连接已断开")
    obj = json.loads(line)
    if "error" in obj:
        raise ValueError(obj["error"])
    return obj


def linked(info):
    if stat.S_ISLNK(info.st_mode):
        return True
    if not (getattr(info, "st_file_attributes", 0) & 1024):
        return False
    tag = getattr(info, "st_reparse_tag", 0)
    if tag:
        return bool(tag & 0x20000000) or tag == getattr(stat, "IO_REPARSE_TAG_APPEXECLINK", 0x8000001B)
    return True


def kind(path):
    return classify(os.lstat(path))


def classify(info):
    if not linked(info):
        if stat.S_ISDIR(info.st_mode):
            return "dir", 0
        if stat.S_ISREG(info.st_mode):
            return "file", info.st_size
    return "skip", 0


def directory(path):
    path = os.path.expanduser(path or "~")
    if not os.path.isabs(path):
        raise ValueError("请输入绝对路径")
    path = os.path.normpath(path)
    if not os.path.isdir(path):
        raise ValueError("目录不存在或无权访问")
    return path


def listing(path):
    path = directory(path)
    rows = []
    with os.scandir(path) as entries:
        for entry in entries:
            if PARTIAL.fullmatch(entry.name):
                continue
            try:
                t, size = kind(entry.path)
                entry.name.encode("utf-8")
            except (OSError, UnicodeError):
                continue
            if t != "skip":
                rows.append([entry.name, t == "dir", size])
    rows.sort(key=lambda row: (not row[1], row[0].casefold()))
    return dict(path=path, parent=os.path.dirname(path), items=rows)


def component(name):
    if (not isinstance(name, str) or name in ("", ".", "..") or
            any(c in name for c in "/\\\0") or
            (os.name == "nt" and (name.endswith((" ", ".")) or
             re.search(r'[:*?"<>|\x00-\x1f]', name) or
             re.match(r'^(con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)', name, re.I)))):
        raise ValueError("无效的目标文件名 " + str(name))
    name.encode("utf-8")
    return name


def source_snapshot(info):
    t, size = classify(info)
    # Include identity even when a rebuild preserved the size and timestamp.
    return t, size, (info.st_dev, info.st_ino, info.st_mtime_ns if t == "file" else None)


def walk(path, parts, tick):
    tick()
    t, size, version = source_snapshot(os.lstat(path))
    yield parts, t, size, version
    if t == "dir":
        for name in sorted(os.listdir(path)):
            if PARTIAL.fullmatch(name):
                continue
            yield from walk(os.path.join(path, name), parts + [name], tick)


def prefix_digest(stream, length, tick):
    digest = hashlib.sha256()
    while length:
        tick()
        block = stream.read(min(length, BLOCK))
        if not block:
            raise ValueError("校验期间文件已截断")
        digest.update(block)
        length -= len(block)
    return digest


def transmit(path, inp, out, tick, build_size=None):
    if not os.path.isabs(path):
        raise ValueError("请选择完整的源路径")
    path = os.path.normpath(path)
    root = component(os.path.basename(path))
    entries = list(walk(path, [root], tick))
    if entries[0][1] == "skip":
        raise ValueError("不传输链接或特殊文件")
    total = sum(size for _, _, size, _ in entries)
    skipped = sum(t == "skip" for _, t, _, _ in entries)
    send(out, dict(total=total, skipped=skipped))
    tick(total=total)
    for parts, t, size, version in entries:
        tick()
        if t == "skip":
            continue
        file = os.path.join(os.path.dirname(path), *parts)
        if source_snapshot(os.lstat(file)) != (t, size, version):
            raise ValueError("源文件已变化，请重新传输")
        send(out, dict(parts=parts, kind=t, size=size))
        if t == "dir":
            continue
        request = read(inp)
        if request["skip"]:
            tick(size)
            continue
        digest = hashlib.sha256()
        # Negotiation may outlive the selected file. Check the descriptor
        # before sending any bytes or even a resume-prefix digest.
        extra = getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        with open(file, "rb", opener=lambda p, flags: os.open(p, flags | extra)) as f:
            initial = os.fstat(f.fileno())
            if source_snapshot(initial) != (t, size, version):
                raise ValueError("源文件已变化，请重新传输")
            if build_size is not None and (initial.st_nlink != 1 or initial.st_size != build_size):
                raise ValueError("编译输出已变化或是硬链接，请刷新目录")
            remaining = size
            offset = request.get("offset", 0)
            if offset:
                if type(offset) is not int or not 0 < offset <= size:
                    raise ValueError("无效的续传位置")
                tick(checking=offset)
                prefix = prefix_digest(f, offset, tick)
                match = prefix.hexdigest() == request["prefix"]
                send(out, dict(resume=match))
                if match:
                    digest = prefix
                    remaining -= offset
                    tick(resumed=offset)
                else:
                    f.seek(0)
            while remaining:
                tick()
                data = f.read(min(remaining, BLOCK))
                if not data:
                    raise ValueError("源文件已截断")
                digest.update(data)
                write_all(out, data)
                tick(len(data))
                remaining -= len(data)
            if source_snapshot(os.fstat(f.fileno())) != (t, size, version):
                raise ValueError("源文件已变化，请重新传输")
        send(out, dict(sha256=digest.hexdigest()))
    send(out, dict(end=True))
    return read(inp)["result"]


def destination(parent, name, folder, policy):
    path = os.path.join(parent, component(name))
    if not os.path.lexists(path):
        return path
    if policy == "rename":
        stem, ext = (name, "") if folder else os.path.splitext(name)
        i = 1
        while os.path.lexists(path):
            path = os.path.join(parent, "{} ({}){}".format(stem, i, ext))
            i += 1
        return path
    t, _ = kind(path)
    if folder and t == "dir":
        return path
    if not folder and t == "file":
        return path if policy == "overwrite" else None
    raise ValueError("目标存在链接或类型冲突 " + path)


def partial_file(path, token):
    if not token:
        return tempfile.NamedTemporaryFile(dir=os.path.dirname(path), prefix=".wb-", suffix=".part", delete=False)
    name = os.path.join(os.path.dirname(path), ".wb-resume-" + token + ".part")
    try:
        f = open(name, "x+b", opener=lambda p, flags: os.open(p, flags, 0o600))
    except FileExistsError:
        info = os.lstat(name)
        if linked(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("续传缓存不是独立的普通文件")
        f = open(name, "r+b", opener=lambda p, flags: os.open(p, flags | getattr(os, "O_NOFOLLOW", 0)))
    try:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        current = os.fstat(f.fileno())
        if current.st_nlink != 1 or not os.path.samestat(os.lstat(name), current):
            raise ValueError("续传缓存已被替换")
        return f
    except Exception:
        f.close()
        raise


def overwrite_snapshot(path):
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return None
    if linked(info) or not stat.S_ISREG(info.st_mode):
        raise ValueError("目标文件已变化，请刷新后重试 " + path)
    return (info.st_mode, info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns,
            info.st_ctime_ns, info.st_nlink, info.st_uid, info.st_gid)


def receive_file(inp, path, size, policy, tick, out=None, token=None):
    # Negotiate only when there is a prefix. Fresh files cost no extra round trip.
    expected_size = size
    target = overwrite_snapshot(path) if policy == "overwrite" else None
    tmp = partial_file(path, token)
    keep = bool(token)
    identity = None
    offset = 0
    try:
        with tmp:
            identity = os.fstat(tmp.fileno())
            if out is not None:
                length = identity.st_size
                if 0 < length <= size:
                    tick(checking=length)
                    prefix = prefix_digest(tmp, length, tick)
                    send(out, dict(skip=False, offset=length, prefix=prefix.hexdigest()))
                    if read(inp)["resume"] is True:
                        offset = length
                        size -= offset
                    tick(resumed=offset)
                else:
                    send(out, dict(skip=False))
                if not offset and length:
                    tmp.seek(0)
                    tmp.truncate()
            while size:
                tick()
                data = inp.read(min(size, BLOCK))
                if not data:
                    raise EOFError("文件传输中断")
                tmp.write(data)
                tick(len(data))
                size -= len(data)
            # Hash the actual checkpoint after negotiation, including any
            # resumed prefix. A same-size edit can preserve its timestamps.
            tmp.flush()
            written = os.fstat(tmp.fileno())
            expected_hash = read(inp)["sha256"]
            tick()
            current = os.fstat(tmp.fileno())
            if current.st_size != expected_size or current.st_mtime_ns != written.st_mtime_ns:
                raise ValueError("传输期间缓存文件已变化")
            # Discard buffered prefix reads even for a fully resumed file.
            tmp.seek(0, os.SEEK_END)
            tmp.seek(0)
            digest = prefix_digest(tmp, expected_size, tick)
            if digest.hexdigest() != expected_hash:
                keep = False
                raise ValueError("文件校验失败 " + path)
            after = os.fstat(tmp.fileno())
            if after.st_size != expected_size or after.st_mtime_ns != written.st_mtime_ns:
                raise ValueError("传输期间缓存文件已变化")
        info = os.lstat(tmp.name)
        if (not os.path.samestat(info, identity) or linked(info) or info.st_nlink != 1
                or info.st_size != expected_size):
            raise ValueError("传输期间缓存文件已变化")
        # Overwrite covers only the file selected before negotiation. Use
        # exclusive publication for new files even under the overwrite policy.
        if policy == "overwrite" and overwrite_snapshot(path) != target:
            raise ValueError("目标文件已变化，请刷新后重试 " + path)
        if target is not None:
            if os.name != "nt":
                os.chmod(tmp.name, target[0] & 0o777)
            os.replace(tmp.name, path)
        elif os.name == "nt":
            os.rename(tmp.name, path)
        else:
            os.link(tmp.name, path)
        keep = False
        return offset, digest.hexdigest()
    finally:
        try:
            info = os.lstat(tmp.name)
            if identity and (not keep or not info.st_size) and os.path.samestat(info, identity):
                try:
                    os.unlink(tmp.name)
                except PermissionError:
                    if os.name == "nt":
                        os.chmod(tmp.name, 0o600)
                        os.unlink(tmp.name)
                    else:
                        raise
        except FileNotFoundError:
            pass


def receive(dest, name, policy, inp, out, tick, resume_key=None):
    dest = os.path.realpath(directory(dest))
    meta = read(inp)
    tick(total=meta["total"])
    skipped, copied, done, resumed = meta["skipped"], 0, 0, 0
    single_sha256 = None
    is_dir_transfer = False
    dirs = {(): dest}
    destinations = set()
    target = None
    while True:
        tick()
        msg = read(inp)
        if msg.get("end"):
            if target is None or done != meta["total"]:
                raise ValueError("传输记录不完整")
            result = dict(path=target, copied=copied, skipped=skipped, total=done,
                          resumed=resumed, verified=copied)
            if not is_dir_transfer and copied == 1 and single_sha256:
                result["sha256"] = single_sha256
            send(out, dict(result=result))
            return result
        parts, t, size = tuple(msg["parts"]), msg["kind"], msg["size"]
        if (not parts or parts[0] != name or parts[:-1] not in dirs or
                (len(parts) == 1 and target is not None) or t not in ("dir", "file")
                or size < 0 or size + done > meta["total"]):
            raise ValueError("无效的传输路径或大小")
        parent = dirs[parts[:-1]]
        if kind(parent)[0] != "dir" or os.path.commonpath([os.path.realpath(parent), dest]) != dest:
            raise ValueError("目标目录已变化")
        path = destination(parent, parts[-1], t == "dir", policy)
        # Overwrite applies to pre-existing files. Distinct Linux paths may
        # select the same name on Windows and would otherwise both count as verified.
        if policy == "overwrite":
            key = os.path.normcase(path)
            if key in destinations:
                raise ValueError("传输目标重名，请使用重命名策略 " + path)
            destinations.add(key)
        if len(parts) == 1:
            target = path or os.path.join(parent, name)
            if t == "dir":
                is_dir_transfer = True
        if t == "dir":
            os.makedirs(path, exist_ok=True)
            dirs[parts] = path
            continue
        done += size
        if path is None:
            send(out, dict(skip=True))
            skipped += 1
            tick(size)
            continue
        token = hashlib.sha256(json.dumps([resume_key, parts]).encode()).hexdigest() if resume_key else None
        got_resumed, file_hash = receive_file(inp, path, size, policy, tick, out, token)
        resumed += got_resumed
        if not is_dir_transfer and len(parts) == 1:
            single_sha256 = file_hash
        copied += 1


def exchange(q, local, inp, out, tick):
    if q["upload"] == local:
        if q.get("buildSize") is not None:
            path = q["source"]
            if (os.path.realpath(path) != path or kind(path) != ("file", q["buildSize"])
                    or os.stat(path).st_nlink != 1):
                raise ValueError("编译输出已变化或是链接，请刷新目录")
        return transmit(q["source"], inp, out, tick, q.get("buildSize"))
    return receive(q["dest"], q["name"], q["policy"], inp, out, tick, q.get("resumeKey"))


def controller(q, script):
    # The host is also validated by the native command. Paths only travel on stdin.
    if not re.fullmatch(r"(?!-)[a-zA-Z0-9_.@-]+", q["host"]):
        raise ValueError("请选择远程主机")
    q["name"] = component(re.split(r"[/\\]", q["source"].rstrip("/\\"))[-1])
    # Bind a partial to this installation, direction, host and both endpoints.
    # A fresh queue item for the same transfer can reuse it after a restart.
    if q.get("resumeKey"):
        identity = [q[k] for k in ("resumeKey", "upload", "host", "source", "dest")]
        q["resumeKey"] = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
    # Announce controls only after the buffered request reader has finished.
    # Otherwise it can read ahead and swallow a pause intended for os.read.
    send(sys.stdout.buffer, dict(ready=True))
    bootstrap = 'python3 -S -I -B -u -c "import sys;src=sys.stdin.buffer.read({});exec(src)" peer'.format(len(script))
    command = ["ssh.exe", "-T", "-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes",
               "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=10", "-o",
               "ServerAliveCountMax=2", q["host"], bootstrap]
    running = threading.Event()
    running.set()
    canceled = threading.Event()
    done = total_bytes = last = reused = 0

    def tick(n=0, total=None, resumed=None, checking=None):
        nonlocal last, done, total_bytes, reused
        running.wait()
        if canceled.is_set():
            raise ValueError("传输已取消")
        done += n
        if resumed is not None:
            reused += resumed
            done += resumed
        if total is not None:
            total_bytes = total
        now = time.monotonic()
        if total is not None or resumed is not None or checking or (n and now - last >= .18):
            last = now
            send(sys.stdout.buffer, dict(done=done, total=total_bytes, resumed=reused, checking=checking))

    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as peer:
        def controls():
            while True:
                cmd = sys.stdin.buffer.read(1)
                if cmd == b"p":
                    running.clear()
                elif cmd == b"r":
                    running.set()
                else:
                    canceled.set()
                    running.set()
                    peer.terminate()
                    return
        threading.Thread(target=controls, daemon=True).start()
        try:
            write_all(peer.stdin, script)
            remote = dict(upload=q["upload"], policy=q["policy"], name=q["name"])
            if q["upload"]:
                remote["dest"] = q["dest"]
                remote["resumeKey"] = q.get("resumeKey")
            else:
                remote.update(source=q["source"], buildSize=q.get("buildSize"))
            send(peer.stdin, remote)
            result = exchange(q, True, peer.stdout, peer.stdin, tick)
            if peer.wait(timeout=15):
                raise ValueError("远程传输未正常结束")
            return result
        finally:
            if peer.poll() is None:
                peer.terminate()


def main(mode):
    inp, out = sys.stdin.buffer, sys.stdout.buffer
    try:
        q = read(inp)
        if mode == "list":
            send(out, dict(data=listing(q["path"])))
        elif mode == "peer":
            exchange(q, False, inp, out, lambda *args, **kwargs: None)
        elif mode == "controller":
            send(out, dict(result=controller(q, src)))
    except Exception as err:
        send(out, dict(error=str(err) or "传输失败"))


if __name__ == "__main__":
    main(sys.argv[1])
