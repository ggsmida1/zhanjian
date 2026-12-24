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

    def exact(self, path, scope=''):
        return host.handle(dict(op='read', root=str(self.root), path=path, scope=scope, exactPath=True))

    def test_exact_read_no_enumeration_and_unchanged_stream_reply(self):
        name = '板 卡/Drivers/Startup.S'
        target = self.root / name
        target.parent.mkdir(parents=True)
        target.write_bytes(b'\xef\xbb\xbfstart\r\n')
        normal = dict(op='read', root=str(self.root), path=name)
        expected = host.handle(normal)
        with patch.object(os, 'scandir', side_effect=AssertionError('scanned siblings')), \
                patch.object(os, 'listdir', side_effect=AssertionError('listed siblings')), \
                patch.object(host, 'search', side_effect=AssertionError('started a search')):
            for scope in ['', '板 卡', '板 卡/Drivers']:
                self.assertEqual(self.exact(name, scope), expected)
        scoped = dict(normal, exactPath=True, scope='板 卡')
        data = b''.join((json.dumps(q) + '\n').encode() for q in
                        [scoped, dict(scoped, scope='板'), normal, scoped])
        proc = subprocess.run([sys.executable, '-I', '-S', host.__file__, 'stream'], input=data,
                              capture_output=True, timeout=5, check=True)
        lines = proc.stdout.splitlines()
        self.assertTrue(all(line.startswith(b'WB:') for line in lines))
        first, invalid, ordinary, last = [json.loads(line[3:]) for line in lines]
        self.assertIn('回车搜索', invalid['error'])
        self.assertEqual([first, ordinary, last], [{'data': expected}] * 3)

    def test_exact_read_checks_path_and_scope_before_descent(self):
        bad = ['', '.', '..', '/src/test.c', 'x//y', 'x/', 'x/./y', 'x/../y', 'D:/tmp',
               'x/C:tmp', 'x\\y', 'x\x00y', '.git', 'x/.repo', None, False, []]
        bad += ['src/' + part + '/a.c' for part in host.SKIP]
        if os.name == 'nt':
            bad += ['a:stream', 'x/foo.c:stream', 'NUL', 'aux.h', 'cOnIn$.log', 'COM¹.c',
                    'src/LPT3/a.c', 'foo ./a', 'x/abc ', 'x/.GIT/test', 'x/OUT/test']
        with patch.object(Path, 'lstat', side_effect=AssertionError('invalid lookup')), \
                patch.object(host, 'child', side_effect=AssertionError('resolved before checks')):
            for name in bad:
                with self.subTest(name=name), self.assertRaisesRegex(ValueError, '回车搜索'):
                    self.exact(name)
            for scope in ['src/a.c', 'src/', 'sr', 'Src', '../src', 'other', None, False, []]:
                with self.subTest(scope=scope), self.assertRaisesRegex(ValueError, '回车搜索'):
                    self.exact('src/a.c', scope)

    def test_exact_read_only_boolean_true_and_real_spelling(self):
        folder = self.root / 'Board'
        folder.mkdir()
        (folder / 'Makefile').write_bytes(b'valid')
        for value in [False, 'true', 1, None]:
            query = dict(op='read', root=str(self.root), path='Board/./Makefile',
                         scope='unrelated', exactPath=value)
            self.assertEqual(host.handle(query)['text'], 'valid')
        with patch.object(host, 'read', side_effect=AssertionError('read invalid file')):
            for path in ['Board', 'Board/Makefile/x', 'Board/missing', 'board/Makefile', 'Board/makefile']:
                with self.subTest(path=path), self.assertRaisesRegex(ValueError, '回车搜索'):
                    self.exact(path)

    def test_exact_read_rejects_links_and_preserves_read_limits(self):
        folder = self.root / 'drivers'
        folder.mkdir()
        file = folder / 'a.c'
        file.write_bytes(b'a')
        link = self.root / 'alias'
        if os.name == 'nt':
            import _winapi
            _winapi.CreateJunction(str(folder), str(link))
        else:
            link.symlink_to(folder, target_is_directory=True)
            (self.root / 'link.c').symlink_to(file)
            os.mkfifo(self.root / 'fifo')
        other = self.root / 'hard.c'
        os.link(file, other)
        bad = ['alias/a.c', 'hard.c'] + ([] if os.name == 'nt' else ['link.c', 'fifo'])
        with patch.object(host, 'read', side_effect=AssertionError('followed link')):
            for path in bad:
                with self.subTest(path=path), self.assertRaisesRegex(ValueError, '回车搜索'):
                    self.exact(path)
        other.unlink()
        file.write_bytes(b'x' * host.LIMIT)
        self.assertEqual(len(self.exact('drivers/a.c')['text']), host.LIMIT)
        for data, why in [(b'b\x00', '二进制'), (b'\xff', 'UTF-8'), (b'x' * (host.LIMIT + 1), '4 MiB')]:
            file.write_bytes(data)
            with self.assertRaisesRegex(ValueError, why + '.*回车搜索'):
                self.exact('drivers/a.c')

    def test_terminal_cwd_read_only_and_literal(self):
        path = "驱动 目录/board's $(demo); &"
        folder = self.root / path
        folder.mkdir(parents=True)
        for name, expected in [('', self.root), (path, folder)]:
            raw = json.dumps(dict(op='terminalDir', root=str(self.root), path=name))
            self.assertEqual(json.loads(host.respond(raw, stream=True)),
                             {'data': str(expected.resolve())})
        folder.rmdir()
        with self.assertRaises(ValueError):
            host.handle(dict(op='terminalDir', root=str(self.root), path=path))

    def test_terminal_cwd_rejects_invalid_paths_before_join(self):
        (self.root / 'src').mkdir()
        (self.root / 'file').touch()
        for path in [None, False, [], 'file', 'missing', '../outside', 'src/..',
                     'src/../src', '/src', str(self.root), 'C:/src', 'C:src',
                     'src//tmp', './src', 'src\\..', 'src\x00']:
            with self.subTest(path=path), self.assertRaises(ValueError):
                host.handle(dict(op='terminalDir', root=str(self.root), path=path))

    def test_terminal_cwd_rejects_link_outside_project(self):
        root = self.root / 'project'
        root.mkdir()
        other = self.root / 'project-other'
        (other / 'sub').mkdir(parents=True)
        link = root / 'alias'
        for target, alias in [(other, link), (root, other / 'back')]:
            if os.name == 'nt':
                import _winapi
                _winapi.CreateJunction(str(target), str(alias))
            else:
                alias.symlink_to(target, target_is_directory=True)
        for name in ['alias', 'alias/sub', 'alias/back']:
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, '超出当前工程'):
                host.handle(dict(op='terminalDir', root=str(root), path=name))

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

    def test_exact_filename_precedes_partial_names_before_truncation(self):
        folder = self.root / '相机 驱动'
        folder.mkdir()
        names = [f'rk{i:03}_sensor.c' for i in range(200)]
        for name in names + ['Sensor.c']:
            (folder / name).touch()
        result = self.query('SENSOR.C', False)
        self.assertEqual(result['reason'], 'limit')
        self.assertEqual(len(result['items']), 200)
        self.assertEqual(result['items'][0], ['相机 驱动/Sensor.c', 1, ''])
        self.assertEqual(self.query(r'.\SENSOR.C', False), result)
        self.assertEqual([row[0] for row in result['items'][1:]],
                         ['相机 驱动/' + name for name in names[:-1]])
        (folder / names[-1]).unlink()
        self.assertFalse(self.query('sensor.c', False)['partial'])
        self.assertEqual(self.query('sensor', False)['items'][0][0], '相机 驱动/' + names[0])
        # The 201st item can be the first file in a new directory.
        (folder / 'driver').mkdir()
        (folder / 'Sensor.c').rename(folder / 'driver' / 'Sensor.c')
        (folder / names[-1]).touch()
        result = self.query('sensor.c', False)
        self.assertEqual(result['reason'], 'limit')
        self.assertEqual(len(result['items']), 200)
        self.assertEqual(result['items'][0][0], '相机 驱动/driver/Sensor.c')

    def test_preview_keeps_literal_whitespace_in_the_first_hit(self):
        path = self.root / '板 卡.dts'
        for term, line in [(' probe ', '    PROBE   '), ('  ', '   '),
                           (' 使能', '\t 使能 = 1;'), ('使能 ', '使能 '),
                           (' i\u0307 ', ' İ '), (' 传感器 ', 'x' * 65535 + ' 传感器 ')]:
            with self.subTest(term=term):
                path.write_bytes(('header\r\n' + line).encode())
                result = self.query(term)
                self.assertEqual(len(result['items']), 1)
                name, number, preview = result['items'][0]
                self.assertEqual((name, number), (path.name, 2))
                self.assertIn(term, preview.lower())
                self.assertLessEqual(len(preview), 160)

    def test_exact_name_in_subtree_precedes_nearby_names_already_seen(self):
        for rel in ['sensor.c.bak', 'arch/old_sensor.c', 'drivers/media/Sensor.c',
                    'vendor/芯片 A/sensor.c', 'vendor/芯片 A/test_sensor.c']:
            p = self.root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b'sensor.c')
        self.assertEqual([hit[0] for hit in self.query('sensor.c', False)['items']], [
            'drivers/media/Sensor.c', 'vendor/芯片 A/sensor.c', 'sensor.c.bak',
            'arch/old_sensor.c', 'vendor/芯片 A/test_sensor.c'])
        self.assertEqual(self.query('sensor.c')['items'][0][0], 'sensor.c.bak')
        self.assertEqual(self.query(r'芯片 A\sensor.c', False)['items'],
                         [['vendor/芯片 A/sensor.c', 1, '']])

    def test_pasted_path_precedes_similar_paths_before_truncation(self):
        real = 'drivers/相机 A/Sensor.c'
        target = self.root / real
        target.parent.mkdir(parents=True)
        target.touch()
        alias = self.root / 'archive' / target.parent.relative_to(self.root)
        alias.mkdir(parents=True)
        for i in range(201):
            (alias / f'sensor.c.{i:03}').touch()
        term = r'DRIVERS\相机 A\sensor.c'
        with patch.object(os, 'scandir', wraps=os.scandir) as scans:
            result = self.query(term, False)
        self.assertEqual(result['reason'], 'limit')
        self.assertEqual(len(result['items']), 200)
        self.assertEqual(result['items'][0], [real, 1, ''])
        self.assertEqual(result['items'][1][0], 'archive/drivers/相机 A/sensor.c.000')
        self.assertEqual(scans.call_count, 6)
        # Scope still bounds traversal even if another subtree is a closer match.
        scoped = host.handle(dict(op='search', root=str(self.root), term=term, scope='archive'))
        self.assertTrue(all(row[0].startswith('archive/') for row in scoped['items']))
        self.assertEqual(len(scoped['items']), 200)

    def test_pasted_path_prefers_original_case_before_truncation(self):
        from contextlib import nullcontext
        from types import SimpleNamespace

        # Simulate case-sensitive siblings even on a Windows test machine.
        scope = 'vendor'
        (self.root / scope).mkdir()

        def entry(name, directory=False):
            return SimpleNamespace(name=name, path=name, is_symlink=lambda: False,
                                   is_dir=lambda **kw: directory, is_file=lambda **kw: not directory,
                                   stat=lambda **kw: SimpleNamespace(st_file_attributes=0))

        def scan(path):
            if path == other:
                return nullcontext(entry(f'sensor.c.{i:03}') for i in range(201))
            if path == wanted:
                return nullcontext([entry('Sensor.c'), entry('sensor.c')])
            return nullcontext([entry('Drivers', True), entry('drivers', True)])

        for wanted, other in [('Drivers', 'drivers'), ('drivers', 'Drivers')]:
            for folder, term in [('', rf'.\{wanted}\sensor.c'), (scope, wanted + '//./sensor.c'),
                                 (scope, 'vendor/' + wanted + '/sensor.c')]:
                with self.subTest(folder=folder, term=term), patch.object(os, 'scandir', side_effect=scan) as scans:
                    reply = host.handle(dict(op='search', root=str(self.root), term=term, scope=folder))
                    self.assertEqual(reply['reason'], 'limit')
                    self.assertEqual(len(reply['items']), 200)
                    prefix = (folder + '/' if folder else '') + wanted + '/'
                    self.assertEqual([r[0] for r in reply['items'][:2]],
                                     [prefix + 'sensor.c', prefix + 'Sensor.c'])
                    self.assertEqual([c.args[0] for c in scans.call_args_list[1:]], [wanted, other])

    def test_same_directory_prefers_pasted_filename_case_when_parent_case_differs(self):
        from contextlib import nullcontext
        from types import SimpleNamespace

        # Linux can have both assembly sources in the same directory.
        (self.root / 'board').mkdir()
        names = ['startup.S', 'startup.s'] + [f'startup.s.{i:03}' for i in range(201)]
        rows = [SimpleNamespace(name=name, is_symlink=lambda: False,
                                is_dir=lambda **kw: False, is_file=lambda **kw: True,
                                stat=lambda **kw: SimpleNamespace(st_file_attributes=0)) for name in names]
        for wanted in ['startup.s', 'startup.S']:
            for prefix in ['', './', 'BOARD/', '.\\BOARD\\']:
                term = prefix + wanted
                with self.subTest(term=term), patch.object(os, 'scandir', return_value=nullcontext(rows)):
                    reply = host.search(self.root, dict(term=term, scope='board'))
                    self.assertEqual(reply['reason'], 'limit')
                    self.assertEqual(len(reply['items']), 200)
                    self.assertEqual(reply['items'][0], ['board/' + wanted, 1, ''])
                    self.assertEqual({r[0] for r in reply['items'][:2]}, {'board/startup.S', 'board/startup.s'})

    def test_scoped_path_precedes_copies_before_truncation(self):
        scope = 'vendor/板 卡'
        path = 'drivers/相机 A/Sensor.c'
        target = self.root / scope / path
        target.parent.mkdir(parents=True)
        target.write_bytes('中文\r\nprobe();'.encode())
        copies = self.root / scope / 'archive' / Path(path).parent
        copies.mkdir(parents=True)
        for i in range(201):
            (copies / f'sensor.c.{i:03}').touch()
        outside = self.root / path
        outside.parent.mkdir(parents=True)
        outside.touch()
        for term in [r'DRIVERS\相机 A\sensor.c', './DRIVERS//./相机 A/sensor.c', 'VENDOR/板 卡/' + path]:
            with self.subTest(term=term), patch.object(os, 'scandir', wraps=os.scandir) as scans:
                result = host.handle(dict(op='search', root=str(self.root), term=term, scope=scope))
                self.assertEqual(result['items'][0], [scope + '/' + path, 1, ''])
                self.assertTrue(all(Path(c.args[0]).is_relative_to(self.root / scope)
                                    for c in scans.call_args_list))
                self.assertEqual(scans.call_count, 6)
                if not term.startswith('VENDOR/'):
                    self.assertEqual(result['reason'], 'limit')
                    self.assertEqual(len(result['items']), 200)
                    self.assertEqual(result['items'][1][0], scope + '/archive/drivers/相机 A/sensor.c.000')
                else:
                    self.assertFalse(result['partial'])

    def test_scoped_path_outranks_parent_copies_without_scanning_other_branches(self):
        scope = 'drivers/media'
        folder = self.root / scope
        target = folder / 'media' / 'Sensor.c'
        target.parent.mkdir(parents=True)
        target.touch()
        (folder / 'archive').mkdir()
        (target.parent / 'archive').mkdir()
        copies = [f'sensor.c.{i:03}' for i in range(201)]
        for name in copies:
            (folder / name).touch()
        params = dict(op='search', root=str(self.root), scope=scope, term=r'MEDIA\sensor.c')
        with patch.object(os, 'scandir', wraps=os.scandir) as scans, \
                patch.object(host, 'open', create=True) as opened:
            result = host.handle(params)
        self.assertEqual(result['reason'], 'limit')
        self.assertEqual([r[0] for r in result['items']],
                         [scope + '/media/Sensor.c'] + [scope + '/' + n for n in copies[:199]])
        self.assertEqual([Path(c.args[0]) for c in scans.call_args_list], [folder, target.parent])
        opened.assert_not_called()

        # A slow preferred directory still shares the original search budget.
        original = os.scandir
        for reason in ['timeout', 'cancelled']:
            now = 0
            visited = []

            def slow(path):
                nonlocal now
                visited.append(Path(path))
                if Path(path) == target.parent:
                    now = 11 if reason == 'timeout' else 0.030
                return original(path)

            with patch.object(os, 'scandir', slow), patch.object(host.time, 'monotonic', lambda: now):
                result = host.handle(params, cancelled=lambda: now > 0 and reason == 'cancelled')
            self.assertEqual(result['reason'], reason)
            self.assertEqual(len(result['items']), 200 if reason == 'timeout' else 0)
            self.assertEqual(visited, [folder, target.parent])

    def test_scoped_path_can_also_start_with_scope_name(self):
        for name in ['src/arch/src/sensor.c.old', 'src/src/sensor.c']:
            p = self.root / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.touch()
        params = dict(op='search', root=str(self.root), scope='src', term='src/sensor.c')
        self.assertEqual([r[0] for r in host.handle(params)['items']],
                         ['src/src/sensor.c', 'src/arch/src/sensor.c.old'])
        (self.root / 'src/sensor.c').touch()
        self.assertEqual([r[0] for r in host.handle(params)['items']],
                         ['src/sensor.c', 'src/src/sensor.c', 'src/arch/src/sensor.c.old'])

    def test_search_skips_git_pointer_files_before_opening_them(self):
        (self.root / 'sub').mkdir()
        hidden = ['.git', 'sub/.repo', 'sub/.GIT']
        keep = ['.gitignore', '.repo-local', 'target', 'out']
        for name in hidden + keep:
            (self.root / name).write_bytes(b'gitdir: synthetic')
        if os.name != 'nt':
            keep.append('sub/.GIT')
        with patch.object(host, 'open', wraps=open, create=True) as opened:
            result = self.query('gitdir:')
        self.assertCountEqual([r[0] for r in result['items']], keep)
        self.assertCountEqual([Path(c.args[0]) for c in opened.call_args_list],
                              [self.root / name for name in keep])
        for term in ['.git', '.repo']:
            self.assertCountEqual([r[0] for r in self.query(term, False)['items']],
                                  [name for name in keep if term in name.lower()])

    def test_pasted_relative_path_normalizes_only_filename_queries(self):
        scope = 'vendor/板 卡'
        target = 'drivers/相机 A/Sensor.c'
        pasted = r'.\drivers//.\相机 A\\./sensor.c'
        for path in [target, scope + '/' + target, scope + '/archive/' + target,
                     scope + '/drivers/相机 A/.config', scope + '/out/' + target]:
            p = self.root / path
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(target.encode())
        (self.root / 'literal.txt').write_bytes(pasted.encode())
        params = dict(op='search', root=str(self.root), scope=scope)
        for term in [pasted, '././DRIVERS///././相机 A//Sensor.c', target]:
            with self.subTest(term=term), patch.object(os, 'scandir', wraps=os.scandir) as scans:
                result = host.handle(dict(params, term=term))
            self.assertEqual([r[0] for r in result['items']],
                             [scope + '/' + target, scope + '/archive/' + target])
            self.assertTrue(all(Path(c.args[0]).is_relative_to(self.root / scope)
                                for c in scans.call_args_list))
        self.assertEqual(self.query(pasted)['items'], [['literal.txt', 1, pasted]])
        for raw, expected in [('./drivers//./', 'drivers/'),
                              ('./drivers//相机 A/.', 'drivers/相机 A/.')]:
            self.assertEqual(self.query(raw, False), self.query(expected, False))

    def test_pasted_single_name_uses_basename_filter_and_exact_order(self):
        for name in ['sensor.c/other.txt', 'old_sensor.c', 'src/Sensor.c', '.config']:
            p = self.root / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.touch()
        for term in ['./sensor.c', r'.\SENSOR.C', './/./sensor.c']:
            self.assertEqual([r[0] for r in self.query(term, False)['items']],
                             ['src/Sensor.c', 'old_sensor.c'])
        self.assertEqual(self.query('./.config', False)['items'], [['.config', 1, '']])

    def test_pasted_path_does_not_resolve_parents_or_broaden_empty_queries(self):
        (self.root / 'src').mkdir()
        (self.root / 'sensor.c').touch()
        for term in ['src/../sensor.c', '../sensor.c', '/sensor.c', r'C:\sensor.c',
                     r'\\server\share\sensor.c']:
            with self.subTest(term=term), patch.object(os, 'scandir', wraps=os.scandir) as scans:
                self.assertEqual(self.query(term, False)['items'], [])
                self.assertEqual([Path(c.args[0]) for c in scans.call_args_list],
                                 [self.root, self.root / 'src'])
        with patch.object(os, 'scandir') as scans:
            for term in ['./', '.\\', './/./']:
                with self.assertRaisesRegex(ValueError, '请输入搜索内容'):
                    self.query(term, False)
            scans.assert_not_called()

    def test_relative_paths_and_content_separators(self):
        for folder in ['drivers/media', 'vendor/media', 'drivers/out', 'drivers/media/camera']:
            path = self.root / folder
            path.mkdir(parents=True)
            (path / 'sensor.c').write_bytes(b'const char *path="media/sensor";')

        def paths(term, content=False):
            result = self.query(term, content)
            self.assertFalse(result['partial'])
            return [row[0] for row in result['items']]

        self.assertEqual(paths('MEDIA/sensor'), ['drivers/media/sensor.c', 'vendor/media/sensor.c'])
        self.assertEqual(paths(r'drivers\media\sensor.c'), ['drivers/media/sensor.c'])
        self.assertEqual(paths('drivers/'), ['drivers/media/sensor.c', 'drivers/media/camera/sensor.c'])
        self.assertEqual(paths('camera'), [])
        self.assertEqual(paths('sensor'), ['drivers/media/sensor.c', 'drivers/media/camera/sensor.c',
                                           'vendor/media/sensor.c'])
        self.assertEqual(paths(r'media\sensor', content=True), [])
        self.assertEqual(len(paths('media/sensor', content=True)), 3)

    def test_scoped_search_only_visits_requested_subtree(self):
        scope = 'kernel/驱动 程序'
        for folder in [scope, 'vendor', scope + '/out']:
            path = self.root / folder
            path.mkdir(parents=True)
            (path / 'sensor.c').write_bytes(b'probe();')
        params = dict(op='search', root=str(self.root), scope=scope)
        with patch.object(os, 'scandir', wraps=os.scandir) as calls:
            rows = host.handle(dict(params, term='probe', content=True))['items']
            self.assertEqual([Path(c.args[0]) for c in calls.call_args_list], [self.root / scope])
        self.assertEqual(rows, [[scope+'/sensor.c', 1, 'probe();']])
        self.assertEqual(host.handle(dict(params, term=r'驱动 程序\sen'))['items'][0][0], rows[0][0])
        for forbidden in ['kernel/../vendor', str(self.root), 'kernel//vendor', 'kernel/.',
                          scope+'/out', 'invalid', 'vendor/sensor.c', '../', 'C:/', None]:
            with self.subTest(scope=forbidden), self.assertRaises(ValueError):
                host.handle(dict(params, scope=forbidden, term='sensor'))

    def test_scope_stops_before_next_lookup_or_resolution(self):
        scope = 'src/驱动'
        (self.root / scope).mkdir(parents=True)
        original = Path.lstat
        for reason in ('cancelled', 'timeout'):
            for stop_after in (0, 1, 2):
                if stop_after == 0 and reason == 'timeout':
                    continue
                calls = []

                def lookup(path):
                    calls.append(path.name)
                    return original(path)

                def clock():
                    if len(calls) < stop_after:
                        return 0
                    return 0.030 if reason == 'cancelled' else 11

                with self.subTest(reason=reason, stop_after=stop_after), \
                        patch.object(Path, 'lstat', lookup), patch.object(host, 'child') as resolve, \
                        patch.object(host.os, 'scandir') as scan, patch.object(host.time, 'monotonic', clock):
                    result = host.search(self.root, dict(term='needle', scope=scope),
                                         cancelled=lambda: reason == 'cancelled' and len(calls) >= stop_after)
                    self.assertEqual(result, dict(items=[], partial=True, reason=reason, skipped=0))
                    self.assertEqual(calls, scope.split('/')[:stop_after])
                    resolve.assert_not_called()
                    scan.assert_not_called()

    def test_scope_distinguishes_slow_denial_from_interruption(self):
        def denied(path):
            nonlocal now
            now = delay
            raise PermissionError('unavailable')

        for delay, reason in [(0, ''), (0.030, 'cancelled'), (11, 'timeout')]:
            now = 0
            with self.subTest(reason=reason), patch.object(Path, 'lstat', denied), \
                    patch.object(host.time, 'monotonic', lambda: now):
                params = dict(term='needle', scope='src/sub')
                if not reason:
                    with self.assertRaisesRegex(ValueError, '搜索目录不存在或不可访问'):
                        host.search(self.root, params)
                else:
                    result = host.search(self.root, params, cancelled=lambda: reason == 'cancelled' and now > 0)
                    self.assertEqual(result, dict(items=[], partial=True, reason=reason, skipped=0))

    def test_preview_for_long_line(self):
        p = self.root / 'test.c'
        p.write_text('first\n'+'x'*600+'needle'+'y'*600, encoding='utf8')
        items = self.query('NEEDLE')['items']
        self.assertEqual(items[0][:2], ['test.c', 2])
        self.assertIn('needle', items[0][2])
        self.assertLessEqual(len(items[0][2]), 160)

    def test_utf8_search_handles_short_read_inside_a_multibyte_hit(self):
        import io
        term = '相机 传感器'
        path = self.root / '驱动 配置.dts'
        data = b'//\r\n' + b'a' * (65535 - 4) + (term + term + '\r\n\r' + term).encode()
        path.write_bytes(data)

        class ShortRead(io.BytesIO):
            def read(self, size):
                return super().read(min(size, 65536))

        with patch.object(host, 'open', return_value=ShortRead(data), create=True):
            self.assertEqual(self.query(term)['items'], [
                [path.name, 2, 'a' * 56 + term + term], [path.name, 4, term]])

    def test_search_unbuffered_short_read_and_append(self):
        import io
        path = self.root / 's.c'
        data = b'abc Needle'
        path.write_bytes(data)

        class Reader(io.BytesIO):
            def read(self, size):
                reads.append(size)
                return super().read(min(size, chunk))

        for content, chunk, found in [(data, 100, True), (data, 3, True),
                                      (data[:3], 100, False), (b'x'*12+data, 3, True),
                                      (b'x'*12+data, len(data), True),
                                      (b'x'*12+data+b'\xff', 3, False),
                                      (data+b'x'*22, 3, True), (data+b'x'*23, 3, False)]:
            reads = []
            stream = Reader(content)
            with self.subTest(content=content, chunk=chunk), patch.object(host, 'LIMIT', 32), \
                    patch.object(host, 'open', return_value=stream, create=True) as opened:
                results = self.query('needle')
                self.assertFalse(results['partial'])
                self.assertEqual(bool(results['items']), found)
                self.assertTrue(stream.closed)
                opened.assert_called_once_with(str(path), 'rb', buffering=0)
                if content == data and chunk == 100:
                    self.assertEqual(reads, [len(data), 1])

    def test_search_cancels_during_append(self):
        import io
        (self.root / 's.c').write_bytes(b'needle')
        stream = io.BytesIO(b'needle' + b'x' * 200000)
        with patch.object(host, 'open', return_value=stream, create=True), \
                patch.object(host.time, 'monotonic', side_effect=lambda: stream.tell() / 1000):
            result = host.search(self.root, dict(term='needle', content=True),
                                 cancelled=lambda: stream.tell() > 100)
        self.assertEqual(result, dict(items=[], partial=True, reason='cancelled', skipped=0))
        self.assertTrue(stream.closed)

    def test_search_stops_before_next_io_after_blocking_call(self):
        path = self.root / 'last.c'
        path.write_bytes(b'needle')
        for stage in ('open', 'read'):
            for reason in ('cancelled', 'timeout'):
                now = 0
                calls = []

                class SlowStream:
                    def __enter__(self):
                        nonlocal now
                        if stage == 'open':
                            now = 11
                        return self

                    def read(self, size):
                        nonlocal now
                        calls.append(size)
                        now = 11
                        return b'needle' if len(calls) == 1 else b''

                    def __exit__(self, *args):
                        calls.append('closed')

                with self.subTest(stage=stage, reason=reason), \
                        patch.object(host, 'open', return_value=SlowStream(), create=True), \
                        patch.object(host.time, 'monotonic', side_effect=lambda: now):
                    result = host.search(self.root, dict(term='needle', content=True),
                                         cancelled=lambda: reason == 'cancelled' and now > 0)
                    self.assertEqual(result['reason'], reason)
                    self.assertEqual(result['items'], [])
                    self.assertEqual(calls, ['closed'] if stage == 'open' else [6, 'closed'])

    def test_sparse_content_skips_unmatched_lines(self):
        # Count Python-level matching work, independent of disk and CPU speed.
        def count_lower(frame, event, func):
            nonlocal calls
            if event == 'c_call' and func.__name__ == 'lower':
                calls += 1

        for prefix in ('', 'İ'):
            with self.subTest(prefix=prefix):
                (self.root / 's.c').write_bytes(prefix.encode() + b'x\n' * 50000 +
                                                b'Needle x needle\n' + b'y\n' * 50000)
                calls = 0
                previous = sys.getprofile()
                try:
                    sys.setprofile(count_lower)
                    items = self.query('NEEDLE')['items']
                finally:
                    sys.setprofile(previous)
                self.assertEqual(items, [['s.c', 50001, 'Needle x needle']])
                self.assertLess(calls, 1000)

    def test_search_stops_after_slow_size_check(self):
        from contextlib import nullcontext
        from unittest.mock import Mock
        now = 0

        class Metadata:
            st_file_attributes = 0
            st_mode = 0o100644

            @property
            def st_size(self):
                nonlocal now
                now = 11
                return 0

        entry = Mock()
        entry.name = 'test.c'
        entry.is_symlink.return_value = entry.is_dir.return_value = False
        entry.is_file.return_value = True
        entry.stat.return_value = Metadata()
        with patch.object(host.os, 'scandir', return_value=nullcontext([entry])), \
                patch.object(host.time, 'monotonic', side_effect=lambda: now), \
                patch.object(host, 'open', create=True) as opened:
            self.assertEqual(self.query('needle')['reason'], 'timeout')
            opened.assert_not_called()

    def test_sparse_content_keeps_original_line_numbers_and_previews(self):
        path = self.root / 's.c'
        prefix = '中文\r\nX\rY\n' * 5000
        for first in ['中文', 'İ']:
            line = first + '\fNeedle NEEdle'
            path.write_bytes((first + '\n' + prefix + line + '\r\n\r\n末尾needle').encode())
            self.assertEqual(self.query('Needle')['items'], [
                ['s.c', 15002, line], ['s.c', 15004, '末尾needle']])
        path.write_bytes(b'needle\r\nneedle\rneedle\nneedle\n')
        self.assertEqual([hit[1] for hit in self.query('needle')['items']], [1, 2, 3, 4])
        self.assertEqual(self.query('needle\nneedle')['items'], [])

    def test_large_content_matches_across_blocks_and_skips_duplicate_hits(self):
        boundary = 128 * 1024
        path = self.root / 's.c'
        for prefix in ('😀', 'İ', 'x'):
            for delta in (-6, -3, 0, 1):
                with self.subTest(prefix=prefix, delta=delta):
                    line = prefix + 'x' * (boundary + delta - 3) + 'Needle' + 'y' * (boundary + 1) + 'NEEDLE'
                    path.write_bytes(('a\r\n' + line + '\rNEEDLE\n' + 'İ\n' * boundary + 'Needle').encode())
                    self.assertEqual(self.query('needle')['items'], [
                        ['s.c', 2, 'x' * 56 + 'Needle' + 'y' * 98],
                        ['s.c', 3, 'NEEDLE'], ['s.c', 4 + boundary, 'Needle']])
        path.write_bytes(('x' * (boundary - 2) + 'ΟΣΑ\n' + 'x' * (boundary - 1) + 'Σ').encode())
        self.assertEqual([hit[1] for hit in self.query('σ')['items']], [1])
        self.assertEqual([hit[1] for hit in self.query('ς')['items']], [2])

    def test_large_content_checks_cancellation_between_blocks(self):
        (self.root / 's.c').write_bytes(('😀' + 'x' * (1024 * 1024) + 'Needle').encode())
        scan = host.content_lines
        now = 0

        def interrupted(text, term):
            nonlocal now
            for line in scan(text, term):
                self.assertLess(line[2], 0, 'reached the last block before checking cancellation')
                now = 0.04
                yield line
                self.fail('scanned another block after cancellation')

        with patch.object(host, 'content_lines', interrupted), patch.object(host.time, 'monotonic', lambda: now):
            reply = host.search(self.root, dict(term='needle', content=True), cancelled=lambda: now > 0)
        self.assertEqual(reply, dict(items=[], partial=True, reason='cancelled', skipped=0))

    def test_trailing_lf_query_keeps_mixed_endings_and_expanded_offsets(self):
        path = self.root / 's.c'
        boundary = 128 * 1024
        path.write_bytes(b'needle\r\nneedle\r')
        self.assertEqual(self.query('needle\n')['items'], [])
        line = 'İ' + 'x' * (boundary - 5) + 'Needle'
        path.write_bytes(('needle\r\nneedle\r' + line + '\nnext\r\nneedle').encode())
        self.assertEqual(self.query('needle\n')['items'], [
            ['s.c', 1, 'needle\n'], ['s.c', 2, 'needle\n'], ['s.c', 3, 'x' * 56 + 'Needle\n']])
        self.assertEqual([row[1] for row in self.query('\n')['items']], [1, 2, 3, 4])
        lines = host.content_lines('😀' + 'x' * (boundary - 4) + 'Needle\n\nİx\n', 'needle\n')
        self.assertEqual([(number, at) for number, _, at in lines if at >= 0], [(1, boundary - 3)])
        lines = host.content_lines('😀' + 'x' * (2 * boundary) + 'Needle\n', 'needle\n')
        self.assertLess(next(lines)[2], 0)

    def test_large_content_stops_after_decode_and_before_normalizing(self):
        data = b'needle\r\n' * 32768
        (self.root / 's.c').write_bytes(data)

        class Payload(bytes):
            def decode(self, encoding):
                nonlocal now
                now = 11
                return super().decode(encoding)

        for reason in ('cancelled', 'timeout'):
            now = 0
            with self.subTest(reason=reason), patch.object(host.time, 'monotonic', lambda: now), \
                    patch.object(host, 'open', create=True) as stream, \
                    patch.object(host, 'content_lines', side_effect=AssertionError('searched after deadline')):
                stream.return_value.__enter__.return_value.read.side_effect = [Payload(data), b'']
                reply = host.search(self.root, dict(term='needle', content=True),
                                    cancelled=lambda: reason == 'cancelled' and now > 0)
                self.assertEqual(reply, dict(items=[], partial=True, reason=reason, skipped=0))
        lines = host.content_lines(data.decode(), 'needle')
        self.assertLess(next(lines)[2], 0)
        self.assertEqual(next(lines), (1, 'needle', 0))

    def test_preview_keeps_hit_after_expanding_lowercase(self):
        for prefix in ['İ' * 180, 'aİ中' * 180, 'i\u0307İ' * 180, 'abc' * 90,
                       'İ' * 4096, 'a' * 4095 + 'İ' * 180]:
            with self.subTest(prefix=prefix[:3]):
                line = prefix + 'Needle' + 'z' * 200 + 'İ'
                (self.root / 's.c').write_bytes(('x\r\n' + line).encode())
                items = self.query('needle')['items']
                start = len(prefix) - 56
                self.assertEqual(items, [['s.c', 2, line[start:start + 160]]])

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

    def test_partial_directory_keeps_known_files_and_subdirectories(self):
        from contextlib import contextmanager
        folder = self.root / 'src'
        folder.mkdir()
        for path in [folder/'needle.c', self.root/'needle.c', self.root/'A-needle.c']:
            path.write_bytes(b'needle')
        scan = host.os.scandir

        @contextmanager
        def interrupted(path):
            with scan(path) as entries:
                def partial():
                    yield from entries
                    raise PermissionError('next page unavailable')
                yield partial() if Path(path) == self.root else entries

        for content in (True, False):
            expected = self.query('needle', content)
            expected.update(partial=True, reason='io', skipped=1)
            with self.subTest(content=content), patch.object(host.os, 'scandir', interrupted):
                self.assertEqual(self.query('needle', content), expected)

    class SearchEntry:
        st_file_attributes = 0
        st_mode = 0o100644
        st_size = 6

        def __init__(self, name):
            self.name = name

        def stat(self, **kw):
            return self

        def is_symlink(self):
            return False

        def is_dir(self, **kw):
            return False

        def is_file(self, **kw):
            return True

    def test_windows_content_releases_entries_without_dropping_late_hits(self):
        from contextlib import nullcontext
        from types import SimpleNamespace
        from weakref import WeakSet
        import io

        live = WeakSet()
        peak = 0
        names = [f'驱动{i:04}.c' for i in range(4096)]
        opened = []

        def rows():
            nonlocal peak
            for name in reversed(names):
                entry = self.SearchEntry(name)
                entry.path = str(self.root / name)
                live.add(entry)
                peak = max(peak, len(live))
                yield entry

        def stream(path, mode, buffering):
            opened.append(path)
            return io.BytesIO(b'needle' if path == str(self.root / names[-1]) else b'absent')

        windows = SimpleNamespace(name='nt', path=os.path, scandir=None)
        with patch.object(host, 'os', windows), patch.object(host, 'open', stream, create=True), \
                patch.object(windows, 'scandir', return_value=nullcontext(rows())) as scans:
            reply = host.search(self.root, dict(term='needle', content=True))
            scans.assert_called_once()
        self.assertEqual(reply, dict(items=[[names[-1], 1, 'needle']], partial=False, reason='', skipped=0))
        self.assertEqual(opened, [str(self.root / name) for name in names])
        self.assertLessEqual(peak, 2)

    def test_posix_content_reuses_stat_without_eager_size_checks(self):
        from contextlib import nullcontext
        from types import SimpleNamespace
        import io

        class Entry(self.SearchEntry):
            cached = False

            def is_file(self, **kw):
                if not dtype:
                    self.stat(**kw)
                return True

            def stat(self, *, follow_symlinks):
                if not self.cached:
                    lookups.append((self.name, follow_symlinks))
                    self.cached = True
                return self

        names = [f'{n:03}.c' for n in range(300)]
        for dtype in (True, False):
            lookups = []
            rows = [Entry(name) for name in reversed(names)]
            for entry in rows:
                entry.path = str(self.root / entry.name)
            posix = SimpleNamespace(name='posix', path=os.path, scandir=lambda path: nullcontext(rows))
            with self.subTest(dtype=dtype), patch.object(host, 'os', posix), \
                    patch.object(host, 'open', lambda *a, **kw: io.BytesIO(b'needle'), create=True):
                reply = host.search(self.root, dict(term='needle', content=True))
                self.assertEqual(reply['reason'], 'limit')
                self.assertEqual([row[0] for row in reply['items']], names[:200])
                expected = names[:201] if dtype else reversed(names)
                self.assertEqual(lookups, [(name, False) for name in expected])

    def test_filename_timeout_keeps_only_verified_entries_in_rank_order(self):
        from contextlib import nullcontext

        names = [f'a{i:03}_sensor.c' for i in range(200)]
        expected = [[name, 1, ''] for name in ['Sensor.c'] + names[:199]]
        for stage in ['next', 'end', 'error', 'cancelled', 'content']:
            now = 0

            def rows():
                nonlocal now
                for name in reversed(names):
                    yield self.SearchEntry(name)
                yield self.SearchEntry('Sensor.c')
                now = 0.04 if stage == 'cancelled' else 11
                if stage == 'end':
                    return
                if stage == 'error':
                    raise OSError('read failed')
                yield self.SearchEntry('000_sensor.c')
                self.fail('read another entry after the budget was exhausted')

            with self.subTest(stage=stage), patch.object(host.os, 'scandir', return_value=nullcontext(rows())), \
                    patch.object(host.time, 'monotonic', lambda: now), \
                    patch.object(host, 'open', create=True) as opened:
                reply = host.search(self.root, dict(term='SENSOR.C', content=stage == 'content'),
                                    cancelled=lambda: stage == 'cancelled' and now > 0)
                opened.assert_not_called()
                self.assertEqual(reply['reason'], 'cancelled' if stage == 'cancelled' else 'timeout')
                self.assertTrue(reply['partial'])
                self.assertEqual(reply['skipped'], int(stage == 'error'))
                self.assertEqual(reply['items'], [] if stage in ('cancelled', 'content') else expected)

    def test_dense_name_search_releases_overflow_and_keeps_late_exact_hits(self):
        from contextlib import nullcontext
        from weakref import WeakSet

        scope = '板卡'
        (self.root / scope).mkdir()
        for term in ['sensor.c', './板卡/sensor.c']:
            live = WeakSet()
            peak = 0

            def rows():
                nonlocal peak
                for i in reversed(range(8192)):
                    entry = self.SearchEntry(f'sensor.c.{i:04}驱动')
                    live.add(entry)
                    peak = max(peak, len(live))
                    yield entry
                yield self.SearchEntry('sensor.C')
                yield self.SearchEntry('sensor.c')

            with self.subTest(term=term), patch.object(os, 'scandir', return_value=nullcontext(rows())):
                reply = host.search(self.root, dict(term=term, scope=scope))
                expected = ['sensor.c', 'sensor.C'] + [f'sensor.c.{i:04}驱动' for i in range(198)]
                self.assertEqual(reply['items'], [[scope + '/' + name, 1, ''] for name in expected])
                self.assertEqual(reply['reason'], 'limit')
                self.assertLessEqual(peak, 2048)

    def test_path_timeout_keeps_verified_hit_and_stops_before_next_directory(self):
        from contextlib import contextmanager
        scope = self.root / 'drivers' / 'media'
        scope.mkdir(parents=True)
        (scope / 'sensor.c.bak').touch()
        folder = scope / 'media'
        folder.mkdir()
        (folder / 'Sensor.c').touch()
        other = scope / 'other'
        other.mkdir()
        scan = os.scandir
        now = 0

        @contextmanager
        def delayed(path):
            nonlocal now
            self.assertNotEqual(Path(path), other)
            with scan(path) as entries:
                yield entries
            if Path(path) == folder:
                now = 11

        with patch.object(host.os, 'scandir', delayed), patch.object(host.time, 'monotonic', lambda: now):
            reply = host.search(self.root, dict(term='media/sensor.c', scope='drivers/media'))
        self.assertEqual(reply, dict(items=[['drivers/media/media/Sensor.c', 1, ''],
                                            ['drivers/media/sensor.c.bak', 1, '']],
                                     partial=True, reason='timeout', skipped=0))

    def test_search_stops_between_directory_open_and_first_entry(self):
        from contextlib import contextmanager
        now = 0
        calls = []

        @contextmanager
        def delayed(folder):
            nonlocal now
            now = 11
            def entries():
                calls.append('iterated')
                yield from ()
            try:
                yield entries()
            finally:
                calls.append('closed')

        with patch.object(host.os, 'scandir', delayed), \
                patch.object(host.time, 'monotonic', side_effect=lambda: now):
            self.assertEqual(self.query('needle')['reason'], 'timeout')
        self.assertEqual(calls, ['closed'])

    def test_timeout_even_with_no_files(self):
        (self.root / 'empty').mkdir()
        with patch.object(host.time, 'monotonic', side_effect=[0, 11, 12]):
            result = self.query('find')
        self.assertTrue(result['partial'])
        self.assertEqual(result['reason'], 'timeout')

    def test_search_stops_after_slow_final_read(self):
        (self.root / 'a.c').write_bytes(b'needle')
        last = self.root / 'b.c'
        params = dict(term='needle', content=True)

        def slow_open(path, mode, **kwargs):
            nonlocal now
            if Path(path) == last:
                now = 11.0
                if data is None:
                    raise PermissionError('unreadable')
            return open(path, mode, **kwargs)

        with patch.object(host.time, 'monotonic', side_effect=lambda: now), \
                patch.object(host, 'open', slow_open, create=True):
            for data in [b'no match', b'needle', b'needle\n' * 200, b'\xff', b'\0', None]:
                last.write_bytes(data or b'')
                skipped = int(data is None)
                with self.subTest(data=data and data[:12], reason='timeout'):
                    now = 0.0
                    self.assertEqual(host.search(self.root, params),
                                     dict(items=[['a.c', 1, 'needle']], partial=True,
                                          reason='timeout', skipped=skipped))
                with self.subTest(data=data and data[:12], reason='cancelled'):
                    now = 0.0
                    self.assertEqual(host.search(self.root, params, lambda: now > 0),
                                     dict(items=[], partial=True, reason='cancelled', skipped=skipped))

    def test_ignore_case_matches_explicit_scope_and_visible_tree(self):
        for name in ['.GIT', '.REPO', 'OUT', 'Target', 'NODE_MODULES', '__PYCACHE__', 'out.1']:
            folder = self.root / name
            folder.mkdir()
            (folder / 'needle.c').write_text('needle')
        params = dict(op='search', root=str(self.root), term='needle')
        visible = {name for name, _ in host.handle(dict(op='ls', root=str(self.root)))['items']}
        self.assertEqual('.GIT' in visible, os.name != 'nt')
        self.assertEqual('.REPO' in visible, os.name != 'nt')
        self.assertIn('OUT', visible)
        for content in [False, True]:
            rows = host.handle(dict(params, content=content))['items']
            self.assertIn('out.1/needle.c', [row[0] for row in rows])
            self.assertEqual(len(rows), 1 if os.name == 'nt' else 7)
        if os.name == 'nt':
            with self.assertRaisesRegex(ValueError, '忽略目录'):
                host.handle(dict(params, scope='OUT'))
        else:
            self.assertEqual(host.handle(dict(params, scope='OUT'))['items'][0][0], 'OUT/needle.c')

    def test_search_mode_only_accepts_search_and_exits_with_open_writer(self):
        (self.root / '测试.c').write_bytes(b'needle')
        query = dict(op='search', root=str(self.root), term='needle', content=True)
        for q in [query, dict(query, op='ls')]:
            with subprocess.Popen([sys.executable, '-I', '-u', host.__file__, 'search'],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE) as proc:
                proc.stdin.write(json.dumps(q).encode() + b'\n')
                proc.stdin.flush()
                try:
                    self.assertEqual(proc.wait(timeout=5), 0)
                    reply = json.loads(proc.stdout.read())
                    self.assertEqual(proc.stderr.read(), b'')
                finally:
                    proc.stdin.close()
                    if proc.poll() is None:
                        proc.kill()
                if q == query:
                    self.assertEqual(reply['data'], host.handle(q))
                else:
                    self.assertIn('error', reply)

    def test_search_mode_eof_and_legacy_one_shot(self):
        (self.root / 'needle.c').touch()
        raw = json.dumps(dict(op='search', root=str(self.root), term='needle')).encode()
        def run(*mode):
            p = subprocess.run([sys.executable, '-I', '-u', host.__file__, *mode],
                               input=raw, capture_output=True, check=True, timeout=5)
            return json.loads(p.stdout)['data']
        self.assertEqual(run()['items'], [['needle.c', 1, '']])
        self.assertEqual(run('search'), dict(items=[], partial=True, reason='cancelled', skipped=0))

    def test_cancelled_search_does_not_touch_project(self):
        q = dict(op='search', root=str(self.root), term='needle')
        with patch.object(Path, 'is_dir') as exists, patch.object(Path, 'resolve') as resolve:
            self.assertEqual(host.handle(q, cancelled=lambda: True),
                             dict(items=[], partial=True, reason='cancelled', skipped=0))
            exists.assert_not_called()
            resolve.assert_not_called()

    def test_search_budget_includes_root_checks(self):
        q = dict(op='search', root=str(self.root), term='needle')
        for method in ['is_dir', 'resolve']:
            now = 0

            def stall(*args):
                nonlocal now
                now = 11
                return self.root if method == 'resolve' else True

            with self.subTest(method=method), patch.object(Path, method, stall), \
                    patch.object(host.time, 'monotonic', lambda: now), patch.object(os, 'scandir') as scan:
                self.assertEqual(host.handle(q), dict(items=[], partial=True, reason='timeout', skipped=0))
                scan.assert_not_called()

    def test_slow_failed_root_lookup_observes_stop_and_never_starts_scanning(self):
        q = dict(op='search', root=str(self.root), term='needle')
        for method in ['is_dir', 'resolve']:
            for reason in ['cancelled', 'timeout', 'error']:
                now = 0

                def denied(*args):
                    nonlocal now
                    now = 11 if reason == 'timeout' else 0.030
                    raise PermissionError('denied')

                with self.subTest(method=method, reason=reason), patch.object(Path, method, denied), \
                        patch.object(host.time, 'monotonic', lambda: now), patch.object(os, 'scandir') as scan:
                    if reason == 'error':
                        with self.assertRaisesRegex(ValueError, '工程目录不存在或不可访问'):
                            host.handle(q)
                    else:
                        result = host.handle(q, cancelled=lambda: reason == 'cancelled' and now > 0)
                        self.assertEqual(result, dict(items=[], partial=True, reason=reason, skipped=0))
                    scan.assert_not_called()

    def test_search_resolves_empty_path_only_once_and_checks_nonempty_path(self):
        q = dict(op='search', root=str(self.root), path='', term='needle')
        with patch.object(Path, 'resolve', autospec=True, side_effect=Path.resolve) as resolve:
            self.assertEqual(host.handle(q)['items'], [])
            self.assertEqual(resolve.call_count, 1)
        with self.assertRaisesRegex(ValueError, '超出当前工程'):
            host.handle(dict(q, path='../outside'))

    def test_search_stream_reuses_buffered_input_and_recovers_after_errors(self):
        from concurrent.futures import ThreadPoolExecutor
        (self.root / '测试.c').write_bytes(b'needle')
        q = dict(op='search', root=str(self.root), term='needle', content=True)
        # The SSH bootstrap and first request share a buffered pipe.
        source = Path(host.__file__).read_bytes()
        bootstrap = f'import sys;exec(sys.stdin.buffer.read({len(source)}))'
        cmd = [sys.executable, '-I', '-c', bootstrap, 'search-stream']
        with ThreadPoolExecutor(1) as reader, subprocess.Popen(
                cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            def request(query, prefix=b''):
                raw = query if isinstance(query, bytes) else json.dumps(query, ensure_ascii=False).encode()
                proc.stdin.write(prefix + raw + b'\n')
                proc.stdin.flush()
                line = reader.submit(proc.stdout.readline).result(timeout=5)
                self.assertTrue(line.startswith(b'WB:') and line.endswith(b'\n'), line)
                return json.loads(line[3:])
            try:
                self.assertEqual(request(q, source), {'data': host.handle(q)})
                for op in ['ls', 'read', 'save', 'start']:
                    self.assertEqual(request(dict(q, op=op)), {'error': '只读搜索通道'})
                self.assertIn('error', request(b'{'))
                self.assertIn('error', request(dict(q, term='')))
                (self.root / '新.c').touch()
                second = dict(q, term='新', content=False)
                self.assertEqual(request(second), {'data': host.handle(second)})
                proc.stdin.close()
                self.assertEqual(proc.wait(timeout=5), 0)
                self.assertEqual(proc.stdout.read(), b'')
                self.assertEqual(proc.stderr.read(), b'')
            finally:
                if proc.poll() is None:
                    proc.kill()

    def test_search_stream_eof_cancels_unfinished_request_and_exits(self):
        (self.root / 'needle.c').touch()
        raw = json.dumps(dict(op='search', root=str(self.root), term='needle')).encode()
        cmd = [sys.executable, '-I', '-u', host.__file__, 'search-stream']
        # Without a newline, the request can only be read once EOF is visible.
        proc = subprocess.run(cmd, input=raw, capture_output=True, timeout=5, check=True)
        self.assertEqual(proc.stderr, b'')
        self.assertTrue(proc.stdout.startswith(b'WB:'))
        self.assertEqual(json.loads(proc.stdout[3:]), {
            'data': dict(items=[], partial=True, reason='cancelled', skipped=0)})

    def test_search_cancel_during_file_scan_discards_partial_results(self):
        (self.root / 'a.c').write_bytes(b'needle')
        (self.root / 'b.c').write_bytes(b'x\n' * 800 + b'needle')
        ticks = iter([0, 0, 0, 0, 0, 0, 0, .030])
        with patch.object(host.time, 'monotonic', side_effect=lambda: next(ticks, .030)), \
                patch.object(host, 'input_closed', side_effect=[False, True]) as closed:
            data = host.search(self.root, dict(term='needle', content=True), closed)
        self.assertEqual(closed.call_count, 2)
        self.assertEqual(data, dict(items=[], partial=True, reason='cancelled', skipped=0))

    def test_cjk_fast_path_content_search_and_unicode_case_edge_cases(self):
        (self.root / 'cn.c').write_bytes('// 相机驱动初始化\nint CameraProbe(void);\n'.encode('utf8'))
        (self.root / 'turkish.txt').write_bytes('İ Kelvin\n'.encode('utf8'))
        (self.root / 'miss.c').write_bytes('// 串口日志\nint uart_init(void);\n'.encode('utf8'))
        self.assertEqual([r[0] for r in self.query('cameraprobe', True)['items']], ['cn.c'])
        self.assertEqual([r[0] for r in self.query('相机驱动', True)['items']], ['cn.c'])
        self.assertIn('turkish.txt', [r[0] for r in self.query('i', True)['items']])
        self.assertEqual([r[0] for r in self.query('kelvin', True)['items']], ['turkish.txt'])
