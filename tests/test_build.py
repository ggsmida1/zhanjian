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
