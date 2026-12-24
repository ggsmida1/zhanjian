"""Build menu protocol against disposable BSP layouts."""
from io import BytesIO
import os
from pathlib import Path
import shlex
import tempfile
import unittest
from unittest.mock import patch

from src import host


class BuildConfigs(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name).resolve()
        override = patch.object(Path, 'home', return_value=self.home)
        override.start()
        self.addCleanup(override.stop)
        self.work = self.home / 'work'
        self.shared = self.work / 'SC200E/.local-build'
        self.shared.mkdir(parents=True)
        self.registry = self.shared / 'configs.tsv'
        self.registry.write_text(
            'SC200U Board 32go-userdebug W sdk\nSC200U Board 64-userdebug EM sdk\n'
            'RK3576 Rock Linux - rock_sdk\nSC60 Test 64-userdebug A sc_sdk\n'
            'SG368Z Project 64-userdebug - sg_sdk\nSC200E Base 32go-user NA e_sdk\n'
            'SC200U ../../bad escaped - sdk\n', encoding='utf8')
        self.config = self.work / 'SC200U/Board/64-userdebug'
        self.sdk = self.config / 'sdk'
        self.sdk.mkdir(parents=True)
        self.spec = dict(folder=str(self.config), sdk='sdk', action='module', module='SystemUI', jobs=8)
        self.q = dict(root=str(self.sdk), spec=self.spec)

    def test_matching_and_targets(self):
        rows = host.build_configs(self.work)
        self.assertEqual(len(rows), 6)
        self.assertEqual(len(host.build_configs(self.work / 'SC200U')), 2)
        self.assertEqual(host.build_configs(self.home), [])
        self.assertEqual(host.build_configs(self.work / 'unrelated'), [])
        selected, = host.handle(dict(self.q, op='buildConfigs'))
        self.assertEqual(selected['variant'], '64-userdebug')
        self.assertIn('target', selected['actions'])
        self.assertNotIn('target', rows[3]['actions'])
        self.assertIn('unpack', rows[3]['actions'])
        self.assertNotIn('unpack', rows[4]['actions'])
        self.assertIn('rootfs', rows[2]['actions'])
        self.assertNotIn('module', rows[2]['actions'])
        self.assertEqual(rows[2]['jobs'], 8)

    def test_only_registered_wrapper_and_valid_arguments(self):
        script = self.config / 'build.sh'
        shared = self.shared / 'build.sh'
        shared.write_text('exit 0')
        script.write_text('exit 0')
        with self.assertRaises(ValueError):
            host.build_command(self.sdk, self.spec)
        script.unlink()
        if os.name == 'nt':
            # Windows test machines may not have the file symlink privilege.
            original = Path.resolve
            def resolve(p, *args, **kwargs):
                return shared if p == script else original(p, *args, **kwargs)
            script.write_text('exit 0')
            mocked = patch.object(Path, 'resolve', resolve)
            mocked.start()
            self.addCleanup(mocked.stop)
        else:
            shared.chmod(0o755)
            script.symlink_to(shared)
        expected = ['cd', '--', str(self.config), '&&', 'exec', './build.sh', 'module', 'SystemUI', '-j', '8', '--dry-run']
        self.assertEqual(shlex.split(host.build_command(self.sdk, dict(self.spec, dry=True))), expected)
        for invalid in [dict(module='A;exit'), dict(module='clean'), dict(jobs=True), dict(jobs=0),
                        dict(jobs=100), dict(action='uboot'), dict(action='custom'), dict(sdk='other')]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                host.build_command(self.sdk, dict(self.spec, **invalid))
        self.registry.write_text('')
        with self.assertRaises(ValueError):
            host.build_command(self.sdk, self.spec)

    def test_jump_uses_matched_tree_and_stays_inside_sdk(self):
        for name in ['qssi', 'target']:
            (self.sdk / name).mkdir()
            (self.sdk / name / 'source.c').write_text('ok')
        q = dict(self.q, op='buildSource', path='source.c')
        self.assertEqual(host.handle(q), 'qssi/source.c')
        q['spec']['action'] = 'target'
        self.assertEqual(host.handle(q), 'target/source.c')
        with self.assertRaises(ValueError):
            host.handle(dict(q, root=str(self.work), path=str(self.registry)))

    def test_output_listing_and_binary_stream(self):
        folder = self.config / 'artifacts'
        folder.mkdir()
        (folder / '.hidden').mkdir()
        name = '固件 1.zip'
        data = bytes(range(256)) * 9500
        (folder / name).write_bytes(data)
        listing = host.handle(dict(self.q, op='buildFiles', path='artifacts'))
        self.assertEqual([row[:3] for row in listing], [[name, False, len(data)]])
        q = dict(self.q, path='artifacts/' + name, size=len(data))
        self.assertEqual(host.handle(dict(q, op='buildTransferSource')), str(folder / name))
        output = BytesIO()
        host.download_build_file(q, output)
        self.assertEqual(output.getvalue(), f'WB:{len(data)}\n'.encode() + data)
        for bad in ['artifacts/../build.sh', '/etc/passwd', 'sdk/source.c', 'logs//abc']:
            with self.assertRaises(ValueError):
                host.build_output(self.sdk, dict(q, path=bad))
        with self.assertRaises(ValueError):
            host.download_build_file(dict(q, size=1), BytesIO())
