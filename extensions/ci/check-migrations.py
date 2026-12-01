#!/usr/bin/env python3
"""Reject migration timestamp collisions when upstream introduces a new schema change."""
import re
from pathlib import Path
import sys


def check(directory):
    seen = {}
    for path in sorted(directory.glob("*.go")):
        if match := re.match(r"^(\d+)_", path.name):
            seen.setdefault(int(match[1]), []).append(path.name)
    collisions = [", ".join(paths) for paths in seen.values() if len(paths) > 1]
    if collisions:
        sys.exit("Migration timestamp collisions:\n" + "\n".join(collisions))


if __name__ == "__main__":
    check(Path("internal/migrations"))
