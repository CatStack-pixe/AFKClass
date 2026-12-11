"""Atomic writes for bridge state files."""

import json
import os
import re
import shutil
import time


ARCHIVE_ID = re.compile(r"[0-9a-f]{64}\Z")


def atomic_bytes(path, value):
    pending = path.with_suffix(".next")
    with pending.open("wb") as stream:
        stream.write(value)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(pending, path)


def atomic_json(path, value):
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                         allow_nan=False).encode("utf-8")
    atomic_bytes(path, encoded)


def prune_archives(root, *, protected, max_age, max_count, max_bytes=None):
    """Expire managed archives and trim oldest entries first. Never follow links."""
    now = time.time()
    archives = []
    parent = root.resolve()
    for folder in root.iterdir():
        if (not ARCHIVE_ID.fullmatch(folder.name) or folder.is_symlink() or
                folder.is_junction() or not folder.is_dir()):
            continue
        try:
            size = archive_size(folder) if max_bytes is not None else 0
            archives.append((folder.stat().st_mtime, folder, size))
        except FileNotFoundError:
            continue
    count = len(archives)
    total = sum(size for _, _, size in archives)
    removed = set()
    for modified, folder, size in sorted(archives):
        expired = now - modified > max_age
        over_budget = max_bytes is not None and total > max_bytes
        if not (expired or over_budget or count > max_count) or folder.name in protected:
            continue
        try:
            if folder.resolve().parent != parent:
                continue
            shutil.rmtree(folder)
        except FileNotFoundError:
            pass
        except OSError:
            continue
        removed.add(folder.name)
        total -= size
        count -= 1
    return removed


def archive_size(folder):
    total = 0
    for directory, subdirs, files in folder.walk():
        subdirs[:] = [name for name in subdirs if not (directory / name).is_junction()]
        for name in files:
            path = directory / name
            if not path.is_symlink():
                total += path.stat().st_size
    return total
