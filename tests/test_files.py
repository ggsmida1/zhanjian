"""Regression checks against local, disposable files and repositories."""
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from src import host


class Files(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / 'old [1].c'
        self.path.write_bytes(b'\xef\xbb\xbfint a;\r\n')
        clean = {k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
        clean.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull)
        env = patch.dict(os.environ, clean, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def git(self, *args):
        return subprocess.run(
            ['git', '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid',
             '-c', 'core.autocrlf=false', *args],
            cwd=self.root, check=True, capture_output=True).stdout

    def call(self, op, **kw):
        return host.handle(dict(root=str(self.root), op=op, **kw))

    def test_empty_history_and_unborn_index(self):
        self.git('init', '-q')
        self.assertEqual(self.call('history'), [])
        self.git('add', '--', self.path.name)
        self.assertIn('new file', self.call('diff', stage=True, name=self.path.name))

    def test_history_requires_valid_repo(self):
        with self.assertRaises(ValueError):
            self.call('history')

    def test_removed_nested_repo_does_not_fall_back_to_parent(self):
        self.git('init', '-q')
        self.git('add', '.')
        self.git('commit', '-qm', 'outer repository')
        outer_commit = self.git('rev-parse', 'HEAD').decode().strip()
        self.git('init', '-q', 'nested')
        self.assertIn('nested', self.call('repos')['dirs'])
        (self.root/'nested'/'.git').rename(self.root/'detached')
        for op in ('status', 'history', 'show', 'diff'):
            with self.subTest(op=op), self.assertRaises(ValueError):
                self.call(op, path='nested', commit=outer_commit, name='camera.c')

    def test_inherited_git_directory_cannot_redirect_a_worktree(self):
        self.git('init', '-q')
        self.git('add', '.')
        self.git('commit', '-qm', 'initial')
        self.git('worktree', 'add', '--detach', 'linked', 'HEAD')
        (self.root/'linked'/'local.c').write_bytes(b'new')
        with patch.dict(os.environ, GIT_DIR=str(self.root/'.git'),
                        GIT_WORK_TREE=str(self.root)):
            self.assertEqual(self.call('status', path='linked'),
                             [dict(state='??', name='local.c', old='')])

    def test_staged_rename_with_unstaged_edit(self):
        self.git('init', '-q')
        self.git('add', '.')
        self.git('commit', '-qm', 'initial')
        dest = self.root / 'new driver.c'
        self.git('mv', self.path.name, dest.name)
        dest.write_bytes(b'int modified;\n')
        row, = self.call('status')
        self.assertEqual(row, dict(name=dest.name, state='RM', old=self.path.name))
        staged = self.call('diff', stage=True, **row)
        self.assertIn('rename from old [1].c', staged)
        self.assertIn('rename to new driver.c', staged)
        self.assertNotIn('modified', staged)
        work = self.call('diff', stage=False, **row)
        self.assertIn('+int modified;', work)
        self.assertNotIn('rename from', work)

    def test_readonly_detected_before_edit(self):
        self.path.chmod(stat.S_IREAD)
        self.addCleanup(self.path.chmod, stat.S_IREAD | stat.S_IWRITE)
        a = self.call('read', path=self.path.name)
        self.assertTrue(a['readonly'])
        with self.assertRaises(ValueError):
            self.call('save', path=self.path.name, text='oops', hash=a['hash'])

    def test_editor_reports_size_and_previews_only_complete_utf8_characters(self):
        prefix = b'a' * (host.PREVIEW_BYTES - 1)
        data = prefix + '板'.encode() + b'\n' * host.LIMIT
        self.path.write_bytes(data)
        notice = self.call('read', path=self.path.name, view='editor')
        self.assertEqual(notice, dict(problem='large', size=len(data), readonly=True))
        preview = self.call('read', path=self.path.name, view='head')
        self.assertEqual(preview, dict(text=prefix.decode(), size=len(data), truncated=True, readonly=True))
        self.assertEqual(self.path.stat().st_size, len(data))
        with self.assertRaisesRegex(ValueError, '4 MiB'):
            self.call('save', path=self.path.name, hash='', text='truncated')

    def test_editor_reports_binary_and_encoding_without_returning_content(self):
        for data, kind in [(b'\x00' * (host.LIMIT + 1), 'binary'), (b'\x00abc', 'binary'),
                           (b'\xff', 'encoding')]:
            self.path.write_bytes(data)
            for view in ('head', 'editor'):
                with self.subTest(kind=kind, view=view):
                    self.assertEqual(self.call('read', path=self.path.name, view=view),
                                     dict(problem=kind, size=len(data), readonly=True))
        self.path.write_bytes(b'a' * host.LIMIT)
        reply = self.call('read', path=self.path.name, view='editor')
        self.assertEqual(reply, self.call('read', path=self.path.name))

    def test_hardlink_detected_before_edit(self):
        os.link(self.path, self.root / 'another.c')
        a = self.call('read', path=self.path.name)
        self.assertTrue(a['readonly'])
        with self.assertRaises(ValueError):
            self.call('save', path=self.path.name, text='oops', hash=a['hash'])

    def test_external_file_link_is_only_for_explicit_readonly_open(self):
        project = self.root / 'project'
        project.mkdir()
        link = project / 'build.sh'
        target = self.path.resolve()
        try:
            link.symlink_to(target)
        except OSError as exc:
            if getattr(exc, 'winerror', None) != 1314:
                raise
            # Windows without Developer Mode cannot create a real file symlink.
            resolve = Path.resolve
            with patch.object(Path, 'resolve', lambda p, **kw: target if p == link else resolve(p, **kw)), \
                    patch.object(Path, 'is_symlink', lambda p: p == link):
                self.check_external_link(project, target)
        else:
            self.check_external_link(project, target)

    def check_external_link(self, project, target):
        request = dict(root=str(project), path='build.sh', op='read', allowExternalLink=True)
        result = host.handle(request)
        self.assertTrue(result['readonly'] and result['link'])
        self.assertEqual(result['externalLink'], str(target))
        self.assertEqual(result['text'], target.read_bytes().decode())
        restored = dict(request, allowExternalLink=False, expectedLink=str(target))
        self.assertEqual(host.handle(restored), result)
        for change in [dict(allowExternalLink=False), dict(allowExternalLink=False, expectedLink='other.sh'),
                       dict(exactPath=True), dict(op='ls'),
                       dict(op='save', text='oops', hash=result['hash']),
                       dict(path='../' + target.name), dict(path=str(target)),
                       dict(path='../project/build.sh')]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                host.handle({**request, **change})
        target.write_bytes(b'\x00')
        with self.assertRaisesRegex(ValueError, '二进制'):
            host.handle(request)

    def test_stale_editor_cannot_overwrite_identical_replacement(self):
        original = self.call('read', path=self.path.name)
        replacement = self.root / 'new-version.c'
        replacement.write_bytes(self.path.read_bytes())
        os.replace(replacement, self.path)
        with self.assertRaisesRegex(ValueError, '外部修改'):
            self.call('save', path=self.path.name, text='stale', hash=original['hash'])
        self.assertEqual(self.path.read_text(encoding='utf-8-sig'), 'int a;\n')
        self.assertEqual(list(self.root.glob('.wb-*')), [])

    def test_external_replacement_during_hash_check(self):
        a = self.call('read', path=self.path.name)
        def replace_after_read(path):
            old = path.read_bytes()
            other = self.root / 'replacement'
            other.write_bytes(b'external')
            os.replace(other, path)
            return old
        with patch.object(host, 'read', replace_after_read):
            with self.assertRaises(ValueError):
                self.call('save', path=self.path.name, text='oops', hash=a['hash'])
        self.assertEqual(self.path.read_bytes(), b'external')
        self.assertEqual(list(self.root.glob('.wb-*')), [])

    def test_save_preserves_utf8_bom_and_crlf(self):
        a = self.call('read', path=self.path.name)
        updated = a['text'].replace('int a', 'int b')
        digest = self.call('save', path=self.path.name, text=updated, hash=a['hash'])
        self.assertEqual(self.path.read_bytes(), b'\xef\xbb\xbfint b;\r\n')
        self.assertEqual(self.call('read', path=self.path.name)['hash'], digest)

    def test_unstaged_vs_staged_deletion(self):
        self.git('init', '-q')
        self.git('add', '.')
        self.git('commit', '-qm', 'initial')
        self.path.unlink()
        row, = self.call('status')
        self.assertEqual(row['state'], ' D')
        self.assertIn('deleted file mode', self.call('diff', **row, stage=False))
        self.git('add', '-u')
        row, = self.call('status')
        self.assertEqual(row['state'], 'D ')
        self.assertIn('deleted file mode', self.call('diff', **row, stage=True))
        self.assertEqual(self.call('diff', **row, stage=False), '')

    def test_readable_paths_and_no_terminal_colors_in_diff(self):
        self.git('init', '-q')
        self.git('config', 'color.ui', 'always')
        self.git('add', '.')
        self.git('commit', '-qm', 'initial')
        new = '相机驱动.c'
        self.git('mv', self.path.name, new)
        row, = self.call('status')
        text = self.call('diff', stage=True, **row)
        self.assertNotIn('\x1b', text)
        self.assertIn('rename to ' + new, text)
