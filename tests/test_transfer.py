import hashlib
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from src import transfer as tr


class TransferTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.local = self.root / "local"
        self.remote = self.root / "remote"
        self.local.mkdir()
        self.remote.mkdir()

    def copy(self, path, dest, upload=True, policy="skip", **opts):
        q = dict(upload=upload, source=str(path), dest=str(dest), policy=policy,
                 name=path.name, **opts)
        args = [sys.executable, "-S", "-I", "-B", "-u", tr.__file__, "peer"]
        with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as peer:
            tr.send(peer.stdin, q)
            try:
                result = tr.exchange(q, True, peer.stdout, peer.stdin, lambda *a, **k: None)
                self.assertEqual(0, peer.wait(timeout=5))
                return result
            finally:
                if peer.poll() is None:
                    peer.terminate()

    def test_recursive_both_ways(self):
        folder = self.local / "构建 1"
        (folder / "empty").mkdir(parents=True)
        (folder / "blank").touch()
        data = os.urandom(5 * 1024 * 1024 + 7)
        (folder / "boot.img").write_bytes(data)
        result = self.copy(folder, self.remote)
        self.assertEqual(result["copied"], 2)
        self.assertEqual(result["verified"], 2)
        self.assertNotIn("sha256", result)
        self.assertEqual(result["total"], len(data))
        self.assertTrue((self.remote / folder.name / "empty").is_dir())
        download = self.copy(self.remote / folder.name, self.local, False, "rename")
        self.assertEqual((Path(download["path"]) / "boot.img").read_bytes(), data)
        self.assertEqual(tr.listing(str(self.local))["items"][1][0], "构建 1 (1)")
        single = self.copy(folder / "boot.img", self.remote, True, "overwrite")
        self.assertEqual(single["verified"], 1)
        self.assertEqual(single["sha256"], hashlib.sha256(data).hexdigest())

    def test_conflicts(self):
        src, dst = self.local / "item.txt", self.remote / "item.txt"
        src.write_bytes(b"new")
        dst.write_bytes(b"original")
        self.assertEqual(self.copy(src, self.remote)["skipped"], 1)
        self.assertEqual(dst.read_bytes(), b"original")
        self.copy(src, self.remote, policy="rename")
        self.assertEqual((self.remote / "item (1).txt").read_bytes(), b"new")
        self.copy(src, self.remote, policy="overwrite")
        self.assertEqual(dst.read_bytes(), b"new")
        self.assertFalse(list(self.remote.glob("*.part")))

    def interrupt(self, path, dest, prefix, token="same"):
        stream = io.BytesIO()
        tr.send(stream, dict(total=path.stat().st_size, skipped=0))
        tr.send(stream, dict(kind="file", parts=[path.name], size=path.stat().st_size))
        stream.write(prefix)
        stream.seek(0)
        with self.assertRaises(EOFError):
            tr.receive(str(dest), path.name, "overwrite", stream, io.BytesIO(),
                       lambda *a, **kw: None, token)

    def test_resume_both_directions_validates_prefix_and_preserves_target(self):
        for upload in [False, True]:
            src, dest = (self.local, self.remote) if upload else (self.remote, self.local)
            path = src / ("upload.img" if upload else "download.img")
            data = os.urandom(3 * tr.BLOCK + 31)
            path.write_bytes(data)
            target = dest / path.name
            target.write_bytes(b"previous")
            prefix = data[:tr.BLOCK + 7]
            self.interrupt(path, dest, prefix)
            self.assertEqual(target.read_bytes(), b"previous")
            self.assertFalse(any(row[0].endswith(".part") for row in tr.listing(str(dest))["items"]))
            result = self.copy(path, dest, upload, "overwrite", resumeKey="same")
            self.assertEqual(result["resumed"], len(prefix))
            self.assertEqual(target.read_bytes(), data)
            self.assertFalse(list(dest.glob("*.part")))

    def test_rebuilt_firmware_restarts_on_mismatch(self):
        path = self.remote / "new.img"
        path.write_bytes(b"a" * (tr.BLOCK + 19))
        self.interrupt(path, self.local, b"a" * tr.BLOCK)
        path.write_bytes(b"b" * (tr.BLOCK + 19))
        result = self.copy(path, self.local, False, resumeKey="same")
        self.assertEqual(result["resumed"], 0)
        self.assertEqual((self.local / path.name).read_bytes(), path.read_bytes())

    def test_incomplete_checkpoint_does_not_accept_hardlinks(self):
        token = "9" * 64
        original = self.local / "keep"
        original.write_bytes(b"keep")
        os.link(original, self.local / (".wb-resume-" + token + ".part"))
        with self.assertRaises(ValueError):
            tr.partial_file(str(self.local / "out"), token)
        self.assertEqual(original.read_bytes(), b"keep")

    def test_transmit_does_not_send_a_same_size_replacement(self):
        source = self.local / "firmware.img"
        replacement = self.local / "other.img"
        for stage in ("listed", "negotiating"):
            with self.subTest(stage=stage):
                source.write_bytes(b"expected")
                replacement.write_bytes(b"switched")
                stamp = source.stat().st_mtime_ns
                os.utime(replacement, ns=(stamp, stamp))
                wire = io.BytesIO()

                def tick(*args, **kwargs):
                    if stage == "listed" and "total" in kwargs:
                        os.replace(replacement, source)

                def reply(_):
                    if stage == "negotiating" and replacement.exists():
                        os.replace(replacement, source)
                    return dict(skip=False, result={})

                with patch.object(tr, "read", reply), self.assertRaisesRegex(ValueError, "源文件已变化"):
                    tr.transmit(str(source), io.BytesIO(), wire, tick)
                self.assertNotIn(b"switched", wire.getvalue())

    def test_build_file_must_still_match_the_selected_size(self):
        path = self.remote / "firmware.img"
        path.write_bytes(b"boot")
        with self.assertRaisesRegex(ValueError, "编译输出"):
            self.copy(path, self.local, False, buildSize=5)
        self.assertFalse((self.local / path.name).exists())
        self.assertEqual(self.copy(path, self.local, False, buildSize=4)["copied"], 1)

    def test_overwrite_cannot_clobber_an_earlier_entry_from_the_same_transfer(self):
        def wire(second):
            stream = io.BytesIO()
            tr.send(stream, dict(total=6, skipped=0))
            tr.send(stream, dict(kind="dir", parts=["out"], size=0))
            for name, payload in [("A.mk", b"one"), (second, b"two")]:
                tr.send(stream, dict(kind="file", parts=["out", name], size=3))
                stream.write(payload)
                tr.send(stream, dict(sha256=hashlib.sha256(payload).hexdigest()))
            tr.send(stream, dict(end=True))
            stream.seek(0)
            return stream

        target = self.local / "out" / "A.mk"
        for name in (["A.mk", "a.mk"] if os.name == "nt" else ["A.mk"]):
            with self.subTest(name=name):
                with self.assertRaisesRegex(ValueError, "目标重名"):
                    tr.receive(str(self.local), "out", "overwrite", wire(name),
                               io.BytesIO(), lambda *a, **kw: None)
                self.assertEqual(target.read_bytes(), b"one")
        result = tr.receive(str(self.remote), "out", "rename", wire("A.mk"),
                            io.BytesIO(), lambda *a, **kw: None)
        self.assertEqual(result["verified"], 2)
        self.assertEqual((self.remote / "out" / "A (1).mk").read_bytes(), b"two")

    def test_directory_merge_keeps_unrelated_and_skips_existing(self):
        for folder in [self.local, self.remote]:
            (folder / "out").mkdir()
            (folder / "out" / "old").write_bytes(folder.name.encode())
        (self.remote / "out" / "new").touch()
        (self.local / "out" / "keep").touch()
        result = self.copy(self.remote / "out", self.local, False)
        self.assertEqual((result["skipped"], result["copied"]), (1, 1))
        self.assertEqual((self.local / "out" / "old").read_bytes(), b"local")
        self.assertTrue((self.local / "out" / "keep").exists())
        self.assertTrue((self.local / "out" / "new").exists())

    def test_reject_truncated_or_corrupt_and_keep_original(self):
        dst = self.local / "item"
        dst.write_bytes(b"original")
        for data in [b"a", b'abc{"sha256":"bad"}\n']:
            with self.assertRaises((ValueError, EOFError)):
                tr.receive_file(io.BytesIO(data), str(dst), 3, "overwrite", lambda *a: None)
            self.assertEqual(dst.read_bytes(), b"original")
            self.assertEqual(list(self.local.iterdir()), [dst])

    def test_overwrite_preserves_concurrent_destination_changes(self):
        payload = b"firmware"
        for change in ("created", "edited", "replaced", "deleted"):
            dst = self.local / (change + ".img")
            if change != "created":
                dst.write_bytes(b"old")

            def finish_transfer(_):
                if change == "deleted":
                    dst.unlink()
                elif change == "replaced":
                    other = self.local / "new.img"
                    other.write_bytes(b"new")
                    stamp = dst.stat().st_mtime_ns
                    os.utime(other, ns=(stamp, stamp))
                    os.replace(other, dst)
                else:
                    dst.write_bytes(b"external change")
                return dict(sha256=hashlib.sha256(payload).hexdigest())

            with self.subTest(change=change), patch.object(tr, "read", finish_transfer):
                with self.assertRaisesRegex(ValueError, "目标文件已变化"):
                    tr.receive_file(io.BytesIO(payload), str(dst), len(payload), "overwrite",
                                    lambda *a: None)
                if change == "deleted":
                    self.assertFalse(dst.exists())
                else:
                    self.assertEqual(dst.read_bytes(), b"new" if change == "replaced" else b"external change")
                self.assertFalse(list(self.local.glob("*.part")))

    def test_cache_mutation_while_waiting_for_digest_preserves_destination(self):
        dst = self.local / "boot.img"
        dst.write_bytes(b"original")
        data = b"verified bytes"

        def change_checkpoint(_stream):
            part, = self.local.glob("*.part")
            with part.open("ab") as f:
                f.write(b"extra")
            return dict(sha256=hashlib.sha256(data).hexdigest())

        for token in (None, "a" * 64):
            with self.subTest(resumable=bool(token)), patch.object(tr, "read", change_checkpoint):
                with self.assertRaisesRegex(ValueError, "缓存文件已变化"):
                    tr.receive_file(io.BytesIO(data), str(dst), len(data), "overwrite",
                                    lambda *a: None, io.BytesIO(), token)
                self.assertEqual(dst.read_bytes(), b"original")

    def test_verified_bytes_must_match_the_checkpoint_even_if_metadata_matches(self):
        dst = self.local / "boot.img"
        dst.write_bytes(b"original")
        payload = b"prefix-body"
        token = "b" * 64
        checkpoint = self.local / (".wb-resume-" + token + ".part")

        def reply(_):
            nonlocal negotiating
            if negotiating:
                negotiating = False
                return dict(resume=True)
            part, = self.local.glob("*.part")
            before = part.stat()
            with part.open("r+b") as f:
                f.seek(1)  # Leave the Windows lock byte untouched.
                f.write(b"X")
            os.utime(part, ns=(before.st_atime_ns, before.st_mtime_ns))
            self.assertEqual(part.stat().st_size, len(payload))
            self.assertEqual(part.stat().st_mtime_ns, before.st_mtime_ns)
            return dict(sha256=hashlib.sha256(payload).hexdigest())

        for offset in (0, len(b"prefix"), len(payload)):
            negotiating = bool(offset)
            if offset:
                checkpoint.write_bytes(payload[:offset])
            wire = io.BytesIO(payload[offset:])
            with self.subTest(offset=offset), patch.object(tr, "read", reply):
                with self.assertRaisesRegex(ValueError, "校验失败|缓存文件已变化"):
                    tr.receive_file(wire, str(dst), len(payload), "overwrite",
                                    lambda *a, **kw: None, io.BytesIO(), token if offset else None)
                self.assertEqual(dst.read_bytes(), b"original")
                self.assertFalse(list(self.local.glob("*.part")))

    def test_windows_console_device_names_are_never_destinations(self):
        with patch.object(tr.os, "name", "nt"):
            for name in ("CONIN$", "conout$.txt", "ConIn$ .log"):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    tr.component(name)
            self.assertEqual(tr.component("conout.log"), "conout.log")

    def test_path_confinement(self):
        for name in ("..", "../x", "a\\b", "/root", "x\0z"):
            with self.assertRaises(ValueError):
                tr.component(name)
        for name in ("C:foo", "NUL.txt", "a:stream", "con ", "a."):
            with patch.object(tr.os, "name", "nt"), self.assertRaises(ValueError):
                tr.component(name)
        for parts in [["alien"], ["item", "..", "oops"], ["item", "bad"]]:
            inp = io.BytesIO()
            tr.send(inp, dict(total=0, skipped=0))
            tr.send(inp, dict(parts=parts, kind="dir", size=0))
            inp.seek(0)
            with self.assertRaises(ValueError):
                tr.receive(str(self.local), "item", "overwrite", inp, io.BytesIO(), lambda **kw: None)
        self.assertEqual(list(self.local.iterdir()), [])

    def test_windows_readonly_overwrite_cleans_up_on_corrupt_stream(self):
        dst = self.local / "readonly.bin"
        dst.write_bytes(b"keep")
        os.chmod(dst, 0o444)
        try:
            with self.assertRaises(ValueError):
                tr.receive_file(io.BytesIO(b'abc{"sha256":"bad"}\n'), str(dst), 3, "overwrite", lambda *a: None)
            self.assertEqual(dst.read_bytes(), b"keep")
            self.assertEqual(list(self.local.iterdir()), [dst])
        finally:
            os.chmod(dst, 0o666)
