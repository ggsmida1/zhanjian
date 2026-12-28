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

    def test_picker_anchor_restores_parent_page_and_allows_paging_both_ways(self):
        target = '板 卡 😀'
        for name in ['a', 'b', 'c', target, '韩']:
            (self.root / name).mkdir()
        (self.root / target / 'hidden.c').touch()
        query = dict(op='ls', root=str(self.root), dirsOnly=True, limit=2)
        cache = {}
        first = host.handle(query, cache)
        # The picker changes root on descent, unlike a tree expansion.
        child = host.handle(dict(query, root=str(self.root / target)), cache)
        self.assertEqual(child['total'], 0)
        parent = dict(query, revision=first['revision'])
        with patch.object(host.os, 'scandir', wraps=host.os.scandir) as scan:
            page = host.handle(dict(parent, anchor=target), cache)
            self.assertEqual(page['offset'], 4)
            self.assertEqual(page['items'], [[target, True], ['空', True]])
            self.assertEqual(page['total'], 7)
            self.assertEqual(host.handle(dict(parent, offset=2), cache)['items'],
                             [['c', True], ['zDir', True]])
            self.assertEqual(host.handle(dict(parent, offset=6), cache)['items'], [['韩', True]])
            scan.assert_not_called()
        # A new connection has no cached snapshot. Anchoring must still work.
        self.assertEqual(host.handle(dict(parent, anchor=target), {}), page)
        self.assertEqual(host.handle(dict(query, anchor=target)), page)

    def test_picker_anchor_relocates_after_churn_and_rejects_missing_directory(self):
        query = dict(op='ls', root=str(self.root), dirsOnly=True, limit=2, anchor='空')
        first = host.handle(query, {})
        self.assertEqual(first['offset'], 0)
        original = dict(query, revision=first['revision'])
        (self.root / 'new.c').touch()
        self.assertEqual(host.handle(original, {}), first)
        (self.root / 'before').mkdir()
        with self.assertRaisesRegex(ValueError, '变化'):
            host.handle(original, {})
        shifted = host.handle(query, {})
        self.assertEqual(shifted['offset'], 2)
        self.assertEqual(shifted['items'], [['空', True]])
        (self.root / '空').rename(self.root / 'renamed')
        (self.root / '空').touch()
        with self.assertRaisesRegex(ValueError, '找不到'):
            host.handle(query, {})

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

    def test_reveal_reuses_live_snapshot_without_extending_expiry(self):
        cache = {}
        q = dict(op='ls', root=str(self.root), limit=2)
        reveal = dict(q, anchor='b.c')
        with patch.object(host.time, 'monotonic', return_value=10) as clock, \
                patch.object(host.os, 'scandir', wraps=host.os.scandir) as scan:
            first = host.handle(q, cache)
            clock.return_value = 14
            page = host.handle(reveal, cache)
            self.assertEqual(page['revision'], first['revision'])
            self.assertEqual(page['offset'], 2)
            self.assertEqual(page['items'], [['A.c', False], ['b.c', False]])
            last = host.handle(dict(q, offset=4, revision=page['revision']), cache)
            self.assertEqual(last['items'], [['中文 驱动.c', False]])
            self.assertEqual(scan.call_count, 1)
            clock.return_value = 15
            self.assertEqual(host.handle(reveal, cache), page)
            self.assertEqual(scan.call_count, 2)
            self.assertEqual(host.handle(q, cache), first)
            self.assertEqual(scan.call_count, 3)

    def test_reveal_rechecks_missing_name_even_when_directory_stamp_is_coarse(self):
        q = dict(op='ls', root=str(self.root), limit=2)
        cache = {}
        with patch.object(host, 'dir_stamp', return_value=(1, 2, 3, 4)), \
                patch.object(host.os, 'scandir', wraps=host.os.scandir) as scan:
            first = host.handle(q, cache)
            (self.root / 'new.c').touch()
            page = host.handle(dict(q, anchor='new.c'), cache)
            self.assertEqual(scan.call_count, 2)
            self.assertNotEqual(page['revision'], first['revision'])
            self.assertIn(['new.c', False], page['items'])
            with self.assertRaisesRegex(ValueError, '找不到'):
                host.handle(dict(q, anchor='missing', revision=page['revision']), cache)
            self.assertEqual(scan.call_count, 2)
            (self.root / 'new.c').unlink()
            (self.root / 'new.c').mkdir()
            changed = host.handle(dict(q, anchor='new.c'), cache)
            self.assertIn(['new.c', True], changed['items'])
            (self.root / 'new.c').rmdir()
            with self.assertRaisesRegex(ValueError, '找不到'):
                host.handle(dict(q, anchor='new.c'), cache)
            self.assertEqual(scan.call_count, 4)

    def test_versioned_anchor_rechecks_an_existing_cached_name_on_coarse_filesystems(self):
        q = dict(op='ls', root=str(self.root), limit=2)
        target = self.root / 'b.c'
        with patch.object(host, 'dir_stamp', return_value=(1, 2, 3, 4)):
            for replacement in ('directory', 'missing'):
                cache = {}
                first = host.handle(q, cache)
                anchor = dict(q, revision=first['revision'], anchor=target.name)
                target.unlink()
                if replacement == 'directory':
                    target.mkdir()
                with self.subTest(replacement=replacement), self.assertRaisesRegex(ValueError, '变化'):
                    host.handle(anchor, cache)
                if target.is_dir():
                    target.rmdir()
                target.touch()

    def test_anchor_does_not_return_wrong_spelling_after_a_case_only_rename(self):
        q = dict(op='ls', root=str(self.root), limit=2)
        cache = {}
        with patch.object(host, 'dir_stamp', return_value=(1, 2, 3, 4)):
            first = host.handle(q, cache)
            (self.root / 'b.c').rename(self.root / 'B.c')
            with self.assertRaisesRegex(ValueError, '找不到'):
                host.handle(dict(q, anchor='b.c'), cache)
            page = host.handle(dict(q, anchor='B.c'), cache)
            self.assertIn(['B.c', False], page['items'])
            self.assertNotEqual(first['revision'], page['revision'])

    def test_reveal_separates_filter_path_and_directory_identity(self):
        q = dict(op='ls', root=str(self.root), limit=1, anchor='空')
        cache = {}
        (self.root / 'zDir' / '空').mkdir()
        with patch.object(host, 'dir_stamp', return_value=(1, 2, 3, 4)) as stamp, \
                patch.object(host.os, 'scandir', wraps=host.os.scandir) as scan:
            self.assertEqual(host.handle(q, cache)['total'], 5)
            picker = dict(q, dirsOnly=True)
            self.assertEqual(host.handle(picker, cache)['total'], 2)
            self.assertEqual(host.handle(dict(picker, path='zDir'), cache)['total'], 1)
            self.assertEqual(scan.call_count, 3)
            (self.root / 'before').mkdir()
            stamp.return_value = (1, 9, 3, 4)
            self.assertEqual(host.handle(picker, cache)['offset'], 2)
            self.assertEqual(scan.call_count, 4)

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

    def test_stream_keeps_large_parent_while_opening_small_children(self):
        cache = {}
        q = dict(op='ls', root=str(self.root), limit=2)
        with patch.object(host.os, 'scandir', wraps=host.os.scandir) as scan:
            first = host.handle(q, cache)
            self.assertEqual(host.handle(dict(q, path='空'), cache)['items'], [])
            page = dict(q, revision=first['revision'], offset=2)
            self.assertEqual(host.handle(page, cache)['items'], [['A.c', False], ['b.c', False]])
            self.assertEqual(scan.call_count, 2)
            (self.root / 'b.c').rename(self.root / 'new.c')
            with self.assertRaisesRegex(ValueError, '变化'):
                host.handle(page, cache)

    def test_stream_refuses_stale_page_if_directory_changes_during_scan(self):
        from contextlib import contextmanager
        q = dict(op='ls', root=str(self.root), limit=2)
        page = dict(q, offset=2, revision=self.ls(limit=2)['revision'])
        scan = host.os.scandir
        changed = False

        @contextmanager
        def rename_after_listing(path):
            nonlocal changed
            with scan(path) as entries:
                yield entries
            if not changed:
                (self.root / 'b.c').rename(self.root / 'new.c')
                changed = True

        # A reopened connection has no snapshot yet. Change the directory
        # after enumeration but before the helper verifies its timestamp.
        cache = {}
        with patch.object(host.os, 'scandir', rename_after_listing), \
                patch.object(host, 'dir_stamp', side_effect=lambda _: int(changed)):
            with self.assertRaisesRegex(ValueError, '变化'):
                host.handle(page, cache)
        self.assertFalse(cache)
        self.assertEqual(host.handle(q, cache)['revision'], self.ls(limit=2)['revision'])

    def test_stream_picker_rechecks_once_and_limits_continuous_churn(self):
        q = dict(op='ls', root=str(self.root), limit=1, dirsOnly=True)
        first = host.handle(q)
        page = dict(q, revision=first['revision'], offset=1)
        for stamps, stable in [([1, 2, 2, 2], True), ([1, 2, 3, 4], False)]:
            cache = {}
            with self.subTest(stable=stable), \
                    patch.object(host, 'dir_stamp', side_effect=stamps), \
                    patch.object(host.os, 'scandir', wraps=host.os.scandir) as scan:
                if stable:
                    self.assertEqual(host.handle(page, cache)['items'], [['空', True]])
                else:
                    with self.assertRaisesRegex(ValueError, '变化'):
                        host.handle(page, cache)
                    self.assertFalse(cache)
                self.assertEqual(scan.call_count, 2)

    def test_picker_fallback_returns_anchor_page_or_first_page_in_one_call(self):
        q = dict(op='ls', root=str(self.root), limit=1, dirsOnly=True)
        first = host.handle(q)
        # Reordered parent directory: stale revision + fallback still locates anchor in one call.
        (self.root / '000_added').mkdir()
        moved = host.handle(dict(q, anchor='空', revision=first['revision'], fallback=True))
        self.assertEqual(moved['items'], [['空', True]])
        self.assertEqual(moved['offset'], 2)
        self.assertNotIn('anchorMissing', moved)
        # Deleted/renamed anchor: returns first page with anchorMissing flag in one call.
        (self.root / '空').rmdir()
        missing = host.handle(dict(q, anchor='空', revision=moved['revision'], fallback=True))
        self.assertEqual(missing['offset'], 0)
        self.assertTrue(missing['anchorMissing'])
        self.assertEqual(missing['items'], [['000_added', True]])
        # Empty directory fallback still returns offset 0 cleanly.
        empty_dir = self.root / 'empty_parent'
        empty_dir.mkdir()
        empty = host.handle(dict(op='ls', root=str(empty_dir), limit=1, dirsOnly=True, anchor='gone', fallback=True))
        self.assertEqual(empty['items'], [])
        self.assertTrue(empty['anchorMissing'])
        # Invalid fallback combinations are rejected.
        with self.assertRaises(ValueError):
            host.handle(dict(q, fallback=True))
        with self.assertRaises(ValueError):
            host.handle(dict(q, anchor='zDir', fallback='yes'))
