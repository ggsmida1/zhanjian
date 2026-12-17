"""Create a disposable Git fixture and compare untracked-file status modes.

Run from any directory with Python 3 and Git on PATH:
    python docs/research/git-status-smoke.py
The temporary repository is removed automatically.
"""
from __future__ import annotations

import os
import subprocess
import tempfile
from pathlib import Path


def run_git(root: Path, *args: str) -> bytes:
    result = subprocess.run(
        ["git", "--no-optional-locks", *args],
        cwd=root,
        env=ENV,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )
    return result.stdout


def make_file(root: Path, name: str, contents: str) -> None:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(contents, encoding="utf-8")


def status_paths(root: Path, mode: str) -> list[tuple[bytes, bytes]]:
    tokens = run_git(
        root, "status", "--porcelain=v2", "-z", f"--untracked-files={mode}"
    ).split(b"\0")
    found: list[tuple[bytes, bytes]] = []
    i = 0
    while i < len(tokens) and tokens[i]:
        record = tokens[i]
        if record.startswith(b"1 "):
            fields = record.split(b" ", 8)
            found.append((fields[1], fields[8]))
        elif record.startswith(b"2 "):
            fields = record.split(b" ", 9)
            found.append((fields[1], fields[9]))
            i += 1  # The next NUL field contains the previous rename path.
        elif record.startswith(b"? "):
            found.append((b"?", record[2:]))
        else:
            raise AssertionError(f"Unexpected porcelain v2 record: {record!r}")
        i += 1
    return found


ENV = {
    **os.environ,
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_AUTHOR_NAME": "Fixture",
    "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
    "GIT_COMMITTER_NAME": "Fixture",
    "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
}


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="git-status-fixture-") as temp:
        root = Path(temp)
        run_git(root, "init", "-q")
        for name in ("src/old.cpp", "src/gone.cpp", "src/充电 service.kt"):
            make_file(root, name, "original\n")
        make_file(root, ".gitignore", "out/\n")
        run_git(root, "add", ".")
        run_git(root, "commit", "-q", "-m", "fixture")

        run_git(root, "mv", "src/old.cpp", "src/new name.cpp")
        make_file(root, "src/充电 service.kt", "staged\n")
        make_file(root, "src/index.kt", "new index\n")
        run_git(root, "add", ".")
        make_file(root, "src/充电 service.kt", "working\n")
        (root / "src/gone.cpp").unlink()
        make_file(root, "extra/a.log", "one\n")
        make_file(root, "extra/b.log", "two\n")
        make_file(root, "out/ignored", "ignored\n")

        expected_counts = {"no": 4, "normal": 5, "all": 6}
        observed: dict[str, list[tuple[bytes, bytes]]] = {}
        for mode, count in expected_counts.items():
            entries = status_paths(root, mode)
            assert len(entries) == count, (mode, entries)
            observed[mode] = entries
            print(f"--untracked-files={mode}: {len(entries)} entries")
            for code, path in entries:
                print(f"  {code.decode('ascii'):<2} {path.decode('utf-8')}")

        all_entries = observed["all"]
        paths = {path for _, path in all_entries}
        assert b"src/new name.cpp" in paths
        assert b"src/old.cpp" not in paths
        assert b"extra/a.log" in paths and b"extra/b.log" in paths
        assert b"out/ignored" not in paths
        chinese = next(code for code, path in all_entries if path == "src/充电 service.kt".encode())
        assert chinese == b"MM"
        assert any(code == b"?" and path == b"extra/" for code, path in observed["normal"])

        staged = run_git(root, "diff", "--cached", "--", "src/充电 service.kt")
        unstaged = run_git(root, "diff", "--", "src/充电 service.kt")
        assert b"+staged" in staged and b"+working" in unstaged
        print("Verified staged and unstaged diffs, rename paths, UTF-8 paths, and ignored files.")


if __name__ == "__main__":
    main()