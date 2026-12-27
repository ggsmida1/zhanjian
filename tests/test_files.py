"""Regression checks against local, disposable files and repositories."""
import json
import os
from pathlib import Path
import sys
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

    def test_read_and_save_bound_growth_after_size_check(self):
        original = self.path.read_bytes()
        version = self.call('read', path=self.path.name)['hash']
        open_path = Path.open

        def grow_then_open(path, mode='r', *args, **kwargs):
            if path == self.path and mode == 'rb':
                with open_path(path, 'ab') as out:
                    out.write(b'x' * host.LIMIT)
            return open_path(path, mode, *args, **kwargs)

        for op in ('read', 'save'):
            self.path.write_bytes(original)
            with self.subTest(op=op), patch.object(Path, 'open', grow_then_open):
                with self.assertRaisesRegex(ValueError, '4 MiB'):
                    self.call(op, path=self.path.name, text='draft', hash=version)
            self.assertEqual(self.path.stat().st_size, len(original) + host.LIMIT)
            self.assertEqual(list(self.root.glob('.wb-*')), [])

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
            with self.assertRaisesRegex(ValueError, '外部修改'):
                self.call('save', path=self.path.name, text='oops', hash=a['hash'])
        self.assertEqual(self.path.read_bytes(), b'external')
        self.assertEqual(list(self.root.glob('.wb-*')), [])

    def test_read_windows_command_files_with_path_only_execute_bits(self):
        for name in ('build.cmd', 'build.bat'):
            with self.subTest(name=name):
                (self.root / name).write_bytes(b'echo building\r\n')
                result = self.call('read', path=name, view='editor')
                self.assertEqual(result['text'], 'echo building\r\n')
                self.assertFalse(result['readonly'])

    def test_read_rejects_premature_eof_even_at_a_valid_utf8_boundary(self):
        open_path = Path.open
        before = self.path.read_bytes()

        def short_open(path, mode='r', *args, **kwargs):
            stream = open_path(path, mode, *args, **kwargs)
            if path == self.path and mode == 'rb':
                read = stream.read
                stream.read = lambda count: read(min(count, max(0, len(before) - 2 - stream.tell())))
            return stream

        with patch.object(Path, 'open', short_open):
            for options in ({}, {'view': 'editor'}, {'view': 'head'}, {'exactPath': True}):
                with self.subTest(options=options), self.assertRaisesRegex(ValueError, '读取期间'):
                    self.call('read', path=self.path.name, **options)
        restored = self.call('read', path=self.path.name)
        self.assertEqual(restored['text'].encode(), before)

    def test_read_rejects_a_torn_snapshot_from_the_same_file(self):
        open_path = Path.open
        original = b'a' * 65536
        updated = b'b' * len(original)
        observed = []

        def racing_open(path, mode='r', *args, **kwargs):
            stream = open_path(path, mode, *args, **kwargs)
            if path != self.path or mode != 'rb':
                return stream
            read = stream.read

            def concurrent_read(count):
                first = read(32768)
                stamp = path.stat().st_mtime_ns
                with open_path(path, 'wb') as other:
                    other.write(updated)
                os.utime(path, ns=(stamp, stamp + 2000000000))
                data = first + read(count - len(first))
                observed.append(data)
                return data

            stream.read = concurrent_read
            return stream

        for options in ({}, {'view': 'editor'}, {'view': 'head'}, {'exactPath': True}):
            self.path.write_bytes(original)
            with self.subTest(options=options), patch.object(Path, 'open', racing_open):
                with self.assertRaisesRegex(ValueError, '文件已变化'):
                    self.call('read', path=self.path.name, **options)
                self.assertEqual(observed[-1], original[:32768] + updated[32768:])
            self.assertEqual(self.path.read_bytes(), updated)

    def test_read_does_not_mix_a_replacement_with_the_previous_identity(self):
        open_path = Path.open
        for options in ({}, {'view': 'editor'}, {'view': 'head'}, {'exactPath': True}):
            with self.subTest(options=options):
                self.path.write_bytes(b'old')
                other = self.root / 'incoming'
                other.write_bytes(b'new')

                def swap_before_open(path, mode='r', *args, **kwargs):
                    if path == self.path and mode == 'rb':
                        os.replace(other, path)
                    return open_path(path, mode, *args, **kwargs)

                with patch.object(Path, 'open', swap_before_open):
                    with self.assertRaisesRegex(ValueError, '文件已变化'):
                        self.call('read', path=self.path.name, **options)
                current = self.call('read', path=self.path.name, **options)
                self.assertEqual(current['text'], 'new')
                self.call('save', path=self.path.name, text='saved', hash=current['hash'])
                self.assertEqual(self.path.read_bytes(), b'saved')

    def test_save_never_publishes_or_unlinks_another_writers_temp_file(self):
        before = self.path.read_bytes()
        version = self.call('read', path=self.path.name)['hash']
        for conflict in (False, True):
            with self.subTest(conflict=conflict):
                self.path.write_bytes(before)
                other = self.root / 'other.tmp'
                other.write_bytes(b'other')

                def replace_temp(path):
                    tmp, = self.root.glob('.wb-*')
                    os.replace(other, tmp)
                    return path.read_bytes()

                with patch.object(host, 'read', replace_temp):
                    with self.assertRaises(ValueError):
                        self.call('save', path=self.path.name, text='draft',
                                  hash='stale' if conflict else version)
                self.assertEqual(self.path.read_bytes(), before)
                tmp, = self.root.glob('.wb-*')
                self.assertEqual(tmp.read_bytes(), b'other')
                tmp.unlink()

    def test_save_never_publishes_with_the_wrong_group(self):
        from types import SimpleNamespace
        before = self.path.read_bytes()
        real_stat = Path.lstat
        for during_save in (False, True):
            self.path.write_bytes(before)
            version = self.call('read', path=self.path.name)['hash']
            original = self.path.lstat()
            keys = ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_uid', 'st_mtime_ns', 'st_size')
            other_group = SimpleNamespace(st_gid=original.st_gid + 1,
                                          **{k: getattr(original, k) for k in keys})
            calls = []

            def inspect(path):
                if path == self.path:
                    calls.append(path)
                    if not during_save or len(calls) > 1:
                        return other_group
                return real_stat(path)

            with self.subTest(during_save=during_save), patch.object(Path, 'lstat', inspect), \
                    patch.object(host.os, 'fchown', create=True, side_effect=PermissionError('group denied')), \
                    patch.object(host.os, 'fchmod', create=True) as chmod:
                with self.assertRaisesRegex(ValueError, '属组|外部修改'):
                    self.call('save', path=self.path.name, text='private draft', hash=version)
                if not during_save:
                    chmod.assert_not_called()
                self.assertEqual(self.path.read_bytes(), before)
                self.assertEqual(list(self.root.glob('.wb-*')), [])

    def test_save_preserves_same_stamp_source_edit_during_draft_verification(self):
        version = self.call('read', path=self.path.name)['hash']
        before = self.path.stat()
        external = self.path.read_bytes().replace(b'int a;', b'int b;')
        open_path = Path.open

        def edit_during_check(path, mode='r', *args, **kwargs):
            if path.name.startswith('.wb-') and mode == 'rb':
                with open_path(self.path, 'wb') as out:
                    out.write(external)
                os.utime(self.path, ns=(before.st_atime_ns, before.st_mtime_ns))
                current = self.path.stat()
                self.assertTrue(os.path.samestat(current, before))
                self.assertEqual(current.st_size, before.st_size)
                self.assertEqual(current.st_mtime_ns, before.st_mtime_ns)
            return open_path(path, mode, *args, **kwargs)

        with patch.object(Path, 'open', edit_during_check):
            with self.assertRaisesRegex(ValueError, '外部修改'):
                self.call('save', path=self.path.name, text='draft', hash=version)
        self.assertEqual(self.path.read_bytes(), external)
        self.assertEqual(list(self.root.glob('.wb-*')), [])
        refreshed = self.call('read', path=self.path.name)
        self.call('save', path=self.path.name, text='reviewed', hash=refreshed['hash'])
        self.assertEqual(self.path.read_bytes(), b'reviewed')

    def test_save_does_not_publish_wrong_bytes_with_identical_temp_metadata(self):
        before = self.path.read_bytes()
        version = self.call('read', path=self.path.name)['hash']

        def rewrite_temp(path):
            tmp, = self.root.glob('.wb-*')
            stamp = tmp.stat()
            tmp.write_bytes(b'other')
            os.utime(tmp, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
            self.assertEqual(tmp.stat().st_mtime_ns, stamp.st_mtime_ns)
            return path.read_bytes()

        with patch.object(host, 'read', rewrite_temp):
            with self.assertRaisesRegex(ValueError, '临时文件'):
                self.call('save', path=self.path.name, text='draft', hash=version)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(list(self.root.glob('.wb-*')), [])

    def test_save_rejects_truncated_temp_file(self):
        before = self.path.read_bytes()
        version = self.call('read', path=self.path.name)['hash']

        def truncate_temp(path):
            tmp, = self.root.glob('.wb-*')
            tmp.write_bytes(b'')
            return path.read_bytes()

        with patch.object(host, 'read', truncate_temp):
            with self.assertRaises(ValueError):
                self.call('save', path=self.path.name, text='draft', hash=version)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(list(self.root.glob('.wb-*')), [])

    def test_parallel_helpers_cannot_both_publish_the_same_file_version(self):
        version = self.call('read', path=self.path.name)['hash']
        replace = os.replace
        replies = []

        def race_at_publication(tmp, target):
            # The first process has finished its final check. Submit another
            # save against the same version before the first rename executes.
            q = dict(op='save', root=str(self.root), path=self.path.name,
                     text='second', hash=version)
            peer = subprocess.run([sys.executable, '-I', '-B', host.__file__],
                                  input=json.dumps(q).encode(), capture_output=True,
                                  check=True, timeout=5)
            replies.append(json.loads(peer.stdout))
            replace(tmp, target)

        with patch.object(host.os, 'replace', race_at_publication):
            saved = self.call('save', path=self.path.name, text='first', hash=version)
        self.assertEqual(len(replies), 1)
        self.assertIn('error', replies[0])
        self.assertEqual(self.path.read_bytes(), b'first')
        self.assertEqual(self.call('read', path=self.path.name)['hash'], saved)
        self.assertEqual(list(self.root.glob('.wb-*')), [])
        self.call('save', path=self.path.name, text='third', hash=saved)
        self.assertEqual(self.path.read_bytes(), b'third')

    def test_save_guard_is_per_file_and_released_on_abrupt_exit(self):
        peer = self.root / 'other.c'
        peer.write_bytes(b'initial')
        version = self.call('read', path=peer.name)['hash']
        with host.save_guard(self.path, self.path.lstat()):
            self.call('save', path=peer.name, text='updated', hash=version)
        self.assertEqual(peer.read_bytes(), b'updated')
        code = """import os, sys, pathlib
sys.path.insert(0, sys.argv[1])
from src import host
p = pathlib.Path(sys.argv[2])
with host.save_guard(p, p.lstat()):
    os._exit(17)
"""
        child = subprocess.run([sys.executable, '-I', '-B', '-c', code,
                                str(Path(host.__file__).parent.parent), str(self.path)],
                               capture_output=True, timeout=5)
        self.assertEqual(child.returncode, 17, child.stderr)
        self.assertEqual(list(self.root.glob('.wb-*')), [])
        current = self.call('read', path=self.path.name)
        self.call('save', path=self.path.name, text='recover', hash=current['hash'])
        self.assertEqual(self.path.read_bytes(), b'recover')

    def test_failed_publication_does_not_block_a_save_retry(self):
        version = self.call('read', path=self.path.name)['hash']
        with patch.object(host.os, 'replace', side_effect=PermissionError('busy')):
            with self.assertRaises(PermissionError):
                self.call('save', path=self.path.name, text='ignored', hash=version)
        self.assertEqual(list(self.root.glob('.wb-*')), [])
        self.call('save', path=self.path.name, text='retried', hash=version)
        self.assertEqual(self.path.read_bytes(), b'retried')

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
