import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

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
            command = (
                'Write-Output "build-started"; '
                f'cmd.exe /d /c "ping -n 15 127.0.0.1 >nul & echo late > `"{marker}`""'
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
        self.assertFalse(marker.exists())
        self.assertFalse(pid_file.exists())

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
