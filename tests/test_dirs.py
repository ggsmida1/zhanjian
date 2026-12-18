import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from src import host


class Directory(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="目录测试")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def query(self, term, content=True):
        return host.handle(dict(op="search", root=str(self.root),
                                term=term, content=content))

    def test_persistent(self):
        (self.root / '中文 目录').mkdir()
        raw = b''.join((json.dumps(dict(op='ls', root=str(self.root), path=p))+'\n').encode()
                       for p in ['', 'missing', '中文 目录'])
        script = Path(host.__file__)
        proc = subprocess.run([sys.executable, '-I', str(script), 'stream'], input=raw,
                              capture_output=True, timeout=6, check=True)
        rows = [json.loads(line[3:]) for line in proc.stdout.splitlines()]
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[0]['data']['items'], [['中文 目录', True]])
        self.assertIn('error', rows[1])
        self.assertEqual(rows[2]['data']['items'], [])

    def test_directory_sort_skip_and_search(self):
        for name in ['a', 'B', 'out', '.repo', '.git']:
            folder = self.root / name
            folder.mkdir()
            (folder / 'test.c').write_bytes(b'hello')
        for i in range(300):
            (self.root / f'item {i:03}.c').touch()
        (self.root / 'needle.h').touch()
        rows = host.handle(dict(op='ls', root=str(self.root)))['items']
        self.assertEqual(rows[:3], [['a', True], ['B', True], ['out', True]])
        self.assertEqual(len(rows), 304)
        self.assertEqual(self.query('NEEDLE', False)['items'], [['needle.h', 1, '']])
        self.assertEqual(self.query('test.c', False)['items'],
                         [['a/test.c', 1, ''], ['B/test.c', 1, '']])

    def test_exact_cap_and_overflow(self):
        p = self.root / 'test.c'
        p.write_bytes(b'find\n' * 200)
        self.assertFalse(self.query('find')['partial'])
        p.write_bytes(b'find\n' * 201)
        result = self.query('find')
        self.assertTrue(result['partial'])
        self.assertEqual(result['reason'], 'limit')
        self.assertEqual(len(result['items']), 200)

    def test_preview_for_long_line(self):
        p = self.root / 'test.c'
        p.write_text('first\n'+'x'*600+'needle'+'y'*600, encoding='utf8')
        items = self.query('NEEDLE')['items']
        self.assertEqual(items[0][:2], ['test.c', 2])
        self.assertIn('needle', items[0][2])
        self.assertLessEqual(len(items[0][2]), 160)

    def test_ignore_binary_and_invalid_utf8(self):
        (self.root / 'binary').write_bytes(b'find\x00me')
        (self.root / 'invalid').write_bytes(b'find\n' + b'x'*16000 + b'\xff')
        (self.root / 'valid').write_bytes(b'FIND\r\n')
        self.assertEqual(self.query('find')['items'], [['valid', 1, 'FIND']])

    def test_unreadable_directory_reported(self):
        with patch.object(host.os, 'scandir', side_effect=PermissionError('locked')):
            result = self.query('abc')
        self.assertTrue(result['partial'])
        self.assertEqual(result['reason'], 'io')
        self.assertEqual(result['skipped'], 1)

    def test_timeout_even_with_no_files(self):
        (self.root / 'empty').mkdir()
        with patch.object(host.time, 'monotonic', side_effect=[0, 11, 12]):
            result = self.query('find')
        self.assertTrue(result['partial'])
        self.assertEqual(result['reason'], 'timeout')
