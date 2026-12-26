import base64
import codecs
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import subprocess as sp
import sys
import tempfile
import time
import uuid

LIMIT = 4 * 1024 * 1024
PREVIEW_BYTES = 256 * 1024
METADATA = {'.repo', '.git'}
SKIP = METADATA | {'node_modules', 'out', 'target', '__pycache__'}
FLAGS = getattr(sp, 'CREATE_NO_WINDOW', 0)
UNDECODABLE = re.compile(r'[\udc80-\udcff]')
GIT_BATCH_SECONDS = 50
COMMIT_ID = re.compile(r'(?:[a-f0-9]{40}|[a-f0-9]{64})')


def file_version(data, meta):
    # The editor sends this opaque token back on save. An identical copy
    # installed by checkout or another editor is a different file.
    h = hashlib.sha256(f'{meta.st_dev}:{meta.st_ino}:'.encode('ascii'))
    h.update(data)
    return h.hexdigest()
