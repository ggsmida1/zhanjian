import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from src import host


class Pages(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        for name in ['.git', '.repo', 'zDir', '空']:
            (self.root / name).mkdir()
        for name in ['A.c', 'b.c', '中文 驱动.c']:
            (self.root / name).touch()

    def ls(self, **opts):
        return host.handle(dict(op='ls', root=str(self.root), **opts))

    def test_picker_filter_and_tree_cache_isolation(self):
        cache = {}
        tree = dict(op='ls', root=str(self.root), limit=1)
        picker = dict(tree, dirsOnly=True)
        first = host.handle(tree, cache)
        with self.assertRaisesRegex(ValueError, '变化'):
            host.handle(dict(picker, revision=first['revision'], offset=1), cache)
        with patch.object(host.os, 'scandir', wraps=host.os.scandir) as scan:
            page = host.handle(picker, cache)
            self.assertEqual(page['total'], 2)
            second = dict(picker, offset=1, revision=page['revision'])
            self.assertEqual(host.handle(second, cache)['items'], [['空', True]])
            self.assertEqual(scan.call_count, 1)
        with self.assertRaisesRegex(ValueError, '变化'):
            host.handle(dict(second, dirsOnly=False), cache)
        with self.assertRaisesRegex(ValueError, '找不到'):
            self.ls(limit=1, dirsOnly=True, anchor='A.c')
        self.assertEqual(host.handle(tree, cache), first)

    def test_picker_pages_detect_changed_directories_and_skip_files(self):
        for i in range(501):
            (self.root / f'板 {i:03}').mkdir()
        request = dict(limit=250, dirsOnly=True)
        first = self.ls(**request)
        self.assertEqual(first['total'], 503)
        self.assertEqual(len(first['items']), 250)
        second = dict(request, revision=first['revision'], offset=250)
        (self.root / 'new.c').touch()
        rows = first['items'] + self.ls(**second)['items'] + self.ls(**dict(second, offset=500))['items']
        self.assertEqual(rows, [entry for entry in self.ls()['items'] if entry[1]])
        (self.root / 'new').mkdir()
        with self.assertRaisesRegex(ValueError, '变化'):
            self.ls(**second)
        (self.root / 'new' / 'test.c').touch()
        self.assertEqual(self.ls(path='new', **request)['total'], 0)
        with self.assertRaises(ValueError):
            self.ls(limit=1, dirsOnly='false')

    def test_paged_matches_legacy(self):
        full = self.ls()
        self.assertEqual(set(full), {'root', 'items'})
        first = self.ls(limit=2)
        self.assertEqual(first['total'], 5)
        self.assertEqual(first['offset'], 0)
        result = first['items']
        while len(result) < first['total']:
            page = self.ls(limit=2, offset=len(result), revision=first['revision'])
            self.assertEqual(page['offset'], len(result))
            self.assertGreater(len(page['items']), 0)
            result.extend(page['items'])
        self.assertEqual(full['items'], result)
        self.assertEqual(self.ls(path='空', limit=1)['items'], [])

    def test_reveal_last_file_with_one_scan(self):
        with patch.object(host.os, 'scandir', wraps=host.os.scandir) as scan:
            result = self.ls(limit=2, anchor='中文 驱动.c')
        self.assertEqual(scan.call_count, 1)
        self.assertEqual(result['offset'], 4)
        self.assertEqual(result['items'], [['中文 驱动.c', False]])
        with self.assertRaisesRegex(ValueError, '找不到'):
            self.ls(limit=2, anchor='removed.c')

    def test_modified_directory_refuses_to_mix_pages(self):
        first = self.ls(limit=2)
        (self.root/'b.c').rename(self.root/'other.c')
        with self.assertRaisesRegex(ValueError, '变化'):
            self.ls(limit=2, offset=2, revision=first['revision'])
        after = self.ls(limit=2)
        (self.root/'other.c').unlink()
        (self.root/'other.c').mkdir()
        with self.assertRaisesRegex(ValueError, '变化'):
            self.ls(limit=2, offset=2, revision=after['revision'])

    def test_stream_and_input_validation(self):
        q = dict(op='ls', root=str(self.root), limit=2)
        reply = json.loads(host.respond(json.dumps(q), stream=True))['data']
        self.assertEqual(reply, self.ls(limit=2))
        for opts in [{'limit': True}, {'limit': 0}, {'limit': 1001}, {'limit': '1'},
                     {'limit': 2, 'offset': -1}, {'offset': 1}, {'limit': 2, 'offset': 2},
                     {'limit': 2, 'offset': 2, 'revision': reply['revision'], 'anchor': 'A.c'}]:
            with self.subTest(opts=opts), self.assertRaises(ValueError):
                self.ls(**opts)

    def test_stream_reuses_one_snapshot_without_reusing_expired_or_changed_rows(self):
        cache = {}
        q = dict(op='ls', root=str(self.root), limit=2)
        def call(**opts):
            return json.loads(host.respond(json.dumps(dict(q, **opts)), True, cache))
        with patch.object(host.os, 'scandir', wraps=host.os.scandir) as scan:
            first = call()['data']
            second = dict(offset=2, revision=first['revision'])
            self.assertEqual(call(**second)['data']['items'], [['A.c', False], ['b.c', False]])
            self.assertEqual(scan.call_count, 1)
            with patch.object(host.time, 'monotonic', return_value=1e30):
                self.assertEqual(call(**second)['data']['offset'], 2)
            self.assertEqual(scan.call_count, 2)
            self.assertEqual(call()['data'], first)
            self.assertEqual(scan.call_count, 3)
            (self.root/'b.c').rename(self.root/'other.c')
            self.assertIn('变化', call(**second)['error'])
            self.assertEqual(scan.call_count, 4)

    def test_link_target_type_change_invalidates_pages_without_parent_change(self):
        # Simulate a symlink target changing outside the listed directory.
        # Windows CI may not grant permission to create actual symlinks.
        from contextlib import nullcontext
        from unittest.mock import Mock
        link, file = Mock(), Mock()
        link.name, file.name = 'z', 'a'
        link.is_symlink.return_value = True
        link.is_dir.return_value = True
        file.is_symlink.return_value = file.is_dir.return_value = False
        file.stat.return_value.st_file_attributes = 0
        cache = {}
        q = dict(op='ls', root=str(self.root), limit=1)
        with patch.object(host.os, 'scandir', side_effect=lambda _: nullcontext([file, link])):
            first = host.handle(q, cache)
            self.assertEqual(first['items'], [['z', True]])
            link.is_dir.return_value = False
            with self.assertRaisesRegex(ValueError, '变化'):
                host.handle(dict(q, revision=first['revision'], offset=1), cache)
            self.assertEqual(host.handle(q, cache)['items'], [['a', False]])
