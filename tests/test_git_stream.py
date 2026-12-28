"""Exercise a single live helper per test with disposable local Git repositories."""
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from src import host


class GitStream(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='Git 工作台 ')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        self.env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
                        HOME=str(self.root), USERPROFILE=str(self.root), XDG_CONFIG_HOME=str(self.root),
                        GIT_AUTHOR_DATE='2025-07-08T11:12:13+0800')
        self.proc = sp.Popen([sys.executable, '-I', '-B', host.__file__, 'git-stream'],
                             env=self.env, stdin=sp.PIPE, stdout=sp.PIPE)
        self.addCleanup(self.finish)
        # Missing flushes or a helper waiting for EOF must fail rather than hang.
        self.timeout = threading.Timer(30, self.proc.kill)
        self.timeout.start()

    def finish(self):
        try:
            tail, _ = self.proc.communicate()
            self.assertEqual(self.proc.returncode, 0)
            self.assertEqual(tail, b'')
        finally:
            self.timeout.cancel()

    def git(self, folder, *args, data=None):
        return sp.run(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                       '-c', 'core.autocrlf=false', *args], cwd=folder, env=self.env,
                      input=data, capture_output=True, timeout=10, check=True).stdout

    def call(self, op, root=None, error=False, **options):
        q = dict(op=op, root=str(root or self.root), **options)
        self.proc.stdin.write(json.dumps(q).encode() + b'\n')
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        self.assertTrue(line.startswith(b'WB:'), line)
        reply = json.loads(line[3:])
        key = 'error' if error else 'data'
        self.assertEqual(list(reply), [key], reply)
        return reply[key]

    def test_rejected_operations_do_not_break_the_next_read_or_unborn_history(self):
        self.git(self.root, 'init', '-q')
        self.git(self.root, 'symbolic-ref', 'HEAD', 'refs/heads/board/camera')
        for op in ('save', 'start', 'poll', 'read', 'ls', 'search', 'commit', 'checkout', 'unknown'):
            with self.subTest(op=op):
                self.assertIn('Git 通道', self.call(op, error=True))
        self.assertEqual(self.call('repos')['dirs'], ['.'])
        self.assertEqual(self.call('history'), [])
        self.assertEqual(self.call('status', trackedOnly=True), [])
        self.assertEqual(self.call('status', trackedOnly=True, reportWarnings=True),
                         dict(items=[], warning=''))
        self.assertEqual(self.call('status', reportWarnings=True, branch=True)['branch'],
                         'board/camera')

    def init_writes(self):
        self.git(self.root, 'init', '-q', '-b', 'main')
        self.git(self.root, 'config', 'user.name', 'Test')
        self.git(self.root, 'config', 'user.email', 'test@example.invalid')
        self.git(self.root, 'config', 'core.autocrlf', 'false')
        self.git(self.root, 'config', 'commit.gpgSign', 'false')

    def snapshot(self, path='.'):
        return self.call('status', path=path, branch=True, reportWarnings=True, writeSnapshot=True)

    def test_stage_unstage_then_commit_only_the_index_including_the_first_commit(self):
        self.init_writes()
        name = '驱动 [1].c'
        file = self.root / name
        file.write_bytes(b'first\n')
        (self.root / '驱动 1.c').write_bytes(b'unrelated\n')
        self.assertEqual(self.call('repos', includeHead=True)['head']['branch'], 'main')
        self.call('stageFiles', names=[name], expected=self.snapshot()['snapshot'])
        self.assertEqual(self.git(self.root, 'diff', '--cached', '--name-only', '-z'), name.encode()+b'\0')
        self.call('unstageFiles', names=[name], expected=self.snapshot()['snapshot'])
        self.assertEqual(self.git(self.root, 'ls-files'), b'')
        self.assertTrue(file.exists())
        self.call('stageFiles', names=[name], expected=self.snapshot()['snapshot'])
        file.write_bytes(b'not yet\n')
        msg = '修订 "board" && echo\n\n只提交第一版'
        saved = self.call('commitStaged', message=msg, expected=self.snapshot()['snapshot'])
        self.assertEqual(saved['tip'], self.git(self.root, 'rev-parse', 'HEAD').decode().strip())
        self.assertEqual(self.git(self.root, 'log', '-1', '--format=%B').decode().strip(), msg)
        self.assertEqual(self.git(self.root, 'show', 'HEAD:'+name), b'first\n')
        self.assertEqual(file.read_bytes(), b'not yet\n')
        self.assertEqual(self.snapshot()['items'][0]['state'], ' M')
        self.call('stageFiles', names=[name], expected=self.snapshot()['snapshot'])
        self.call('unstageFiles', names=[name], expected=self.snapshot()['snapshot'])
        self.assertEqual(self.git(self.root, 'diff', '--cached'), b'')

    def test_same_branch_tip_move_during_status_cannot_authorize_unseen_changes(self):
        self.init_writes()
        self.git(self.root, 'commit', '-q', '--allow-empty', '-m', 'base')
        (self.root / 'previous.c').write_bytes(b'already committed')
        self.git(self.root, 'add', 'previous.c')
        self.git(self.root, 'commit', '-qm', 'previous')
        (self.root / 'reviewed.c').write_bytes(b'new draft')
        self.git(self.root, 'add', 'reviewed.c')
        invoke = host.git

        def move_tip(folder, *args, **kwargs):
            result = invoke(folder, *args, **kwargs)
            if 'status' in args:
                # This disposable repo keeps the same index and branch name.
                self.git(self.root, 'update-ref', 'HEAD', 'HEAD^')
            return result

        with patch.dict(os.environ, self.env, clear=True), patch.object(host, 'git', move_tip):
            state = host.handle(dict(op='status', root=str(self.root), branch=True,
                                     reportWarnings=True, writeSnapshot=True))
        self.assertEqual([row['name'] for row in state['items']], ['reviewed.c'])
        self.assertNotIn('snapshot', state)
        self.assertIn('变化', state['warning'])
        fresh = self.snapshot()
        self.assertEqual([row['name'] for row in fresh['items']], ['previous.c', 'reviewed.c'])
        self.assertEqual(fresh['snapshot']['tip'], self.git(self.root, 'rev-parse', 'HEAD').decode().strip())

    def test_parallel_stage_cannot_enter_after_the_last_commit_snapshot_check(self):
        self.init_writes()
        (self.root / 'reviewed.c').write_bytes(b'approved\n')
        (self.root / 'later.c').write_bytes(b'not approved\n')
        self.git(self.root, 'add', 'reviewed.c')
        expected = self.snapshot()['snapshot']
        invoke = host.git
        busy = []

        def race(folder, *args, **kwargs):
            if args[0] == 'commit':
                # The second, long-lived helper uses the same valid snapshot.
                self.assertEqual(self.snapshot()['snapshot'], expected)
                busy.append(self.call('stageFiles', names=['later.c'], expected=expected, error=True))
            return invoke(folder, *args, **kwargs)

        with patch.dict(os.environ, self.env, clear=True), patch.object(host, 'git', race):
            host.handle(dict(op='commitStaged', root=str(self.root),
                             message='reviewed change', expected=expected))
        self.assertEqual(self.git(self.root, 'ls-tree', '--name-only', 'HEAD'), b'reviewed.c\n')
        self.assertEqual(len(busy), 1)
        self.assertIn('正在执行', busy[0])
        self.call('stageFiles', names=['later.c'], expected=self.snapshot()['snapshot'])
        self.assertEqual(self.git(self.root, 'diff', '--cached', '--name-only'), b'later.c\n')

    def test_write_guard_is_per_worktree_and_released_after_abrupt_exit(self):
        self.init_writes()
        self.git(self.root, 'commit', '-q', '--allow-empty', '-m', 'base')
        # Worktrees share refs but have independent HEAD and index files.
        with tempfile.TemporaryDirectory() as temp:
            linked = Path(temp).resolve() / 'linked'
            self.git(self.root, 'worktree', 'add', '-q', '-b', 'other', str(linked))
            (linked / 'other.c').write_bytes(b'linked')
            with host.git_write_guard(self.root):
                for op in ('stageFiles', 'unstageFiles', 'commitStaged', 'switch'):
                    self.assertIn('正在执行', self.call(op, error=True))
                snap = self.call('status', root=linked, branch=True,
                                 reportWarnings=True, writeSnapshot=True)['snapshot']
                self.call('stageFiles', root=linked, names=['other.c'], expected=snap)
                self.assertEqual(self.git(linked, 'ls-files'), b'other.c\n')

        code = """import os, sys, pathlib
sys.path.insert(0, sys.argv[1])
from src import host
with host.git_write_guard(pathlib.Path(sys.argv[2])):
    os._exit(17)
"""
        proc = sp.run([sys.executable, '-I', '-B', '-c', code,
                       str(Path(host.__file__).parent.parent), str(self.root)],
                      env=self.env, capture_output=True, timeout=5)
        self.assertEqual(proc.returncode, 17, proc.stderr)
        self.assertFalse((self.root / '.git' / 'workbench-write.lock').exists())
        self.assertIn('提交说明', self.call('commitStaged', message='', error=True))
        (self.root / 'ok.c').write_bytes(b'after error')
        self.call('stageFiles', names=['ok.c'], expected=self.snapshot()['snapshot'])
        self.assertEqual(self.git(self.root, 'ls-files'), b'ok.c\n')

    def test_git_writes_reject_stale_index_branch_and_unlisted_paths(self):
        self.init_writes()
        f = self.root / 'a.c'
        f.write_bytes(b'base')
        self.git(self.root, 'add', 'a.c')
        self.git(self.root, 'commit', '-qm', 'base')
        f.write_bytes(b'stage me')
        snap = self.snapshot()['snapshot']
        for name in ('../other', '', '.', '.git/config', '*', ':(glob)*'):
            self.call('stageFiles', names=[name], expected=snap, error=True)
        self.call('stageFiles', names=['a.c'], expected=snap)
        staged = self.snapshot()['snapshot']
        self.call('commitStaged', message='   ', expected=staged, error=True)
        self.git(self.root, 'branch', '-m', 'another')
        self.call('commitStaged', message='wrong branch', expected=staged, error=True)
        staged = self.snapshot()['snapshot']
        f.write_bytes(b'external edit')
        self.git(self.root, 'add', 'a.c')
        self.call('commitStaged', message='wrong version', expected=staged, error=True)
        self.call('unstageFiles', names=['a.c'], expected=staged, error=True)
        self.assertEqual(self.git(self.root, 'show', ':a.c'), b'external edit')
        self.assertEqual(self.git(self.root, 'log', '-1', '--format=%s').strip(), b'base')

    def test_untracked_directory_can_only_stage_explicit_files_and_partial_reads_cannot_authorize_writes(self):
        self.init_writes()
        src = self.root / 'new'
        src.mkdir()
        (src / 'camera.c').write_bytes(b'int first;\r\n\nint last;')
        (src / 'private.log').write_bytes(b'local')
        self.assertEqual(self.snapshot()['items'][0]['name'], 'new/')
        partial = self.call('status', file='new', writeSnapshot=True, branch=True, reportWarnings=True)
        self.assertEqual([a['name'] for a in partial['items']], ['new/camera.c', 'new/private.log'])
        self.assertNotIn('snapshot', partial)
        preview = self.call('diff', state='??', name='new/camera.c')
        self.assertIn('@@ -0,0 +1,3 @@\n+int first;\n+\n+int last;\n\\ No newline', preview)
        snap = self.snapshot()['snapshot']
        self.call('stageFiles', names=['new'], expected=snap, error=True)
        self.call('stageFiles', names=['new/camera.c'], expected=snap)
        self.assertEqual(self.git(self.root, 'ls-files'), b'new/camera.c\n')
        self.assertNotIn('snapshot', self.call('status', trackedOnly=True, writeSnapshot=True,
                                              branch=True, reportWarnings=True))

    def test_untracked_preview_in_search_excluded_folders(self):
        self.init_writes()
        for folder in ('target', 'out', 'node_modules', '__pycache__'):
            name = folder + '/vendor/Android.bp'
            file = self.root / name
            file.parent.mkdir(parents=True)
            file.write_bytes(b'android_app {}\n')
            with self.subTest(folder=folder):
                self.assertIn('+android_app {}', self.call('diff', state='??', name=name))
        for name in ('target/../other', 'target/.git/config', '.repo/config'):
            with self.subTest(name=name):
                self.call('diff', state='??', name=name, error=True)
        os.link(file, self.root / 'target' / 'linked.bp')
        self.assertIn('非链接', self.call('diff', state='??', name='target/linked.bp', error=True))

    def test_untracked_preview_of_large_log_is_bounded_and_utf8_safe(self):
        self.init_writes()
        name = 'qssi/qssi_makelog.txt'
        file = self.root / name
        file.parent.mkdir()
        prefix = b'build start\r\n'
        data = prefix.ljust(host.PREVIEW_BYTES - 1, b'x') + '板'.encode() + b'end' * (host.LIMIT // 3)
        file.write_bytes(data)
        patch = self.call('diff', state='??', name=name)
        self.assertIn('256 KiB', patch.splitlines()[0])
        self.assertIn('@@ -0,0 +1,2 @@\n+build start\n+x', patch)
        self.assertTrue(patch.endswith('xxx\n'))
        self.assertLess(len(patch), host.PREVIEW_BYTES + 512)
        self.assertEqual(file.stat().st_size, len(data))

    def test_untracked_preview_reports_non_text_to_editor(self):
        self.init_writes()
        for data, kind in [(b'a\x00b', 'binary'), (b'\xff', 'encoding')]:
            (self.root / 'new.bin').write_bytes(data)
            with self.subTest(kind=kind):
                self.assertEqual(self.call('diff', state='??', name='new.bin'),
                                 dict(problem=kind, size=len(data), readonly=True))

    def test_saved_path_checks_ownership_before_reporting_changes_to_the_outer_repo(self):
        self.init_writes()
        folder = self.root / 'drivers' / 'media'
        folder.mkdir(parents=True)
        (folder / 'camera.c').write_bytes(b'device')
        args = dict(file='drivers/media/camera.c', verifyOwner=True, reportWarnings=True)
        self.assertEqual(self.call('status', **args)['items'][0]['name'], args['file'])
        self.git(folder, 'init', '-q')
        self.assertEqual(self.call('status', **args), dict(rediscover=True))

    def test_stage_cannot_recurse_into_a_directory_created_after_validation(self):
        self.init_writes()
        name = 'board [1]'
        selected = self.root / name
        selected.write_bytes(b'old file')
        self.git(self.root, 'add', '--', ':(literal)' + name)
        self.git(self.root, 'commit', '-qm', 'base')
        selected.unlink()
        expected = self.snapshot()['snapshot']
        invoke = host.git

        def replace_before_add(folder, *args, **kwargs):
            if args[0] == 'add':
                selected.mkdir()
                (selected / 'private.cfg').write_bytes(b'not selected')
            return invoke(folder, *args, **kwargs)

        with patch.dict(os.environ, self.env, clear=True), patch.object(host, 'git', replace_before_add):
            host.handle(dict(op='stageFiles', root=str(self.root), names=[name], expected=expected))
        self.assertEqual(self.git(self.root, 'diff', '--cached', '--name-status', '-z'),
                         b'D\0' + name.encode() + b'\0')
        self.assertEqual(self.git(self.root, 'ls-files'), b'')
        self.assertEqual((selected / 'private.cfg').read_bytes(), b'not selected')

    def test_unstage_child_preserves_a_staged_parent_change(self):
        self.init_writes()
        (self.root / 'old').write_bytes(b'old file')
        (self.root / 'dir').mkdir()
        (self.root / 'dir' / 'src').write_bytes(b'old child')
        self.git(self.root, 'add', 'old', 'dir/src')
        self.git(self.root, 'commit', '-qm', 'base')
        self.git(self.root, 'rm', '-q', 'old', 'dir/src')
        (self.root / 'dir').write_bytes(b'staged only')
        (self.root / 'old').mkdir()
        child = self.root / 'old' / 'new'
        child.write_bytes(b'new child')
        self.git(self.root, 'add', 'dir', 'old/new')
        (self.root / 'dir').unlink()
        reason = self.call('unstageFiles', expected=self.snapshot()['snapshot'], names=['dir/src'], error=True)
        self.assertIn('未选择', reason)
        self.assertEqual(self.git(self.root, 'show', ':dir'), b'staged only')
        # Removing an added child from the index has no effect on its deleted parent.
        self.call('unstageFiles', expected=self.snapshot()['snapshot'], names=['old/new'])
        self.assertEqual(self.git(self.root, 'ls-files'), b'dir\n')
        self.assertEqual(child.read_bytes(), b'new child')

    def test_unstage_cannot_drop_unselected_index_only_descendants(self):
        self.init_writes()
        for name in ('old', 'deleted'):
            (self.root / name).write_bytes(name.encode())
        self.git(self.root, 'add', 'old', 'deleted')
        self.git(self.root, 'commit', '-qm', 'base')
        self.git(self.root, 'mv', 'old', 'moved')
        self.git(self.root, 'rm', '-q', 'deleted')
        for name in ('old', 'deleted'):
            parent = self.root / name
            parent.mkdir()
            child = parent / 'draft.c'
            child.write_bytes(b'unpublished draft')
            self.git(self.root, 'add', '--', name + '/draft.c')
            child.unlink()
            parent.rmdir()
        state = self.snapshot()
        self.assertIn(dict(state='R ', name='moved', old='old'), state['items'])
        before = self.git(self.root, 'ls-files', '--stage', '-z')
        for selected in ('moved', 'deleted'):
            with self.subTest(selected=selected):
                reason = self.call('unstageFiles', expected=state['snapshot'], names=[selected], error=True)
                self.assertIn('未选择', reason)
                self.assertEqual(self.git(self.root, 'ls-files', '--stage', '-z'), before)

    def test_unstage_rename_restores_both_index_paths_without_changing_worktree(self):
        self.init_writes()
        (self.root / 'original.c').write_bytes(b'driver\n')
        self.git(self.root, 'add', 'original.c')
        self.git(self.root, 'commit', '-qm', 'initial')
        self.git(self.root, 'mv', 'original.c', 'renamed.c')
        (self.root / 'renamed.c').write_bytes(b'new driver\n')
        state = self.snapshot()
        self.assertEqual(state['items'][0], dict(name='renamed.c', old='original.c', state='RM'))
        self.call('unstageFiles', expected=state['snapshot'], names=['renamed.c'])
        self.assertEqual(self.git(self.root, 'diff', '--cached'), b'')
        self.assertFalse((self.root / 'original.c').exists())
        self.assertEqual((self.root / 'renamed.c').read_bytes(), b'new driver\n')

    def test_commit_rejects_empty_index_detached_head_and_pending_merge(self):
        self.init_writes()
        self.git(self.root, 'commit', '--allow-empty', '-qm', 'initial')
        (self.root / 'a.c').write_bytes(b'test')
        def expect_block(reason):
            result = self.call('commitStaged', expected=self.snapshot()['snapshot'], message='stop', error=True)
            self.assertIn(reason, result)
        expect_block('没有已暂存')
        self.git(self.root, 'checkout', '--detach')
        self.git(self.root, 'add', 'a.c')
        expect_block('分离 HEAD')
        self.git(self.root, 'checkout', 'main')
        (self.root / '.git' / 'MERGE_HEAD').write_bytes(self.git(self.root, 'rev-parse', 'HEAD'))
        expect_block('合并')
        self.assertEqual(self.git(self.root, 'log', '-1', '--format=%s').strip(), b'initial')

    def test_switch_refuses_an_incomplete_status_even_with_empty_stdout(self):
        self.init_writes()
        self.git(self.root, 'commit', '-q', '--allow-empty', '-m', 'base')
        self.git(self.root, 'branch', 'feature')
        invoke = host.run_git_show

        def unreadable(command, **options):
            result = invoke(command, **options)
            if 'status' in command:
                self.assertEqual((result.returncode, result.stdout), (0, b''))
                result.stderr = b"warning: could not open directory 'vendor/': Permission denied\n"
            return result

        with patch.dict(os.environ, self.env, clear=True), patch.object(host, 'run_git_show', unreadable):
            with self.assertRaisesRegex(ValueError, 'vendor/'):
                host.handle(dict(op='switch', root=str(self.root), branch='feature'))
        self.assertEqual(self.call('branches')['current'], 'main')
        self.assertTrue(self.call('switch', branch='feature')['changed'])

    def test_switch_preserves_ignored_configuration_on_checkout_collision(self):
        for tracking in (False, True):
            with self.subTest(tracking=tracking):
                repo = self.root / ('remote' if tracking else 'local')
                repo.mkdir()
                self.git(repo, 'init', '-q', '-b', 'main')
                (repo / '.gitignore').write_bytes(b'board.conf\n')
                self.git(repo, 'add', '.gitignore')
                self.git(repo, 'commit', '-qm', 'ignore local board settings')
                self.git(repo, 'checkout', '-qb', 'board')
                config = repo / 'board.conf'
                config.write_bytes(b'upstream')
                self.git(repo, 'add', '-f', config.name)
                self.git(repo, 'commit', '-qm', 'track board settings')
                self.git(repo, 'checkout', '-q', 'main')
                opts = {}
                if tracking:
                    self.git(repo, 'remote', 'add', 'origin', 'unused')
                    opts['remoteRef'] = 'refs/remotes/origin/board'
                    self.git(repo, 'update-ref', opts['remoteRef'], 'board')
                    self.git(repo, 'branch', '-D', 'board')
                config.write_bytes(b'local settings')
                self.assertEqual(self.call('status', root=repo), [])
                self.assertTrue(self.call('switch', root=repo, branch='board', error=True, **opts))
                self.assertEqual(config.read_bytes(), b'local settings')
                self.assertEqual(self.call('branches', root=repo)['current'], 'main')
                config.rename(self.root / (repo.name + '.backup'))
                self.assertTrue(self.call('switch', root=repo, branch='board', **opts)['changed'])
                self.assertEqual(config.read_bytes(), b'upstream')

    def test_branch_switch_uses_listed_local_ref_and_blocks_every_dirty_layer(self):
        self.git(self.root, 'init', '-q')
        source = self.root / 'camera.c'
        source.write_text('int camera;\n')
        self.git(self.root, 'add', '--', 'camera.c')
        self.git(self.root, 'commit', '-qm', 'initial')
        self.git(self.root, 'branch', 'feature/board')
        initial = self.git(self.root, 'branch', '--show-current').decode().strip()
        listed = self.call('branches')
        self.assertEqual(listed['current'], initial)
        self.assertFalse(listed['detached'])
        self.assertIn('feature/board', [branch['name'] for branch in listed['branches']])

        switched = self.call('switch', branch='feature/board')
        self.assertEqual(switched, dict(branch='feature/board', changed=True))
        self.assertEqual(self.git(self.root, 'branch', '--show-current').decode().strip(), 'feature/board')
        self.assertEqual(self.call('switch', branch='feature/board'),
                         dict(branch='feature/board', changed=False))

        self.git(self.root, 'branch', 'feature/other')
        source.write_text('int modified;\n')
        self.assertIn('未提交改动', self.call('switch', branch='feature/other', error=True))
        self.assertEqual(self.git(self.root, 'branch', '--show-current').decode().strip(), 'feature/board')
        source.write_text('int staged;\n')
        self.git(self.root, 'add', '--', 'camera.c')
        self.assertIn('未提交改动', self.call('switch', branch='feature/other', error=True))
        self.git(self.root, 'reset', '--hard', '--quiet', 'HEAD')
        untracked = self.root / 'new.c'
        untracked.write_text('int new_file;\n')
        self.assertIn('未提交改动', self.call('switch', branch='feature/other', error=True))
        self.assertTrue(untracked.exists())
        self.assertEqual(self.git(self.root, 'branch', '--show-current').decode().strip(), 'feature/board')

        untracked.unlink()
        self.assertEqual(self.call('switch', branch='feature/other'),
                         dict(branch='feature/other', changed=True))
        self.git(self.root, 'checkout', '--quiet', '--detach', 'HEAD')
        detached = self.call('branches')
        self.assertTrue(detached['detached'])
        self.assertTrue(detached['current'].startswith('HEAD ('))
        self.assertEqual(self.call('switch', branch='feature/board'),
                         dict(branch='feature/board', changed=True))

    def test_switch_to_fetched_remote_requires_explicit_matching_ref_and_new_name(self):
        self.git(self.root, 'init', '-q', '-b', 'main')
        self.git(self.root, 'commit', '-qm', 'first', '--allow-empty')
        self.git(self.root, 'remote', 'add', 'origin', 'unused')
        ref = 'refs/remotes/origin/feature/uart'
        self.git(self.root, 'update-ref', ref, 'HEAD')
        self.git(self.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.git(self.root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
        listing = self.call('branches')
        self.assertEqual([row['ref'] for row in listing['tracking']], [ref])
        for name, source in [('feature/uart', None), ('other', ref), ('main', ref),
                             ('feature/uart', 'refs/heads/main')]:
            self.call('switch', branch=name, remoteRef=source, error=True)
        self.assertEqual(self.call('branches')['current'], 'main')
        self.assertEqual(self.call('switch', branch='feature/uart', remoteRef=ref),
                         dict(branch='feature/uart', changed=True))
        self.assertEqual(self.git(self.root, 'rev-parse', '--symbolic-full-name', '@{u}').decode().strip(), ref)
        self.assertFalse(self.call('branches')['tracking'])

    def test_branch_switch_rejects_unlisted_names_and_path_escape(self):
        self.git(self.root, 'init', '-q')
        (self.root / 'camera.c').write_text('int camera;\n')
        self.git(self.root, 'add', '--', 'camera.c')
        self.git(self.root, 'commit', '-qm', 'initial')
        self.git(self.root, 'branch', 'safe')
        for name in ['--orphan', 'safe;touch-injected-file', '../outside', '', None]:
            with self.subTest(name=name):
                self.call('switch', branch=name, error=True)
        self.assertFalse((self.root / 'touch-injected-file').exists())
        self.assertIn(self.git(self.root, 'branch', '--show-current').decode().strip(), ('master', 'main'))
        self.assertIn('无效', self.call('branches', path='../outside', error=True))

    def test_replaced_repository_cannot_redirect_reads_to_a_sibling(self):
        old = self.root / 'old'
        other = self.root / 'other'
        for folder in [old, other]:
            folder.mkdir()
            self.git(folder, 'init', '-q')
        (other / 'camera.c').write_bytes(b'other\n')
        self.git(other, 'add', 'camera.c')
        self.git(other, 'commit', '-qm', 'other')
        oid = self.git(other, 'rev-parse', 'HEAD').decode().strip()
        (other / 'camera.c').write_bytes(b'changed\n')
        self.assertIn('old', self.call('repos')['dirs'])
        old.rename(self.root / 'moved')
        if os.name == 'nt':
            import _winapi
            _winapi.CreateJunction(str(other), str(old))
            self.addCleanup(old.rmdir)
        else:
            old.symlink_to(other, target_is_directory=True)
        aliases = ['old', 'moved/../other']
        if os.name == 'nt':
            aliases.append('other.')
        for alias in aliases:
            for op in ('status', 'history', 'show', 'diff'):
                with self.subTest(op=op, alias=alias):
                    self.assertTrue(self.call(op, path=alias, commit=oid, name='camera.c', error=True))
        self.assertIn('+changed', self.call('diff', path='other', name='camera.c'))

    def test_diff_of_a_deleted_file_does_not_include_new_directory_children(self):
        self.git(self.root, 'init', '-q')
        self.git(self.root, 'config', 'diff.noprefix', 'true')
        file = self.root / 'board [1].c'
        file.write_bytes(b'original\n')
        self.git(self.root, 'add', '--', file.name)
        self.git(self.root, 'commit', '-qm', 'before')
        file.unlink()
        file.mkdir()
        (file / 'different.c').write_bytes(b'unrelated\n')
        self.git(self.root, 'add', '--', file.name)
        deleted = next(row for row in self.call('status') if row['name'] == file.name)
        patch_text = self.call('diff', stage=True, **deleted)
        self.assertIn('-original', patch_text)
        self.assertNotIn('different.c', patch_text)
        self.assertIn('--- a/board [1].c', patch_text)

    def test_exact_file_diff_still_includes_the_gitlink_for_a_nested_checkout(self):
        self.git(self.root, 'init', '-q')
        nested = self.root / 'board [1]'
        nested.mkdir()
        self.git(nested, 'init', '-q')
        self.git(nested, 'commit', '--allow-empty', '-qm', 'first')
        self.git(self.root, 'add', '--', nested.name)
        self.assertIn('+Subproject commit', self.call('diff', stage=True, name=nested.name))
        self.git(self.root, 'commit', '-qm', 'pin revision')
        self.git(nested, 'commit', '--allow-empty', '-qm', 'second')
        self.assertIn('-Subproject commit', self.call('diff', name=nested.name))

    def test_non_utf8_index_name_cannot_alias_a_valid_filename(self):
        self.git(self.root, 'init', '-q')
        oid = self.git(self.root, 'hash-object', '-w', '--stdin', data=b'camera').strip()
        prefix = b'100644 ' + oid + b'\t'
        self.git(self.root, 'update-index', '-z', '--index-info',
                 data=prefix + b'\xff.c\0' + prefix + b'\xef\xbf\xbd.c\0')
        result = self.call('status', trackedOnly=True, reportWarnings=True, branch=True)
        self.assertEqual([row['name'] for row in result['items']], ['\ufffd.c'])
        self.assertIn('UTF-8', result['warning'])
        self.assertIn('UTF-8', self.call('status', trackedOnly=True, error=True))

    def test_commit_records_use_git_delimiters_and_show_disambiguates_a_filename(self):
        self.git(self.root, 'init', '-q')
        self.git(self.root, 'commit', '--allow-empty', '-qm', 'sensor\u2028revision')
        oid = self.git(self.root, 'rev-parse', 'HEAD').decode().strip()
        (self.root / oid).write_bytes(b'same as commit name')
        self.assertEqual(self.call('history'), [oid + '\t2025-07-08\tTest\tsensor\u2028revision'])
        self.assertIn('sensor\u2028revision', self.call('show', commit=oid))

    def test_large_commit_shows_a_marked_prefix_without_affecting_later_reads(self):
        self.git(self.root, 'init', '-q')
        (self.root / 'big.c').write_bytes(b'first line\n' + b'0123456789\n' * 100000)
        self.git(self.root, 'add', 'big.c')
        self.git(self.root, 'commit', '-qm', 'large BSP import')
        oid = self.git(self.root, 'rev-parse', 'HEAD').decode().strip()
        with patch.dict(os.environ, self.env, clear=True), patch.object(host, 'LIMIT', 4096):
            text = host.handle(dict(op='show', root=str(self.root), commit=oid))
        self.assertIn('截断', text.splitlines()[0])
        self.assertIn(oid, text)
        self.assertIn('+first line', text)
        self.assertLess(len(text.encode()), 4608)
        self.assertEqual(self.call('status'), [])

    def test_full_status_is_a_new_snapshot_after_tracked_preview(self):
        self.git(self.root, 'init', '-q')
        path = self.root / '驱动 [1].c'
        path.write_bytes(b'initial\n')
        self.git(self.root, 'add', '--', path.name)
        self.git(self.root, 'commit', '-qm', 'camera')
        self.git(self.root, 'branch', '-m', 'camera/driver')
        path.write_bytes(b'edited\n')
        (self.root / 'new.c').write_bytes(b'new\n')
        row = dict(state=' M', name=path.name, old='')
        self.assertEqual(self.call('status', trackedOnly=True), [row])
        self.assertEqual(self.call('status', trackedOnly=True, reportWarnings=True, branch=True),
                         dict(items=[row], warning='', branch='camera/driver'))
        self.assertIn('+edited', self.call('diff', **row))
        # The tracked change disappeared between requests. The full answer
        # must stand alone, with neither a stale row nor a cached empty list.
        path.write_bytes(b'initial\n')
        full = [dict(state='??', name='new.c', old='')]
        self.assertEqual(self.call('status'), full)
        self.assertEqual(self.call('status', trackedOnly=True), [])
        self.assertEqual(self.call('status', trackedOnly=False), full)
        self.assertEqual(self.call('status', reportWarnings=True), dict(items=full, warning=''))

    def test_multi_status_preserves_order_and_isolates_failed_rows(self):
        names = ['b', 'missing', 'a', 'sub/../a']
        for name in ('a', 'b'):
            repo = self.root / name
            repo.mkdir()
            self.git(repo, 'init', '-q')
            self.git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/' + name)
            (repo / (name + '.c')).write_bytes(b'new\n')
        rows = self.call('status', paths=names, reportWarnings=True, branch=True)
        self.assertEqual([row['path'] for row in rows], names)
        for row in rows[::2]:
            self.assertEqual(row['data']['branch'], row['path'])
            self.assertEqual(row['data']['items'][0]['name'], row['path'] + '.c')
        for row in rows[1::2]:
            self.assertTrue(row['error'])
        for invalid in ([], ['a'] * 5, 'a'):
            self.assertTrue(self.call('status', paths=invalid, error=True))
        self.assertEqual(self.call('status', path='a', trackedOnly=True), [])

    def test_history_pagination_stays_on_original_commit_after_a_new_commit(self):
        self.git(self.root, 'init', '-q')
        for message in ['previous', 'tip']:
            self.git(self.root, 'commit', '--allow-empty', '-qm', message)
        page = self.call('history', limit=1, refs=True)
        self.assertEqual(len(page), 1)
        self.assertIn('tip\x1fHEAD', page[0])
        tip = page[0].split('\t')[0]
        self.git(self.root, 'commit', '--allow-empty', '-qm', 'newer')
        before = self.call('history', skip=1, limit=1, tip=tip)
        self.assertEqual(before[0].split('\t')[-1], 'previous')
        self.assertEqual(self.call('history', skip=2, tip=tip), [])
        self.assertEqual(self.call('history', limit=1)[0].split('\t')[-1], 'newer')
        for opts in (dict(tip='HEAD'), dict(tip='f' * 41), dict(tip='e' * 40),
                     dict(skip=-1), dict(limit=False), dict(limit=101)):
            self.assertTrue(self.call('history', error=True, **opts))

    def test_direct_head_reads_linked_worktree_and_detached_commit(self):
        self.git(self.root, 'init', '-q')
        self.git(self.root, 'commit', '--allow-empty', '-qm', 'first')
        self.git(self.root, 'worktree', 'add', '-b', 'driver/camera', 'linked')
        repo = self.root / 'linked'
        oid = self.git(repo, 'rev-parse', 'HEAD').decode().strip()
        self.assertEqual(self.call('status', path='linked', reportWarnings=True, branch=True)['branch'],
                         'driver/camera')
        self.git(repo, 'checkout', '--detach')
        self.assertEqual(self.call('status', path='linked', reportWarnings=True, branch=True)['branch'],
                         'HEAD (' + oid[:8] + ')')

    def test_queries_do_not_refresh_changed_index_stat_entries(self):
        self.git(self.root, 'init', '-q')
        camera = self.root / 'camera.c'
        camera.write_bytes(b'initial\n')
        self.git(self.root, 'add', camera.name)
        self.git(self.root, 'commit', '-qm', 'initial')
        index = self.root / '.git/index'
        before = index.read_bytes()
        os.utime(camera, (1234567890, 1234567890))
        self.assertEqual(self.call('status', paths=['.'])[0]['data'], [])
        self.assertEqual(self.call('diff', name=camera.name), '')
        self.assertEqual(before, index.read_bytes())

    def test_all_diff_separates_staged_and_worktree_with_truncation_hint(self):
        self.git(self.root, 'init', '-q')
        self.git(self.root, 'symbolic-ref', 'HEAD', 'refs/heads/bsp/camera')
        path = self.root / 'board.c'
        path.write_bytes(b'staged\n' * 512)
        self.git(self.root, 'add', path.name)
        unborn_staged = self.call('diff', stage=True, all=True)
        self.assertIn('分支: bsp/camera', unborn_staged)
        self.assertIn('尚无初始提交', unborn_staged)
        self.git(self.root, 'commit', '-qm', 'base camera import')
        path.write_bytes(b'staged\n' * 512 + b'ready\n' * 512)
        self.git(self.root, 'add', path.name)
        path.write_bytes(b'work\n')
        self.assertIn('+work\n', self.call('diff', all=True))
        staged_summary = self.call('diff', stage=True, all=True)
        self.assertNotIn('+work\n', staged_summary)
        self.assertIn('分支: bsp/camera', staged_summary)
        self.assertIn('base camera import', staged_summary)
        self.assertIn('+ready\n', staged_summary)
        with patch.dict(os.environ, self.env, clear=True), patch.object(host, 'LIMIT', 512):
            text = host.handle(dict(op='diff', root=str(self.root), stage=True, all=True))
        self.assertIn('git diff --cached', text.splitlines()[0])
        self.assertIn('分支: bsp/camera', text)

    def test_same_relative_names_and_removed_repository_on_one_connection(self):
        a, b = self.root / 'RK3576', self.root / 'SG368Z'
        for project in (a, b):
            folder = project / 'kernel'
            folder.mkdir(parents=True)
            self.git(project, 'init', '-q')
            self.git(folder, 'init', '-q')
            (folder / 'camera.c').write_bytes(b'camera\n')
        self.git(a / 'kernel', 'add', 'camera.c')
        row = dict(state='A ', name='camera.c', old='')
        self.assertEqual(self.call('status', a, path='kernel'), [row])
        self.assertEqual(self.call('status', b, path='kernel'), [dict(row, state='??')])
        (b / 'kernel' / '.git').rename(b / 'unavailable')
        self.assertTrue(self.call('status', b, path='kernel', error=True))
        self.assertEqual(self.call('status', a, path='kernel'), [row])

    def test_history_and_show_use_short_author_date_compatible_with_older_git(self):
        self.git(self.root, 'init', '-q')
        self.git(self.root, 'commit', '--allow-empty', '-qm', 'camera')
        oid = self.git(self.root, 'rev-parse', 'HEAD').decode().strip()
        history = self.call('history')
        self.assertEqual(history, [oid + '\t2025-07-08\tTest\tcamera'])
        self.assertIn(oid, self.call('show', commit=oid))
        # A newer Git also understands %as. Verify the actual older-compatible argv.
        with patch.object(host, 'git', return_value=history[0] + '\0') as git:
            self.assertEqual(host.handle(dict(op='history', root=str(self.root))), history)
        git.assert_called_once()
        self.assertIn('--date=short', git.call_args.args)
        self.assertIn('--format=%H%x09%ad%x09%an%x09%s', git.call_args.args)

    def test_full_diff_never_collapses_distinct_invalid_utf8_blobs(self):
        self.git(self.root, 'init', '-q')
        file = self.root / 'legacy.c'
        file.write_bytes(b'old=\xff\n')
        self.git(self.root, 'add', file.name)
        self.git(self.root, 'commit', '-qm', 'base')
        file.write_bytes(b'old=\xfe\n')
        self.git(self.root, 'add', file.name)
        file.write_bytes(b'valid\n')
        for stage in (True, False):
            with self.subTest(stage=stage):
                message = self.call('diff', name=file.name, stage=stage, state='MM',
                                    full=True, error=True)
                self.assertIn('UTF-8', message)
        # The same Git stream must still be usable for patch previews.
        self.assertIn('@@', self.call('diff', name=file.name, stage=True, state='MM'))

    def test_full_diff_returns_complete_original_and_modified_blobs(self):
        self.git(self.root, 'init', '-q')
        (self.root / 'driver.c').write_text('int a = 1;\nint b = 2;\nint c = 3;\n', encoding='utf8', newline='\n')
        self.git(self.root, 'add', 'driver.c')
        self.git(self.root, 'commit', '-qm', 'base')
        # Stage a change and then add another unstaged change in the working tree
        (self.root / 'driver.c').write_text('int a = 1;\nint b = 20;\nint c = 3;\n', encoding='utf8', newline='\n')
        self.git(self.root, 'add', 'driver.c')
        (self.root / 'driver.c').write_text('int a = 1;\nint b = 20;\nint c = 30;\n', encoding='utf8', newline='\n')
        work = self.call('diff', name='driver.c', stage=False, state='MM', full=True)
        self.assertEqual(work['original'], 'int a = 1;\nint b = 20;\nint c = 3;\n')
        self.assertEqual(work['modified'], 'int a = 1;\nint b = 20;\nint c = 30;\n')
        self.assertEqual(work['originalLabel'], '暂存区')
        self.assertEqual(work['modifiedLabel'], '工作区')
        staged = self.call('diff', name='driver.c', stage=True, state='MM', full=True)
        self.assertEqual(staged['original'], 'int a = 1;\nint b = 2;\nint c = 3;\n')
        self.assertEqual(staged['modified'], 'int a = 1;\nint b = 20;\nint c = 3;\n')
        self.assertEqual(staged['originalLabel'], 'HEAD')
        self.assertEqual(staged['modifiedLabel'], '暂存区')
        # Untracked new file returns empty original and full worktree text
        (self.root / 'fresh.c').write_text('void init(void) {}\n', encoding='utf8', newline='\n')
        untracked = self.call('diff', name='fresh.c', stage=False, state='??', full=True)
        self.assertEqual(untracked['original'], '')
        self.assertEqual(untracked['modified'], 'void init(void) {}\n')
        # Deleted worktree file returns index text vs empty modified
        (self.root / 'driver.c').unlink()
        deleted = self.call('diff', name='driver.c', stage=False, state=' D', full=True)
        self.assertEqual(deleted['original'], 'int a = 1;\nint b = 20;\nint c = 3;\n')
        self.assertEqual(deleted['modified'], '')

    def test_commit_full_diff_handles_root_edit_rename_delete_and_binary(self):
        self.git(self.root, 'init', '-q')
        (self.root / 'a.c').write_text('int v = 1;\n', encoding='utf8', newline='\n')
        self.git(self.root, 'add', 'a.c')
        self.git(self.root, 'commit', '-qm', 'root')
        root_rev = self.git(self.root, 'rev-parse', 'HEAD').decode().strip()
        # Root commit has no parent -> original empty with label '空文件'
        root_full = self.call('show', commit=root_rev, file='a.c', full=True)
        self.assertEqual(root_full['original'], '')
        self.assertEqual(root_full['modified'], 'int v = 1;\n')
        self.assertEqual(root_full['originalLabel'], '空文件')
        self.assertEqual(root_full['modifiedLabel'], root_rev[:8])

        # Edit + rename + add binary in second commit
        (self.root / 'a.c').unlink()
        (self.root / 'b.c').write_text('int v = 2;\n', encoding='utf8', newline='\n')
        (self.root / 'blob.bin').write_bytes(b'\x00\x01\x02')
        self.git(self.root, 'add', '-A')
        self.git(self.root, 'commit', '-qm', 'rename and bin')
        second_rev = self.git(self.root, 'rev-parse', 'HEAD').decode().strip()
        renamed = self.call('show', commit=second_rev, file='b.c', old='a.c', full=True)
        self.assertEqual(renamed['original'], 'int v = 1;\n')
        self.assertEqual(renamed['modified'], 'int v = 2;\n')
        self.assertEqual(renamed['originalLabel'], f'{second_rev[:8]}^')
        self.assertEqual(renamed['modifiedLabel'], second_rev[:8])
        bin_err = self.call('show', commit=second_rev, file='blob.bin', full=True, error=True)
        self.assertIn('二进制', bin_err)

        # Delete in third commit
        (self.root / 'b.c').unlink()
        self.git(self.root, 'add', '-A')
        self.git(self.root, 'commit', '-qm', 'delete b')
        third_rev = self.git(self.root, 'rev-parse', 'HEAD').decode().strip()
        removed = self.call('show', commit=third_rev, old='b.c', deleted=True, full=True)
        self.assertEqual(removed['original'], 'int v = 2;\n')
        self.assertEqual(removed['modified'], '')
        self.assertEqual(removed['originalLabel'], f'{third_rev[:8]}^')
        self.assertEqual(removed['modifiedLabel'], '已删除')


class GitStatusDiagnostics(unittest.TestCase):
    def test_old_git_cannot_silently_ignore_read_only_status(self):
        unsupported = sp.CompletedProcess([], 129, b'', b'Unknown option: --no-optional-locks')
        with patch.object(host, 'run_git_show', return_value=unsupported) as run:
            error = self.request()['error']
        self.assertIn('2.15', error)
        self.assertIn('只读', error)
        run.assert_called_once()
        command = run.call_args.args[0]
        self.assertLess(command.index('--no-optional-locks'), command.index('status'))
        with patch.object(host, 'run_git_show', return_value=sp.CompletedProcess([], 0, b'', b'')) as run:
            host.git(Path(host.__file__).parent, 'log', '-1')
        self.assertNotIn('--no-optional-locks', run.call_args.args[0])

    def test_branch_switch_during_status_does_not_label_the_result_with_old_head(self):
        result = sp.CompletedProcess([], 0, b' M camera.c\0', b'')
        with patch.object(host, 'read_head_branch', side_effect=['previous', 'new']), \
                patch.object(host, 'run_git_show', return_value=result):
            data = self.request(branch=True)['data']
        self.assertNotEqual(data['branch'], 'previous')
        self.assertIn('刷新', data['warning'])
        self.assertEqual(data['items'][0]['name'], 'camera.c')

    def test_batch_deadline_preserves_ready_results_and_bounds_process_concurrency(self):
        import time
        lock = threading.Lock()
        count, peak = 0, 0

        def slow_git(args, *, timeout, **opts):
            nonlocal count, peak
            self.assertEqual(opts['env']['GIT_OPTIONAL_LOCKS'], '0')
            self.assertLessEqual(timeout, 0.35 + 1e-6)
            with lock:
                count += 1
                peak = max(peak, count)
            try:
                if Path(opts['cwd']).name == 'fast':
                    return sp.CompletedProcess(args, 0, b' M file.c\0', b'')
                time.sleep(timeout)
                raise sp.TimeoutExpired(args, timeout)
            finally:
                with lock:
                    count -= 1

        with tempfile.TemporaryDirectory() as tmp:
            paths = ['slow', 'fast', 'slow2', 'queued']
            for path in paths:
                (Path(tmp) / path / '.git').mkdir(parents=True)
            with patch.object(host, 'GIT_BATCH_SECONDS', 0.35), \
                    patch.object(host, 'run_git_show', side_effect=slow_git):
                rows = host.batch_changes(Path(tmp), paths, False, True, False)
        self.assertEqual(peak, 2)
        self.assertEqual(rows[1]['data']['items'][0]['name'], 'file.c')
        for row in (rows[0], rows[2], rows[3]):
            self.assertIn('超时', row['error'])

    def test_oversized_git_queries_stop_before_the_producer_finishes(self):
        import time
        children = []
        start = sp.Popen

        def produce(command, **options):
            # Simulate Git sending a huge result and then stalling. A late
            # len(stdout) check cannot enforce the worker's memory budget.
            script = "import sys,time; sys.stdout.buffer.write(b'x'*65536); sys.stdout.flush(); time.sleep(10)"
            child = start([sys.executable, '-I', '-c', script], **options)
            children.append(child)
            return child

        with patch.object(host.sp, 'Popen', side_effect=produce), patch.object(host, 'LIMIT', 4096):
            for args in [('blame', '--porcelain'), ('-c', 'log.mailmap=false', 'log'),
                         ('for-each-ref', 'refs/heads'), ('status', '--porcelain'),
                         ('--no-optional-locks', 'status', '-z'),
                         ('--no-optional-locks', '-c', 'status.aheadBehind=false', 'status', '--branch'),
                         ('ls-files', '--unmerged', '-z')]:
                with self.subTest(args=args):
                    with self.assertRaisesRegex(ValueError, '结果大于'):
                        host.git(Path(host.__file__).parent, *args, deadline=time.monotonic() + 2)
                    self.assertIsNotNone(children[-1].poll())

    def test_show_drains_large_stderr_and_reaps_on_truncation_or_timeout(self):
        def preview(code, timeout=5):
            return host.run_git_show([sys.executable, '-I', '-c', code], timeout=timeout,
                                     stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.PIPE)

        output = preview("import sys; sys.stderr.buffer.write(b'x'*1000000); print('done')")
        self.assertEqual(output.stdout.strip(), b'done')
        self.assertLess(len(output.stderr), 10000)
        children = []
        start = sp.Popen
        def launch(*args, **kwargs):
            children.append(start(*args, **kwargs))
            return children[-1]

        with patch.object(host.sp, 'Popen', side_effect=launch), patch.object(host, 'LIMIT', 4096):
            big = preview("import sys,time; sys.stdout.buffer.write(b'x'*1000000); time.sleep(15)")
            self.assertEqual(len(big.stdout), 4097)
            self.assertIsNotNone(children[-1].poll())
            with self.assertRaises(sp.TimeoutExpired):
                preview('import time; time.sleep(15)', timeout=0.2)
            self.assertIsNotNone(children[-1].poll())

    def request(self, **options):
        q = dict(op='status', root=str(Path(host.__file__).parent), reportWarnings=True)
        q.update(options)
        return json.loads(host.respond(json.dumps(q), git_stream=True))

    def test_successful_status_with_warning_preserves_rows_and_legacy_list_shape(self):
        result = sp.CompletedProcess([], 0, b' M camera.c\0', b'warning: permission denied\n')
        rows = [dict(state=' M', name='camera.c', old='')]
        with patch.object(host, 'run_git_show', return_value=result):
            self.assertEqual(self.request()['data'], dict(items=rows, warning='warning: permission denied'))
            self.assertEqual(self.request(reportWarnings=False)['data'], rows)
            result.stdout = b''
            result.stderr = b'warning: unreadable folder ' + b'x' * 800
            data = self.request(trackedOnly=True)['data']
            self.assertEqual(data['items'], [])
            self.assertIn('unreadable folder', data['warning'])
            self.assertLessEqual(len(data['warning']), 500)
            self.assertTrue(data['warning'].endswith('…'))

    def test_initial_branch_in_older_git_porcelain(self):
        result = sp.CompletedProcess([], 0, b'## Initial commit on bsp/kernel\0A  file.c\0', b'')
        with patch.object(host, 'run_git_show', return_value=result):
            data = self.request(branch=True)['data']
        self.assertEqual(data['branch'], 'bsp/kernel')
        self.assertEqual(data['items'][0]['name'], 'file.c')

    def test_timeouts_name_the_operation_and_leave_writes_unconfirmed(self):
        with patch.object(host, 'run_git_show', side_effect=sp.TimeoutExpired(['git'], 45)):
            self.assertIn('检查已跟踪文件超过 45 秒', self.request(trackedOnly=True)['error'])
            self.assertIn('未跟踪文件超过 45 秒', self.request()['error'])
        with patch.object(host.sp, 'run', side_effect=sp.TimeoutExpired(['git'], 45)):
            with self.assertRaisesRegex(ValueError, '写入.*未确认'):
                host.git(Path(host.__file__).parent, 'commit', '-F', '-', message='test')

    def test_timeout_and_missing_git_never_return_a_clean_snapshot(self):
        for problem, detail in [(sp.TimeoutExpired(['git'], 45), '45 秒'),
                                (FileNotFoundError(), 'PATH')]:
            with self.subTest(problem=problem), patch.object(host, 'run_git_show', side_effect=problem):
                response = self.request()
                self.assertNotIn('data', response)
                self.assertIn(detail, response['error'])

    def test_file_history_scoped_show_and_blame(self):
        # Restoring empty GIT_CONFIG_VALUE_* on Windows can leave a child
        # with GIT_CONFIG_COUNT but missing values. Isolate Git and the helper.
        clean = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        clean.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull)
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, clean, clear=True):
            repo = Path(tmp)
            env = dict(os.environ, GIT_AUTHOR_NAME='Alice', GIT_AUTHOR_EMAIL='a@example.com',
                       GIT_COMMITTER_NAME='Alice', GIT_COMMITTER_EMAIL='a@example.com')
            sp.run(['git', 'init', '-b', 'main'], cwd=repo, check=True, capture_output=True)
            (repo / 'drv.c').write_text('int a = 1;\nint b = 2;\n', encoding='utf8')
            (repo / 'other.c').write_text('int x = 0;\n', encoding='utf8')
            sp.run(['git', 'add', '.'], cwd=repo, check=True, capture_output=True)
            sp.run(['git', 'commit', '-m', 'init driver'], cwd=repo, env=env, check=True, capture_output=True)
            (repo / 'other.c').write_text('int x = 1;\n', encoding='utf8')
            sp.run(['git', 'commit', '-am', 'touch other'], cwd=repo, env=env, check=True, capture_output=True)
            env2 = dict(env, GIT_AUTHOR_NAME='Bob', GIT_COMMITTER_NAME='Bob')
            (repo / 'drv.c').write_text('int a = 1;\nint b = 42;\n', encoding='utf8')
            sp.run(['git', 'commit', '-am', 'fix sensor b'], cwd=repo, env=env2, check=True, capture_output=True)

            hist = json.loads(host.respond(json.dumps(dict(op='history', root=str(repo), path='.', file='drv.c')), git_stream=True))['data']
            self.assertEqual(len(hist), 2)
            self.assertIn('fix sensor b', hist[0])
            self.assertIn('init driver', hist[1])

            top_hash = hist[0].split('\t')[0]
            scoped = json.loads(host.respond(json.dumps(dict(op='show', root=str(repo), path='.', commit=top_hash, file='drv.c')), git_stream=True))['data']
            self.assertIn('drv.c', scoped)
            self.assertIn('+int b = 42;', scoped)

            blame = json.loads(host.respond(json.dumps(dict(op='blame', root=str(repo), path='.', file='drv.c')), git_stream=True))['data']
            self.assertEqual(len(blame['lines']), 2)
            line1 = blame['commits'][blame['lines'][0]]
            line2 = blame['commits'][blame['lines'][1]]
            self.assertEqual(line1[1], 'Alice')
            self.assertEqual(line1[3], 'init driver')
            self.assertEqual(line2[1], 'Bob')
            self.assertEqual(line2[3], 'fix sensor b')

            (repo / 'untracked.c').write_text('int u = 0;\n', encoding='utf8')
            err = json.loads(host.respond(json.dumps(dict(op='blame', root=str(repo), path='.', file='untracked.c')), git_stream=True))
            self.assertIn('尚未提交', err['error'])
