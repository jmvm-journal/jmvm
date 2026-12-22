#!/usr/bin/env python3
"""Unpack an author's uploaded project archive (.zip or .tar.gz) safely and find the Lake project in it.

Usage: unpack_project.py ARCHIVE DEST OUT_TGZ

- refuses absolute paths, '..' components, links and device files, and archives over 500 MB unpacked or 20000 files
- the project root is the shallowest directory holding lean-toolchain; it is moved to DEST
- any .lake or .git folder is dropped
- OUT_TGZ receives a normalised tar.gz of the project root (the copy the journal keeps)
"""
import os
import shutil
import sys
import tarfile
import tempfile
import zipfile

MAX_BYTES = 500 * 1024 * 1024
MAX_FILES = 20000


def safe_name(name):
    parts = name.replace("\\", "/").split("/")
    return not (name.startswith("/") or ".." in parts or (parts and ":" in parts[0]))


def unpack(archive, tmp):
    total = count = 0
    with open(archive, "rb") as f:
        magic = f.read(4)
    if magic[:4] == b"PK\x03\x04":
        with zipfile.ZipFile(archive) as z:
            for info in z.infolist():
                if not safe_name(info.filename):
                    sys.exit("unsafe path in archive: %s" % info.filename)
                if (info.external_attr >> 16) & 0o170000 == 0o120000:
                    continue  # symbolic link: skipped
                total += info.file_size
                count += 1
                if total > MAX_BYTES or count > MAX_FILES:
                    sys.exit("archive too large when unpacked")
                z.extract(info, tmp)
    elif magic[:2] == b"\x1f\x8b":
        with tarfile.open(archive, "r:gz") as t:
            members = []
            for m in t.getmembers():
                if not safe_name(m.name):
                    sys.exit("unsafe path in archive: %s" % m.name)
                if not (m.isfile() or m.isdir()):
                    continue  # links and special files: skipped
                total += m.size
                count += 1
                if total > MAX_BYTES or count > MAX_FILES:
                    sys.exit("archive too large when unpacked")
                members.append(m)
            t.extractall(tmp, members=members, filter="data")
    else:
        sys.exit("not a zip or tar.gz archive")


MARKERS = ("lean-toolchain", "lakefile.lean", "lakefile.toml")


def find_root(tmp):
    """Shallowest directory holding a Lake marker file; failing that, the shallowest one holding .lean files."""
    best = loose = None
    for dirpath, dirs, files in os.walk(tmp):
        dirs[:] = [d for d in dirs if d not in (".lake", ".git", "__MACOSX")]
        depth = os.path.relpath(dirpath, tmp).count(os.sep)
        if any(m in files for m in MARKERS):
            if best is None or depth < best[0]:
                best = (depth, dirpath)
        elif any(n.endswith(".lean") for n in files) and (loose is None or depth < loose[0]):
            loose = (depth, dirpath)
    if best:
        return best[1]
    if loose:
        return loose[1]
    sys.exit("no Lean files found in the archive")


def main():
    archive, dest, out_tgz = sys.argv[1:4]
    tmp = tempfile.mkdtemp()
    unpack(archive, tmp)
    root = find_root(tmp)
    for junk in (".lake", ".git"):
        shutil.rmtree(os.path.join(root, junk), ignore_errors=True)
    if os.path.exists(dest):
        shutil.rmtree(dest)
    os.makedirs(os.path.dirname(os.path.abspath(dest)), exist_ok=True)
    shutil.move(root, dest)
    with tarfile.open(out_tgz, "w:gz") as t:
        for name in sorted(os.listdir(dest)):
            if name != "__MACOSX":
                t.add(os.path.join(dest, name), arcname=name)
    print("project root:", os.path.relpath(root, tmp) or ".", "->", dest)


if __name__ == "__main__":
    main()
