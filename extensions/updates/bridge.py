#!/usr/bin/env python3
"""Collect once, preserve the edge ingest, and report the same measurements to Beszel."""
import argparse
from contextlib import closing
import fcntl
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
from urllib.error import HTTPError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from snapshot import from_snapshot, retired


MAX_BODY = 2 * 1024 * 1024
MAX_ROWS = 250
MAX_DETAILS = 64 * 1024
OBSERVATIONS = "/api/personal/v1/updates/observations"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


opener = build_opener(NoRedirect)


def endpoint(base, path):
    uri = urlsplit(base)
    secure = uri.scheme == "https" or (
        uri.scheme == "http" and uri.hostname in {"localhost", "127.0.0.1", "::1"}
    )
    if not secure or not uri.hostname or uri.username or uri.password or uri.query or uri.fragment:
        raise ValueError("Set an HTTPS origin or a loopback HTTP address without credentials")
    return urlunsplit((uri.scheme, uri.netloc, uri.path.rstrip("/") + path, "", ""))


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def request(base, path, token, body=None):
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    call = Request(endpoint(base, path), data=body, headers=headers)
    with opener.open(call, timeout=15) as response:
        raw = response.read(MAX_BODY + 1)
        if len(raw) > MAX_BODY:
            raise ValueError("Response exceeds the size limit")
        return json.loads(raw)


def batches(rows):
    batch = []
    payload_overhead = len(encode({"version": 1, "observations": []}))
    size = payload_overhead
    for row in rows:
        if "details" in row and len(encode(row["details"])) > MAX_DETAILS:
            raise ValueError("One observation exceeds the Hub details size limit")
        encoded = encode(row)
        if len(encoded) + payload_overhead > MAX_BODY:
            raise ValueError("One observation exceeds the Hub size limit")
        if len(batch) == MAX_ROWS or size + len(encoded) + 1 > MAX_BODY:
            yield batch
            batch = []
            size = payload_overhead
        batch.append(row)
        size += len(encoded) + 1
    if batch:
        yield batch


def send_batch(base, token, batch):
    result = request(base, OBSERVATIONS, token, encode({"version": 1, "observations": batch}))
    accepted = result.get("accepted")
    if type(accepted) is not int or accepted != len(batch):
        raise ValueError("Hub acknowledgement count differs from submitted observation count")


