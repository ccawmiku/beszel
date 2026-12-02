#!/usr/bin/env python3
"""Export the legacy update Worker's known KV keys, using a KV read-only API token."""
import argparse
import json
import os
from pathlib import Path
import re
import sys
import tempfile
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request

from bridge import opener
from migrate import KV_KEYS


MAX_KEY_BYTES = 25 * 1024 * 1024  # Cloudflare KV's maximum value size.
CF_ORIGIN_ID = re.compile(r"^[0-9a-f]{32}$", re.IGNORECASE)


def export(account, namespace, token):
    if not CF_ORIGIN_ID.fullmatch(account) or not CF_ORIGIN_ID.fullmatch(namespace):
        raise ValueError("Cloudflare account and namespace IDs must contain 32 hex characters")
    base = f"https://api.cloudflare.com/client/v4/accounts/{account}/storage/kv/namespaces/{namespace}/values"
    result = {}
    for key in sorted(KV_KEYS):
        request = Request(f"{base}/{quote(key, safe='')}", headers={"Authorization": f"Bearer {token}"})
        try:
            with opener.open(request, timeout=30) as response:
                value = response.read(MAX_KEY_BYTES + 1)
                if len(value) > MAX_KEY_BYTES:
                    raise ValueError("KV response exceeds the maximum value size")
                result[key] = json.loads(value)
        except HTTPError as error:
            if error.code != 404:
                raise
    if not result:
        raise ValueError("No updater KV keys were found")
    return result


def save(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", prefix="export-") as handle:
        json.dump(data, handle, separators=(",", ":"), ensure_ascii=False)
        handle.flush()
        os.fsync(handle.fileno())
        os.link(handle.name, path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        account = os.environ["BESZEL_UPDATES_CF_ACCOUNT"]
        namespace = os.environ["BESZEL_UPDATES_CF_NAMESPACE"]
        data = export(account, namespace, os.environ["BESZEL_UPDATES_CF_KV_READ_TOKEN"])
        save(args.output, data)
        print(f"Exported {len(data)} known KV keys")
    except (OSError, KeyError, ValueError) as error:
        print(f"Update KV export failed ({type(error).__name__})", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
