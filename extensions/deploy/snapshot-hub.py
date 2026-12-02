#!/usr/bin/env python3
"""Validate and snapshot a stopped Beszel Hub data directory to a new location."""

import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys


def inventory(source):
    if not source.is_dir() or not (source / "data.db").is_file():
        raise ValueError("Expected a Beszel data directory containing data.db")
    for path in sorted(source.rglob("*")):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError("Unsupported symlink or special file in data directory")
        if path.is_file() and not path.name.endswith((".db-wal", ".db-shm", ".db-journal")):
            yield path


def check(connection):
    if connection.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise ValueError("SQLite integrity check failed")
    names = {row[0] for row in connection.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    return {table: connection.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0]
            for table in ("users", "systems", "system_stats", "personal_observations", "personal_uptime_config")
            if table in names}


def snapshot(source, destination=None):
    source = source.resolve()
    files = list(inventory(source))
    if destination is not None:
        destination = destination.resolve()
        if destination.is_relative_to(source):
            raise ValueError("Choose a backup destination outside the source")
    result = {"files": len(files), "databases": {}}

    def transfer(path):
        relative = path.relative_to(source)
        target = destination / relative if destination else None
        if target is not None:
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if path.suffix == ".db":
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as connection:
                counts = check(connection)
                if target:
                    with closing(sqlite3.connect(target)) as copy:
                        connection.backup(copy)
                        copy.execute("PRAGMA journal_mode=DELETE").fetchone()
                        if check(copy) != counts:
                            raise ValueError("SQLite backup verification failed")
                    target.chmod(0o600)
            result["databases"][str(relative)] = counts
        elif target:
            shutil.copyfile(path, target)
            target.chmod(0o600)
        if target:
            with target.open("rb") as stream:
                return str(relative), hashlib.file_digest(stream, "sha256").hexdigest()
        return None

    if destination is None:
        for path in files:
            transfer(path)
        return result

    destination.mkdir(mode=0o700)
    try:
        checksums = dict(transfer(path) for path in files)
        (destination / "snapshot-sha256.json").write_text(json.dumps(checksums, indent=2) + "\n")
        (destination / "snapshot-sha256.json").chmod(0o600)
    except BaseException:
        shutil.rmtree(destination)
        raise
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path, nargs="?")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    if not args.dry_run and args.destination is None:
        parser.error("Provide a new destination or select --dry-run.")
    os.umask(0o077)
    try:
        result = snapshot(args.source, None if args.dry_run else args.destination)
    except (OSError, ValueError, sqlite3.Error):
        sys.exit("Snapshot failed. Check paths, permissions, database integrity and source availability.")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