def setup(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("The update bridge state directory must have mode 0700")


def connect(path):
    db = sqlite3.connect(path)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS inventory (
            series TEXT PRIMARY KEY,
            observation TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS outbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            checksum TEXT NOT NULL UNIQUE,
            payload TEXT NOT NULL
        );
    """)
    return db


def stage(db, rows):
    previous = [json.loads(item[0]) for item in db.execute("SELECT observation FROM inventory")]
    removed = retired(previous, rows)
    payloads = [encode(batch) for batch in batches([*rows, *removed])]
    with db:
        db.executemany(
            "INSERT OR IGNORE INTO outbox (checksum, payload) VALUES (?, ?)",
            ((sha256(payload).hexdigest(), payload) for payload in payloads),
        )
        db.executemany(
            "INSERT OR REPLACE INTO inventory VALUES (?, ?)",
            ((item["key"], encode(item)) for item in rows),
        )
        db.executemany("DELETE FROM inventory WHERE series = ?", ((item["key"],) for item in removed))


def flush(db, base, token):
    acknowledged = 0
    while item := db.execute("SELECT id, payload FROM outbox ORDER BY id LIMIT 1").fetchone():
        batch = json.loads(item[1])
        send_batch(base, token, batch)
        with db:
            db.execute("DELETE FROM outbox WHERE id = ?", (item[0],))
        acknowledged += len(batch)
    return acknowledged


def load_collector(source):
    spec = importlib.util.spec_from_file_location("source_collector", source / "collector" / "collect_and_push.py")
    collector = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(collector)
    return collector


def collect(collector, config, cache):
    raw_packages = {}
    counts = {}
    read_details = collector.beszel_details
    read_records = collector.beszel_records

    def read_and_keep_counts(name, fields, auth):
        records = read_records(name, fields, auth)
        if name == "systems":
            for record in records:
                counts[record["id"]] = (record.get("info") or {}).get("pu")
        return records

    def read_and_keep_details(name, system_id, auth, **params):
        detail = read_details(name, system_id, auth, **params)
        if name == "package-updates":
            raw_packages[system_id] = detail
        return detail

    collector.beszel_details = read_and_keep_details
    collector.beszel_records = read_and_keep_counts
    try:
        snapshot = collector.collect(config, cache)
    finally:
        collector.beszel_details = read_details
        collector.beszel_records = read_records
    for system_id, details in raw_packages.items():
        system_counts = counts.get(system_id)
        if isinstance(system_counts, list) and len(system_counts) > 1:
            details["security_count"] = system_counts[1]
    return snapshot, raw_packages


def edge_state(config, token):
    if not token:
        return None
    for url in config.get("ingest_urls", []):
        try:
            parsed = urlsplit(url)
            base = urlunsplit((parsed.scheme, parsed.netloc, "", "", ""))
            return request(base, "/personal/updates-state", token)
        except (OSError, ValueError):
            continue
    print("Edge state is temporarily unavailable", file=sys.stderr)
    return None


def execute(args):
    setup(args.state_dir)
    edge_ok = True
    hub_ok = True
    hub_base = os.environ["BESZEL_UPDATES_HUB_URL"]
    hub_token = os.environ["BESZEL_PERSONAL_UPDATES_TOKEN"]
    with (args.state_dir / "collect.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with closing(connect(args.state_dir / "bridge.sqlite3")) as db:
            if args.retry_only:
                print(f"Hub acknowledged {flush(db, hub_base, hub_token)} observations")
                return True
            if not args.source or not args.config:
                raise ValueError("Collection requires --source and --config")
            if stat.S_IMODE(args.config.stat().st_mode) & 0o077:
                raise ValueError("Collector configuration must only be readable by its owner")
            config = json.loads(args.config.read_text(encoding="utf-8"))
            collector = load_collector(args.source)
            collector.BESZEL = endpoint(os.environ.get("BESZEL_UPDATES_SOURCE_URL", hub_base), "")
            snapshot, raw_packages = collect(collector, config, args.state_dir / "upstream_cache.json")
            if not args.dry_run:
                try:
                    collector.push_to_worker(config, snapshot)
                except (OSError, ValueError, RuntimeError):
                    edge_ok = False
                    print("Edge ingest failed. Hub submission will continue.", file=sys.stderr)
            state = edge_state(config, os.environ.get("BESZEL_UPDATES_STATE_TOKEN"))
            rows = from_snapshot(snapshot, state=state, raw_packages=raw_packages)
            if args.dry_run:
                print(f"Validated {len(rows)} observations")
                return True
            stage(db, rows)
            try:
                print(f"Hub acknowledged {flush(db, hub_base, hub_token)} observations")
            except (OSError, ValueError):
                hub_ok = False
                print("Hub submission failed. Unacknowledged batches are retained.", file=sys.stderr)
            return edge_ok and hub_ok


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, help="Authorized checkout of the original updater")
    parser.add_argument("--config", type=Path, help="Existing collector configuration JSON (private)")
    parser.add_argument("--state-dir", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--retry-only", action="store_true")
    mode.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        return 0 if execute(args) else 1
    except HTTPError as error:
        print(f"Software update bridge HTTP error ({error.code})", file=sys.stderr)
    except (OSError, ValueError, KeyError, RuntimeError, sqlite3.Error, AttributeError) as error:
        # External exceptions can contain credentials, URLs and configuration paths.
        print(f"Software update bridge failed ({type(error).__name__})", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
