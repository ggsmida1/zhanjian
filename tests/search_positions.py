"""Emit real host replies and independent, one-based UTF-16 selection ranges."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from src import host


# Brackets mark the original characters that Monaco should select. Each
# matching line contributes its first hit, including repeated occurrences.
CASES = [
    ('mixed', 'needle', '开头\r\n  \t中文😀[NeEdle] needle\r🚀[NEEDLE]末尾\n中\n[Needle]'),
    ('long', 'needle', 'before\n' + 'x' * 65535 + 'İ😀[Needle]' + 'b' * 500),
    ('expanded', 'i\u0307', '🧭[İ]stanbul\n[İ]i\u0307\r\n\t[i\u0307]'),
    ('inside', '\u0307x', '🧭[İX] y\nABC[İx]'),
    ('partial', 'i', '驱动 [İ]stanbul\n😀[I]'),
    ('astral', '𐐨😀', '⚙️\t[𐐀😀] test\ntext [𐐨😀]'),
    ('sigma', 'ος', 'A [ΟΣ]!\r[Ος] test'),
    ('cjk', '中文', '😀👨‍💻 [中文]中文\r\n\t  [中文]'),
    ('spaces', ' x ', '   [ X ]\t\n\t[ x ]end'),
    ('bom', 'start', '\ufeff 😀[START] here'),
    ('wide', 'a' * 170, 'prefix [' + 'A' * 170 + '] suffix'),
]


def width(text):
    return len(text.encode('utf-16-le')) // 2


def fixture(name, term, marked):
    expected = []
    lines = (marked[1:] if marked.startswith('\ufeff') else marked).replace('\r\n', '\n').replace('\r', '\n')
    for line, row in enumerate(lines.split('\n'), 1):
        if '[' in row:
            prefix, _, rest = row.partition('[')
            selected = rest.split(']')[0]
            column = 1 + width(prefix)
            expected.append(dict(line=line, column=column, endColumn=column+width(selected),
                                 selected=selected))
    with TemporaryDirectory() as temp:
        path = name + '.c'
        (Path(temp) / path).write_bytes(marked.replace('[', '').replace(']', '').encode())
        text = host.handle(dict(op='read', root=temp, path=path))['text']
        reply = host.handle(dict(op='search', root=temp, term=term, content=True))
    assert not reply['partial'] and not reply['skipped'], name
    assert [(p, n) for p, n, _ in reply['items']] == [(path, e['line']) for e in expected], name
    return dict(id=name, term=term, text=text, reply=reply, expected=expected)


if __name__ == '__main__':
    print(json.dumps([fixture(*case) for case in CASES]))
