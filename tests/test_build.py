import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from src import host

HOST = (Path(__file__).resolve().parents[1]/'src'/'host.py').read_bytes()
# Mirror the host transport. The helper can exceed Windows' command line limit.
BOOTSTRAP = f'import sys;src=sys.stdin.buffer.read({len(HOST)});exec(src) if len(src)=={len(HOST)} else sys.exit("incomplete helper")'


class BuildTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.root = self.home/'工程 A'
        self.root.mkdir()
        self.ident = 'a'*32
        self.folder = self.home/'.cache'/'bsp-workbench'/self.ident

    def request(self, op='poll', **fields):
        query = dict(op=op, root=str(self.root), id=self.ident, offset=0)
        query.update(fields)
        result = subprocess.run(
            [sys.executable, '-I', '-u', '-c', BOOTSTRAP], cwd=self.home,
            env=dict(os.environ, USERPROFILE=str(self.home), HOME=str(self.home)),
            input=HOST + json.dumps(query).encode(), capture_output=True, check=True, timeout=8)
        data = json.loads(result.stdout)
        if 'error' in data:
            raise ValueError(data['error'])
        return data['data']

    def run_build(self, command):
        self.assertEqual(self.request('start', command=command), self.ident)
        for _ in range(50):
            data = self.request()
            if data['code'] is not None:
                return data
            time.sleep(.1)
        self.fail('missing exit status')

    def test_native_status(self):
        command = 'cmd.exe /d /c exit 17' if os.name == 'nt' else 'exit 17'
        self.assertEqual(self.run_build(command)['code'], 17)

    def test_finished_and_project_bound(self):
        result = self.run_build("echo 'src/a.c:2:3: error: build'")
        self.assertEqual(result['code'], 0)
        self.assertIn(b'src/a.c:2:3:', base64.b64decode(result['chunk']))
        with self.assertRaises(ValueError):
            self.request(root=str(self.home))
        self.assertFalse(result['active'])
        self.root.rmdir()
        self.assertEqual(self.request()['chunk'], result['chunk'])

    def test_legacy_log(self):
        self.folder.mkdir(parents=True)
        (self.folder/'output').write_bytes(b'a'*262143 + '测试'.encode())
        (self.folder/'pulse').write_text(str(time.time()))
        first = self.request()
        self.assertTrue(first['active'])
        self.assertTrue(first['more'])
        second = self.request(offset=first['offset'])
        self.assertEqual(base64.b64decode(first['chunk']) + base64.b64decode(second['chunk']),
                         (self.folder/'output').read_bytes())
        (self.folder/'exit').write_text('0')
        self.assertFalse(self.request()['active'])

    def test_corrupt_exit_never_reports_success_or_authorizes_cleanup(self):
        self.folder.mkdir(parents=True)
        (self.folder / 'output').write_bytes(b'keep this diagnostic')
        (self.folder / 'exit').write_bytes(b'incomplete')
        for op in ('stop', 'poll', 'cleanBuild'):
            with self.subTest(op=op):
                with self.assertRaisesRegex(ValueError, '退出状态'):
                    self.request(op)
                self.assertEqual((self.folder / 'output').read_bytes(), b'keep this diagnostic')

    def test_runner_reaps_child_before_reporting_pid_publication_failure(self):
        import io
        from types import SimpleNamespace
        self.folder.mkdir(parents=True)
        (self.folder / 'pid').mkdir()  # atomic rename fails after Popen
        spawn, replace = subprocess.Popen, os.replace
        children, at_exit = [], []

        def launch(args, **kwargs):
            if args[0] == 'taskkill':
                self.assertEqual(args[-1], str(children[0].pid))
                return spawn(args, **kwargs)
            child = spawn([sys.executable, '-I', '-c', 'import time; time.sleep(10)'], **kwargs)
            children.append(child)
            return child

        def publish(source, target):
            if target == self.folder / 'exit':
                at_exit.append(children[0].returncode)
            replace(source, target)

        try:
            with patch.object(sys, 'argv', ['-c', str(self.folder), '4']), \
                    patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(b'test'))), \
                    patch.object(subprocess, 'Popen', launch), patch.object(os, 'replace', publish):
                exec(host.RUN, {})
            self.assertEqual((self.folder / 'exit').read_text(), '127')
            self.assertEqual(len(children), 1)
            self.assertIsNotNone(children[0].poll(), 'build still running after exit 127')
            self.assertEqual(at_exit, [children[0].returncode], 'exit published before reaping the child')
            self.assertTrue((self.folder / 'pid').is_dir())
        finally:
            for child in children:
                if child.poll() is None:
                    child.kill()
                child.wait(timeout=3)

    def test_runner_never_launches_a_truncated_command(self):
        import io
        from types import SimpleNamespace
        self.folder.mkdir(parents=True)
        command = 'echo 构建\necho complete'.encode()
        for received in (b'', 'echo 构建'.encode(), command, command + b'!'):
            with self.subTest(received=received), \
                    patch.object(sys, 'argv', ['-c', str(self.folder), str(len(command))]), \
                    patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(received))), \
                    patch.object(subprocess, 'Popen', side_effect=OSError('intercepted')) as shell:
                exec(host.RUN, {})
                if received == command:
                    shell.assert_called_once()
                    self.assertIn(command.decode(), shell.call_args.args[0][-1])
                else:
                    shell.assert_not_called()
                self.assertEqual((self.folder / 'exit').read_text(), '127')

    def test_start_passes_the_exact_utf8_byte_count_to_the_runner(self):
        command = 'echo 栈间'
        q = dict(op='start', id=self.ident, command=command)
        with patch.object(Path, 'home', return_value=self.home), patch.object(host.sp, 'Popen') as runner:
            runner.return_value.stdin.write.return_value = len(command.encode())
            self.assertEqual(host.task(q, self.root), self.ident)
            self.assertEqual(runner.call_args.args[0][-1], str(len(command.encode())))
            runner.return_value.stdin.write.assert_called_once_with(command.encode())

    def test_failed_runner_launch_leaves_no_unfinishable_task(self):
        q = dict(op='start', id=self.ident, command='echo started')
        with patch.object(Path, 'home', return_value=self.home), \
                patch.object(host.sp, 'Popen', side_effect=OSError('launch failed')):
            with self.assertRaisesRegex(OSError, 'launch failed'):
                host.task(q, self.root)
            self.assertFalse(self.folder.exists())
            # A collision with an earlier task must never clean that task.
            self.folder.mkdir(parents=True)
            (self.folder / 'output').write_bytes(b'old build')
            with self.assertRaises(FileExistsError):
                host.task(q, self.root)
            self.assertEqual((self.folder / 'output').read_bytes(), b'old build')

    def test_invalid_offset(self):
        self.folder.mkdir(parents=True)
        (self.folder/'output').touch()
        for offset in (-1, 1):
            with self.assertRaises(ValueError):
                self.request(offset=offset)

    def test_future_pulse(self):
        self.folder.mkdir(parents=True)
        (self.folder/'output').touch()
        (self.folder/'pulse').write_text(str(time.time()+600))
        self.assertFalse(self.request()['active'])

    @unittest.skipUnless(os.name == 'nt', 'Windows replacement sharing rules')
    def test_busy_reader_does_not_stop_heartbeat(self):
        # One poll overlaps replacement of the heartbeat. Keep the command
        # alive until the first contested write, then allow it to finish.
        self.request('start', command='Start-Sleep -Seconds 7; exit 19')
        pulse = self.folder / 'pulse'
        for _ in range(100):
            if pulse.exists():
                break
            time.sleep(.02)
        with pulse.open() as reader:
            before = float(reader.read())
            time.sleep(3.3)
        for _ in range(50):
            data = self.request()
            if data['code'] is not None:
                break
            time.sleep(.1)
        self.assertEqual(data['code'], 19)
        self.assertGreater(float(pulse.read_text()), before)

    def test_stop_running_build_and_child_tree(self):
        marker = self.root / 'should_not_exist.txt'
        if os.name == 'nt':
            # Use a real child process without depending on ICMP availability.
            python = sys.executable.replace("'", "''")
            command = (
                'Write-Output "build-started"; '
                f"& '{python}' -I -c 'import os, sys, time, pathlib; "
                "pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(15); "
                "pathlib.Path(sys.argv[2]).touch()' child_ready should_not_exist.txt"
            )
        else:
            command = f'echo build-started; (sleep 15; echo late > "{marker}") & wait'
        self.assertEqual(self.request('start', command=command), self.ident)
        pid_file = self.folder / 'pid'
        for _ in range(100):
            if pid_file.exists():
                break
            time.sleep(.05)
        self.assertTrue(pid_file.exists(), 'missing pid metadata')
        if os.name == 'nt':
            import _winapi
            ready = self.root / 'child_ready'
            for _ in range(100):
                if ready.exists() and ready.stat().st_size:
                    break
                time.sleep(.05)
            self.assertTrue(ready.exists(), 'child did not start')
            child = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, int(ready.read_text()))
            self.addCleanup(_winapi.CloseHandle, child)
        t0 = time.monotonic()
        res = self.request('stop')
        elapsed = time.monotonic() - t0
        self.assertTrue(res['stopped'])
        self.assertFalse(res['alreadyFinished'])
        self.assertLess(elapsed, 6.0)
        final = None
        for _ in range(60):
            data = self.request()
            if data['code'] is not None and not data['more']:
                final = data
                break
            time.sleep(.05)
        self.assertIsNotNone(final)
        self.assertNotEqual(final['code'], 0)
        self.assertTrue(final['stopped'])
        self.assertFalse(final['active'])
        text = base64.b64decode(final['chunk']).decode('utf8', 'replace')
        self.assertIn('构建已手动停止', text)
        if os.name == 'nt':
            self.assertEqual(_winapi.WaitForSingleObject(child, 1000), _winapi.WAIT_OBJECT_0)
        self.assertFalse(marker.exists())
        self.assertFalse(pid_file.exists())

    def test_posix_stop_checks_the_group_after_its_leader_exits(self):
        # A shell can exit on TERM while a compiler still ignores the signal.
        # Mock every signal, including probes, so this is safe on Windows too.
        for survivor in (True, False):
            signals = []

            def send(group, sig):
                self.assertEqual(group, 101)
                signals.append(sig)
                if sig == 0 and not survivor:
                    raise ProcessLookupError()

            with self.subTest(survivor=survivor), \
                    patch.object(host.os, 'name', 'posix'), \
                    patch.object(host.os, 'killpg', send, create=True), \
                    patch.object(host.os, 'kill', side_effect=AssertionError('PID reused')), \
                    patch.object(host.signal, 'SIGKILL', 9, create=True), \
                    patch.object(host, 'wait_file', return_value=True), \
                    patch.object(host.time, 'monotonic', side_effect=range(0, 40, 3)):
                host.kill_build_tree(dict(child=101, pgid=101), self.folder / 'exit')
            self.assertEqual(signals[0], host.signal.SIGTERM)
            self.assertIn(0, signals)
            self.assertEqual(signals.count(9), int(survivor))

    def test_stop_finished_and_guards(self):
        self.run_build('echo done')
        again = self.request('stop')
        self.assertFalse(again['stopped'])
        self.assertTrue(again['alreadyFinished'])
        self.assertEqual(again['code'], 0)
        self.assertFalse(self.request()['stopped'])
        with self.assertRaises(ValueError):
            self.request('stop', root=str(self.home))
        with self.assertRaises(ValueError):
            self.request('stop', id='b'*32)

    def test_stop_rechecks_the_runner_after_preparing_the_stop_flag(self):
        self.folder.mkdir(parents=True)
        (self.folder / 'project').write_text(str(self.root), encoding='utf8')
        (self.folder / 'pulse').write_text(str(time.time()))
        pid = self.folder / 'pid'
        done = self.folder / 'exit'
        write = Path.write_text

        def finish_or_replace(path, *args, **kwargs):
            result = write(path, *args, **kwargs)
            if path.name.startswith('stopped.'):
                if finished:
                    pid.unlink()
                    write(done, '0')
                else:
                    write(pid, json.dumps(dict(runner=201, child=202)))
            return result

        for finished in (False, True):
            pid.write_text(json.dumps(dict(runner=101, child=102)))
            with self.subTest(finished=finished), patch.object(Path, 'home', return_value=self.home), \
                    patch.object(Path, 'write_text', finish_or_replace), patch.object(host, 'kill_build_tree') as kill:
                q = dict(op='stop', id=self.ident)
                if finished:
                    self.assertEqual(host.task(q, self.root), dict(stopped=False, alreadyFinished=True, code=0))
                else:
                    with self.assertRaisesRegex(ValueError, '进程信息'):
                        host.task(q, self.root)
                kill.assert_not_called()
                self.assertFalse(list(self.folder.glob('stopped*')))

    def test_stop_requires_a_valid_heartbeat_before_using_pid(self):
        self.folder.mkdir(parents=True)
        (self.folder / 'project').write_text(str(self.root), encoding='utf8')
        (self.folder / 'pid').write_text(json.dumps({'runner': 999998, 'child': 999999}))
        for pulse in (None, 'nan'):
            with self.subTest(pulse=pulse), patch.object(Path, 'home', return_value=self.home), \
                    patch.object(host, 'kill_build_tree') as terminate:
                if pulse is not None:
                    (self.folder / 'pulse').write_text(pulse)
                with self.assertRaisesRegex(ValueError, '心跳'):
                    host.task(dict(op='stop', id=self.ident), self.root)
                terminate.assert_not_called()
                self.assertFalse((self.folder / 'stopped').exists())

    def test_stop_rejects_malformed_pid_or_unrelated_process_group(self):
        self.folder.mkdir(parents=True)
        (self.folder / 'project').write_text(str(self.root), encoding='utf8')
        (self.folder / 'pulse').write_text(str(time.time()))
        for change in (dict(child=True), dict(child=1), dict(child=2**48),
                       dict(pgid=True), dict(pgid=123), dict(job='false')):
            info = dict(runner=100, child=101, pgid=None)
            info.update(change)
            (self.folder / 'pid').write_text(json.dumps(info))
            with self.subTest(change=change), patch.object(Path, 'home', return_value=self.home), \
                    patch.object(host, 'kill_build_tree') as terminate:
                with self.assertRaisesRegex(ValueError, '进程信息'):
                    host.task(dict(op='stop', id=self.ident), self.root)
                terminate.assert_not_called()
                self.assertFalse((self.folder / 'stopped').exists())
        # Older metadata can omit the job flag. A new session owns its group.
        for pgid in (None, 101):
            info = dict(runner=100, child=101, pgid=pgid)
            (self.folder / 'pid').write_text(json.dumps(info))
            self.assertEqual(host.read_pid_info(self.folder / 'pid'), info)

    def test_stop_refuses_stale_heartbeat(self):
        self.folder.mkdir(parents=True)
        (self.folder/'project').write_text(str(self.root), encoding='utf8')
        (self.folder/'output').touch()
        (self.folder/'pulse').write_text(str(time.time() - 120), encoding='utf8')
        (self.folder/'pid').write_text(json.dumps({'runner': 999999, 'child': 999999, 'pgid': None}), encoding='utf8')
        with self.assertRaisesRegex(ValueError, '心跳已超时'):
            self.request('stop')

    def test_clean_build_deletes_finished_and_blocks_running(self):
        self.folder.mkdir(parents=True)
        (self.folder/'project').write_text(str(self.root), encoding='utf8')
        (self.folder/'output').write_text('log', encoding='utf8')
        with self.assertRaisesRegex(ValueError, '已结束'):
            self.request('cleanBuild')
        (self.folder/'exit').write_text('0', encoding='utf8')
        with self.assertRaises(ValueError):
            self.request('cleanBuild', root=str(self.home))
        self.assertTrue(self.request('cleanBuild'))
        self.assertFalse(self.folder.exists())
        # Idempotent when already removed.
        self.assertTrue(self.request('cleanBuild'))
