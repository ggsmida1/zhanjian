"""Only disposable local directories. No Repo installation or SSH connection needed."""
import ast
import json
import os
from pathlib import Path
import subprocess as sp
import tempfile
import unittest
from unittest.mock import patch

from src import host


class GitDiscovery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='BSP 子仓 ')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        # Never execute a repo launcher from the developer's environment.
        find = patch.object(host.shutil, 'which', return_value=None)
        self.repo = find.start()
        self.addCleanup(find.stop)

    def marker(self, name):
        folder = self.root / name
        (folder / '.git').mkdir(parents=True)
        return folder

    def manifest(self, name, contents=None):
        meta = self.root / name / '.repo'
        meta.mkdir(parents=True)
        if contents is not None:
            (meta / 'project.list').write_text(contents, encoding='utf8')
        return meta

    def discover(self, root=None, **options):
        response = host.respond(json.dumps(dict(op='repos', root=str(root or self.root), **options)))
        obj = json.loads(response)
        self.assertIn('data', obj)
        data = obj['data']
        self.assertEqual(set(data['dirs']), set(data['sources']))
        self.assertEqual(len(data['dirs']), len(set(data['dirs'])))
        self.assertTrue(data['scope'])
        return data

    def test_nested_android_roots_use_their_own_lists_and_find_extra_worktrees(self):
        self.repo.return_value = 'repo'
        for base in ('.', 'android', 'sdk/android'):
            self.manifest(base, 'hardware/camera/a/b/c/d 驱动\nhardware/camera/a/b/c/d 驱动\n')
            self.marker(Path(base) / 'hardware/camera/a/b/c/d 驱动')
        self.marker('vendor/board/extra')
        self.marker('out/generated')
        with patch.object(host.sp, 'run', side_effect=AssertionError('unexpected repo launcher')):
            data = self.discover()
        self.assertFalse(data['partial'], data)
        self.assertCountEqual(data['dirs'], ['hardware/camera/a/b/c/d 驱动',
                              'android/hardware/camera/a/b/c/d 驱动',
                              'sdk/android/hardware/camera/a/b/c/d 驱动', 'vendor/board/extra'])
        self.assertIn('project.list', data['scope'])
        self.assertNotEqual(data['sources']['vendor/board/extra'],
                            data['sources']['hardware/camera/a/b/c/d 驱动'])

    def test_file_hints_and_nested_worktree_markers_do_not_need_a_tree_walk(self):
        self.marker('.')
        self.marker('vendor')
        deep = 'vendor/chip/board/device/driver/test'
        path = self.root / deep
        path.mkdir(parents=True)
        (path / '.git').write_text('gitdir: ../../meta')
        data = self.discover(hints=[deep + '/_', deep + '/camera.c'])
        self.assertCountEqual(data['dirs'], ['.', 'vendor', deep])
        self.assertNotIn('parentRoot', data)
        self.assertNotIn(deep, self.discover()['dirs'])

    def test_open_below_repo_offers_nearest_parent_without_expanding_scope(self):
        self.marker('.')
        parent = self.marker('kernel')
        subdir = parent / 'drivers' / 'soc'
        subdir.mkdir(parents=True)
        data = self.discover(subdir)
        self.assertEqual(data['dirs'], [])
        self.assertEqual(data['parentRoot'], str(parent))
        self.assertTrue(data['warnings'])
        self.marker('kernel/drivers/soc/nested')
        data = self.discover(subdir)
        self.assertEqual(data['dirs'], ['nested'])
        self.assertEqual(data['parentRoot'], str(parent))

    def test_xml_fallback_reports_missing_include_and_uses_only_user_configured_repo(self):
        meta = self.manifest('android')
        (meta / 'manifests').mkdir()
        (meta / 'manifest.xml').write_text(
            '<manifest><include name="base.xml"/><include name="missing.xml"/></manifest>')
        name = 'device/board/driver/sensor/camera'
        (meta / 'manifests/base.xml').write_text(
            '<manifest><project name="camera" path="' + name + '"/></manifest>')
        self.marker('android/' + name)
        with patch.object(host.sp, 'run', side_effect=AssertionError('unexpected launcher')):
            data = self.discover()
        self.assertEqual(data['sources']['android/' + name], 'manifest.xml')
        self.assertTrue(data['partial'])
        self.assertIn('missing.xml', ' '.join(data['warnings']))
        search = self.repo.call_args.kwargs.get('path', '')
        self.assertNotIn(str(meta / 'repo'), search)

    def test_xml_fallback_is_bounded_and_does_not_execute_checkout_launchers(self):
        meta = self.manifest('product')
        (meta / 'manifests').mkdir()
        (meta / 'manifest.xml').write_text(
            '<manifest><include name="first.xml"/><include name="second.xml"/></manifest>')
        (meta / 'manifests/first.xml').write_text(
            '<manifest><project path="bsp/chip/debug/first" name="first"/></manifest>')
        (meta / 'manifests/second.xml').write_text(
            '<manifest><project path="bsp/chip/debug/second" name="second"/></manifest>')
        self.marker('product/bsp/chip/debug/first')
        self.marker('product/bsp/chip/debug/second')
        self.repo.return_value = str(meta / 'repo' / 'repo')
        with patch.object(host.sp, 'run', side_effect=AssertionError('unexpected launcher')), \
                patch.object(host, 'LIMIT', 175):
            data = self.discover()
        self.assertEqual(data['dirs'], ['product/bsp/chip/debug/first'])
        self.assertTrue(data['partial'])

    def test_xml_include_cannot_read_through_a_link_outside_the_repo_metadata(self):
        meta = self.manifest('product')
        (meta / 'manifests').mkdir()
        (meta / 'manifest.xml').write_text('<manifest><include name="other/extra.xml"/></manifest>')
        outside = self.root / 'outside'
        outside.mkdir()
        (outside / 'extra.xml').write_text('<manifest><project name="a/b/c/d/e"/></manifest>')
        self.marker('product/a/b/c/d/e')
        link = meta / 'manifests' / 'other'
        if os.name == 'nt':
            import _winapi
            _winapi.CreateJunction(str(outside), str(link))
            self.addCleanup(link.rmdir)
        else:
            link.symlink_to(outside, target_is_directory=True)
        data = self.discover()
        self.assertEqual(data['dirs'], [])
        self.assertTrue(data['partial'])

    def test_xml_fallback_rejects_an_outside_manifest_and_links(self):
        meta = self.manifest('android')
        (meta / 'manifests').mkdir()
        (meta / 'manifest.xml').write_text(
            '<manifest><include name="../outside.xml"/><project name="device"/></manifest>')
        self.marker('android/device')
        data = self.discover()
        self.assertTrue(data['partial'])
        self.assertEqual(data['dirs'], ['android/device'])
        (meta / 'manifest.xml').write_text(
            '<!DOCTYPE manifest><manifest><project name="device"/></manifest>')
        data = self.discover()
        self.assertTrue(data['partial'])
        self.assertNotEqual(data['sources']['android/device'], 'manifest.xml')

    def test_mixed_encoding_list_keeps_valid_rows_and_discloses_skipped_entries(self):
        meta = self.manifest('.')
        self.marker('vendor/valid')
        (meta / 'project.list').write_bytes(b'vendor/valid\nvendor/\xff\n')
        data = self.discover()
        self.assertEqual(data['dirs'], ['vendor/valid'])
        self.assertTrue(data['partial'])
        self.assertIn('UTF-8', ' '.join(data['warnings']))

    def test_repo_launcher_and_extra_vendor_repo_are_merged(self):
        self.manifest('android')
        self.marker('android/a/b/c/d/e')
        self.marker('vendor/extra')
        self.repo.return_value = 'repo'
        with patch.object(host.sp, 'run', return_value=sp.CompletedProcess(
                [], 0, b'a/b/c/d/e\n', b'')) as run:
            data = self.discover()
        self.assertEqual(run.call_args.kwargs['cwd'], str(self.root / 'android'))
        self.assertEqual(run.call_args.kwargs['stdin'], sp.DEVNULL)
        self.assertEqual(run.call_args.kwargs['stdout'], sp.PIPE)
        self.assertEqual(run.call_args.kwargs['stderr'], sp.PIPE)
        self.assertNotIn('capture_output', run.call_args.kwargs)
        self.assertLessEqual(run.call_args.kwargs['timeout'], 3)
        self.assertCountEqual(data['dirs'], ['android/a/b/c/d/e', 'vendor/extra'])
        self.assertFalse(data['partial'], data)

    def test_repo_missing_failure_or_timeout_preserves_fallback_and_warning(self):
        self.manifest('.')
        self.marker('device/oem/camera')
        for command, outcome, detail in [
                (None, AssertionError(), 'repo'),
                ('repo', sp.CompletedProcess([], 1, b'', b'invalid manifest'), 'invalid manifest'),
                ('repo', sp.TimeoutExpired(['repo'], 2), '超时'),
                ('repo', PermissionError('blocked'), 'blocked'),
                ('repo', sp.CompletedProcess([], 0, b'', b''), '空')]:
            with self.subTest(detail=detail), patch.object(host.sp, 'run') as run:
                self.repo.return_value = command
                if isinstance(outcome, Exception):
                    run.side_effect = outcome
                else:
                    run.return_value = outcome
                data = self.discover()
                self.assertTrue(data['partial'], data)
                self.assertIn(detail, ' '.join(data['warnings']))
                self.assertEqual(data['dirs'], ['device/oem/camera'])

    def test_stale_or_unsafe_entries_cannot_claim_a_clean_scan(self):
        self.manifest('android', '../sibling\n/absolute\n.git/config\nC:/tmp\n'
                      'missing\nplain\nvalid\nvalid\n')
        self.marker('android/valid')
        (self.root / 'android/plain').mkdir()
        data = self.discover(hints=['../escape/filename'])
        self.assertEqual(data['dirs'], ['android/valid'])
        self.assertTrue(data['partial'])
        self.assertTrue(data['warnings'])

    def test_entry_budget_and_unreadable_directory_do_not_hide_discovered_repos(self):
        self.marker('.')
        for name in ('one', 'two', 'three'):
            self.marker(name)
        with patch.object(host, 'DISCOVERY_ENTRIES', 2):
            data = self.discover()
        self.assertTrue(data['partial'])
        self.assertIn('.', data['dirs'])
        self.assertTrue(data['warnings'])
        with patch.object(host.os, 'scandir', side_effect=PermissionError('unreadable')):
            data = self.discover()
        self.assertTrue(data['partial'])
        self.assertEqual(data['dirs'], ['.'])
        self.assertTrue(data['warnings'])

    def test_deep_walk_skips_links_including_manifest_and_hints(self):
        target = self.marker('external/place')
        self.manifest('project', 'link\n')
        link = self.root / 'project/link'
        try:
            if os.name == 'nt':
                import _winapi
                _winapi.CreateJunction(str(target), str(link))
                self.addCleanup(link.rmdir)
            else:
                link.symlink_to(target, target_is_directory=True)
        except (NotImplementedError, OSError):
            self.skipTest('Directory symlinks disabled')
        data = self.discover(self.root / 'project', hints=['link/driver.c'])
        self.assertEqual(data['dirs'], [])
        self.assertTrue(data['partial'])

    def test_single_root_only_lists_one_directory_even_with_many_nested_sources(self):
        self.marker('.')
        self.marker('vendor')
        self.marker('drivers/soc/rk')
        for path in ('drivers/soc/rk/a', 'kernel/soc', 'hardware/camera', 'hal/display'):
            (self.root / path).mkdir(parents=True)
        with patch.object(host.os, 'scandir', wraps=os.scandir) as scandir:
            data = self.discover(hints=['drivers/soc/rk/a/camera.c'])
        scandir.assert_called_once_with(self.root)
        self.assertCountEqual(data['dirs'], ['.', 'vendor', 'drivers/soc/rk'])
        self.assertFalse(data['partial'])
        self.assertIn('一级', data['scope'])

    def test_python_36_compatible_git_call_and_nonempty_errors(self):
        ast.parse(Path(host.__file__).read_text(encoding='utf8'), feature_version=(3, 6))
        with patch.object(host, 'run_git_show', return_value=sp.CompletedProcess(
                [], 2, b'', b'')) as run:
            with self.assertRaisesRegex(ValueError, '2'):
                host.git(self.root, 'status', '--porcelain=v1', '-z', '-uno')
        self.assertNotIn('capture_output', run.call_args.kwargs)
        self.assertEqual(run.call_args.kwargs['stdin'], sp.DEVNULL)
        self.assertEqual(run.call_args.kwargs['stdout'], sp.PIPE)
        self.assertEqual(run.call_args.kwargs['stderr'], sp.PIPE)

    def test_invalid_or_oversized_manifest_preserves_fallback(self):
        meta = self.manifest('.')
        self.marker('vendor/component')
        for contents in [b'', b'\xff', b'a' * (host.LIMIT + 1)]:
            (meta / 'project.list').write_bytes(contents)
            with patch.object(host.sp, 'run', side_effect=AssertionError('unexpected launcher')):
                data = self.discover()
            self.assertEqual(data['dirs'], ['vendor/component'])
            self.assertTrue(data['partial'])

    def test_metadata_and_time_limits_do_not_erase_existing_root(self):
        self.marker('.')
        self.marker('sub/vendor/camera/one')
        self.marker('sub/vendor/camera/two')
        self.manifest('.', 'sub/vendor/camera/one\nsub/vendor/camera/two\n')
        with patch.object(host, 'DISCOVERY_PROJECTS', 1):
            data = self.discover()
        self.assertCountEqual(data['dirs'], ['.', 'sub/vendor/camera/one'])
        self.assertTrue(data['partial'])
        with patch.object(host, 'DISCOVERY_SECONDS', 0):
            data = self.discover()
        self.assertEqual(data['dirs'], ['.'])
        self.assertTrue(data['partial'])

    def test_real_nested_git_status_is_relative_to_each_discovered_repository(self):
        clean = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        clean.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull)
        name = 'rk/driver/board/camera/模块'
        folder = self.root / name
        folder.mkdir(parents=True)
        with patch.dict(os.environ, clean, clear=True):
            sp.run(['git', 'init', '-q'], cwd=folder, check=True)
            (folder / 'camera.c').write_bytes(b'updated')
            data = self.discover(hints=[name + '/camera.c'])
            self.assertEqual(data['dirs'], [name])
            self.assertEqual(host.handle(dict(op='status', root=str(self.root), path=name)),
                             [dict(state='??', name='camera.c', old='')])
