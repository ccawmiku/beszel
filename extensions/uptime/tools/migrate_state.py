#!/usr/bin/env python3
"""Validate UptimeFlare state and import it into a local SQLite/D1-compatible snapshot."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import struct
import sys


SCHEMA = "CREATE TABLE IF NOT EXISTS uptimeflare (key TEXT PRIMARY KEY, value BLOB NOT NULL)"
JOURNAL = "uptimeflare_imports"
SEGMENT_PREFIX = "beszel:state:v1:"
MAX_STATE = 64 * 1024 * 1024


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unique_object(pairs):
    value = {}
    for key, child in pairs:
        require(key not in value, "duplicate JSON key")
        value[key] = child
    return value


def parse_json(raw):
    require(len(raw) <= MAX_STATE, "snapshot too large")
    return json.loads(raw, object_pairs_hook=unique_object)


def tables(conn):
    return {row[0] for row in conn.execute("SELECT name FROM sqlite_schema WHERE type = 'table'")}


def stored_state(conn):
    if "uptimeflare" not in tables(conn):
        return None, None
    chunks = list(conn.execute(
        "SELECT key,value FROM uptimeflare WHERE substr(key,1,?)=? ORDER BY key",
        (len(SEGMENT_PREFIX), SEGMENT_PREFIX),
    ))
    if chunks:
        for index, (key, _) in enumerate(chunks, start=1):
            require(key == SEGMENT_PREFIX + str(index).zfill(6), "missing state segment")
        return "d1-segmented-v1", b"".join(as_bytes(value) for _, value in chunks)
    row = conn.execute("SELECT value FROM uptimeflare WHERE key='state'").fetchone()
    return ("d1-state", as_bytes(row[0])) if row else (None, None)


def as_bytes(value):
    return value.encode() if isinstance(value, str) else bytes(value)


def read_source(path):
    with path.open("rb") as file:
        header = file.read(16)
    if header == b"SQLite format 3\x00":
        with sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True) as conn:
            require(conn.execute("PRAGMA quick_check").fetchone()[0] == "ok", "SQLite integrity check failed")
            kind, raw = stored_state(conn)
            require(kind is not None, "UptimeFlare state row not found")
            return kind, parse_json(raw)
    require(path.stat().st_size <= MAX_STATE, "snapshot too large")
    content = path.read_bytes()
    if content.lstrip().startswith(b"{"):
        value = parse_json(content)
        # Cloudflare bulk/get result, plain KV export, or directly exported state document.
        if "result" in value:
            value = value.get("result", {}).get("values", {})
        if "state" in value:
            value = value["state"]
        return "kv-json", parse_json(value) if isinstance(value, str) else value
    with sqlite3.connect(":memory:") as conn:
        def authorize(action, arg1, _arg2, _db, _trigger):
            if action in {sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH}:
                return sqlite3.SQLITE_DENY
            if action == sqlite3.SQLITE_PRAGMA and arg1 not in {"foreign_keys", "defer_foreign_keys"}:
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        conn.set_authorizer(authorize)
        conn.executescript(content.decode())
        kind, raw = stored_state(conn)
        require(kind is not None, "D1 SQL export has no UptimeFlare state row")
        return kind, parse_json(raw)


def nonnegative(value, limit=0xffffffff):
    return type(value) is int and 0 <= value <= limit


def validate_incident(record):
    starts = record["start"]
    end = record.get("end")
    errors = record["error"]
    require(isinstance(starts, list) and len(starts) > 0 and all(map(nonnegative, starts)),
            "invalid incident timestamps")
    require(starts == sorted(starts), "unordered incident timestamps")
    require(end is None or nonnegative(end) and end >= starts[-1], "invalid incident end")
    require(isinstance(errors, list) and len(starts) == len(errors) and all(isinstance(x, str) for x in errors),
            "incident reasons and timestamps differ")
    return starts, end, errors


def compact_latency(records):
    fields = {"time": [], "ping": [], "loc": {"c": [], "v": []}}
    for record in records:
        time, ping, loc = record["time"], record["ping"], record["loc"]
        require(nonnegative(time) and nonnegative(ping, 0xffff) and isinstance(loc, str),
                "invalid legacy latency record")
        fields["time"].append(struct.pack("<I", time).hex())
        fields["ping"].append(struct.pack("<H", ping).hex())
        if fields["loc"]["v"] and fields["loc"]["v"][-1] == loc:
            fields["loc"]["c"][-1] += 1
        else:
            fields["loc"]["c"].append(1)
            fields["loc"]["v"].append(loc)
    return {**fields, "time": "".join(fields["time"]), "ping": "".join(fields["ping"])}


def latency_count(record):
    hex_time, hex_ping = record["time"], record["ping"]
    require(isinstance(hex_time, str) and len(hex_time) % 8 == 0 and re.fullmatch(r"[a-fA-F0-9]*", hex_time), "invalid latency timestamp hex")
    require(isinstance(hex_ping, str) and len(hex_ping) % 4 == 0 and re.fullmatch(r"[a-fA-F0-9]*", hex_ping), "invalid latency ping hex")
    times = [time for time, in struct.iter_unpack("<I", bytes.fromhex(hex_time))]
    require(times == sorted(times), "unordered latency timestamps")
    runs, locs = record["loc"]["c"], record["loc"]["v"]
    require(isinstance(runs, list) and isinstance(locs, list) and len(runs) == len(locs)
            and all(nonnegative(count) and count > 0 for count in runs)
            and all(isinstance(loc, str) for loc in locs), "invalid location run lengths")
    require(len(hex_ping) // 4 == len(times) == sum(runs), "latency data lengths differ")
    return len(times)


def normalize(kind, source):
    base = ("lastUpdate", "overallUp", "overallDown")
    require(isinstance(source, dict) and all(nonnegative(source.get(key)) for key in base),
            "invalid state metadata")
    ids = set(source["incident"]) | set(source["latency"])
    counts = {"monitors": len(ids), "incidentRecords": 0, "incidents": 0, "latencySamples": 0}
    columnar_types = {isinstance(value, dict) for category in ("incident", "latency") for value in source[category].values()}
    require(len(columnar_types) <= 1, "mixed compact and legacy records")
    compacted = columnar_types != {False}
    if kind.startswith("d1"):
        require(compacted, "unrecognized D1 state layout")
    outcome = {key: source[key] for key in base} | {"incident": {}, "latency": {}}
    for monitor_id, entries in source["incident"].items():
        if compacted:
            columns = entries
            require(len(columns["start"]) == len(columns["end"]) == len(columns["error"]), "incident columns differ")
            entries = [dict(start=start, end=end, error=error) for start, end, error in
                       zip(columns["start"], columns["end"], columns["error"])]
        records = [validate_incident(record) for record in entries]
        previous_end = 0
        for starts, end, errors in records:
            require(previous_end is not None and starts[0] >= previous_end, "overlapping or unordered incidents")
            previous_end = end
            counts["incidents"] += errors[0] != "dummy"
        counts["incidentRecords"] += len(records)
        outcome["incident"][monitor_id] = {
            "start": [row[0] for row in records], "end": [row[1] for row in records], "error": [row[2] for row in records],
        }
    for monitor_id, entries in source["latency"].items():
        record = entries if compacted else compact_latency(entries)
        counts["latencySamples"] += latency_count(record)
        outcome["latency"][monitor_id] = record
    return outcome, counts, kind if kind.startswith("d1") else "kv-compacted" if compacted else "kv-legacy"


def encoded(state):
    return json.dumps(state, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode()


def digest(state):
    return hashlib.sha256(encoded(state)).hexdigest()


def archive_destination(conn, backup_path):
    with secure_file(backup_path) as backup_file:
        backup_file.close()
        with sqlite3.connect(backup_path) as backup:
            conn.backup(backup)
            require(backup.execute("PRAGMA quick_check").fetchone()[0] == "ok", "backup integrity check failed")


def secure_file(path):
    return os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb")


def state_segments(state, max_bytes=128_000):
    raw = encoded(state)
    index = 1
    offset = 0
    while offset < len(raw):
        end = min(offset + max_bytes, len(raw))
        while end < len(raw) and raw[end] & 0xc0 == 0x80:
            end -= 1
        yield SEGMENT_PREFIX + str(index).zfill(6), raw[offset:end].decode()
        offset = end
        index += 1


def current_hash(conn):
    kind, raw = stored_state(conn)
    return digest(normalize(kind, parse_json(raw))[0]) if raw is not None else None


def local_import(destination, state, backup):
    if not destination.exists():
        secure_file(destination).close()
    with sqlite3.connect(destination) as conn:
        incoming = digest(state)
        existing = current_hash(conn)
        if incoming == existing:
            return "already-imported"
        require(existing is None or backup, "destination contains different state; pass --backup for replacement")
        if backup:
            archive_destination(conn, backup)
        conn.execute("BEGIN IMMEDIATE")
        require(existing == current_hash(conn), "destination changed during backup")
        conn.execute(SCHEMA)
        conn.execute(f"CREATE TABLE IF NOT EXISTS {JOURNAL} (sha256 TEXT PRIMARY KEY, imported_at TEXT NOT NULL)")
        conn.execute("DELETE FROM uptimeflare WHERE substr(key,1,?)=?", (len(SEGMENT_PREFIX), SEGMENT_PREFIX))
        conn.executemany("INSERT INTO uptimeflare(key,value) VALUES (?,?)", state_segments(state))
        conn.execute(f"INSERT OR REPLACE INTO {JOURNAL} VALUES (?,datetime('now'))", (incoming,))
        require(current_hash(conn) == incoming, "written state failed verification")
        return "imported"


def d1_sql(path, state):
    def quote(value):
        return "CAST(X'" + value.encode().hex() + "' AS TEXT)"

    with secure_file(path) as handle:
        lines = [SCHEMA + ";"]
        # Insert only when uninitialized; repeated imports are safe, current data wins.
        lines.append("CREATE TABLE IF NOT EXISTS beszel_uptime_restore_guard (id INTEGER PRIMARY KEY CHECK(id=1));")
        lines.append("DELETE FROM beszel_uptime_restore_guard;")
        lines.append("INSERT INTO beszel_uptime_restore_guard SELECT 1 WHERE NOT EXISTS "
                     "(SELECT 1 FROM uptimeflare WHERE key='state' OR key LIKE 'beszel:state:v1:%');")
        for key, value in state_segments(state, 45_000):
            lines.append(f"INSERT INTO uptimeflare(key,value) SELECT {quote(key)},{quote(value)} "
                         "WHERE EXISTS (SELECT 1 FROM beszel_uptime_restore_guard WHERE id=1);")
        lines.append("DROP TABLE beszel_uptime_restore_guard;")
        handle.write(("\n".join(lines) + "\n").encode())


def rollback(destination, backup, applied_sha):
    with sqlite3.connect(backup.resolve().as_uri() + "?mode=ro", uri=True) as saved, sqlite3.connect(destination) as conn:
        require(saved.execute("PRAGMA quick_check").fetchone()[0] == "ok", "backup integrity check failed")
        require(current_hash(conn) == applied_sha, "destination has changed since migration")
        conn.execute("BEGIN IMMEDIATE")
        require(current_hash(conn) == applied_sha, "destination changed during rollback")
        conn.execute("DELETE FROM uptimeflare WHERE key='state' OR substr(key,1,?)=?",
                     (len(SEGMENT_PREFIX), SEGMENT_PREFIX))
        if "uptimeflare" in tables(saved):
            rows = saved.execute("SELECT key,value FROM uptimeflare WHERE key='state' OR substr(key,1,?)=?",
                                 (len(SEGMENT_PREFIX), SEGMENT_PREFIX))
            conn.executemany("INSERT INTO uptimeflare(key,value) VALUES (?,?)", rows)
        if JOURNAL in tables(conn):
            conn.execute(f"DELETE FROM {JOURNAL} WHERE sha256=?", (applied_sha,))
        require(current_hash(conn) == current_hash(saved), "rollback verification failed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    command = parser.add_subparsers(dest="command", required=True)
    inspect = command.add_parser("inspect")
    inspect.add_argument("source", type=Path)
    migrate = command.add_parser("import")
    migrate.add_argument("source", type=Path)
    migrate.add_argument("destination", type=Path)
    migrate.add_argument("--backup", type=Path)
    migrate.add_argument("--dry-run", action="store_true")
    sql = command.add_parser("d1-sql")
    sql.add_argument("source", type=Path)
    sql.add_argument("destination", type=Path)
    undo = command.add_parser("rollback")
    undo.add_argument("destination", type=Path)
    undo.add_argument("backup", type=Path)
    undo.add_argument("--applied-sha", required=True)
    args = parser.parse_args()
    try:
        if args.command == "rollback":
            rollback(args.destination, args.backup, args.applied_sha)
            print(json.dumps({"status": "rolled-back"}))
            return
        state, counts, shape = normalize(*read_source(args.source))
        info = {"sourceFormat": shape, **counts, "sha256": digest(state), "status": "validated"}
        if args.command == "import":
            require(args.source.resolve() != args.destination.resolve(), "source and destination must differ")
            if args.dry_run:
                if args.destination.exists():
                    with sqlite3.connect(args.destination.resolve().as_uri() + "?mode=ro", uri=True) as conn:
                        existing = current_hash(conn)
                        info["destination"] = "empty" if existing is None else "identical" if existing == info["sha256"] else "different"
                        require(existing in (None, info["sha256"]) or args.backup, "replacement would require --backup")
            else:
                print("Validated source, opening destination", file=sys.stderr)
                info["status"] = local_import(args.destination, state, args.backup)
        elif args.command == "d1-sql":
            d1_sql(args.destination, state)
            info["status"] = "d1-sql-written"
        print(json.dumps(info))
    except (ValueError, TypeError, KeyError, OverflowError, OSError, sqlite3.Error) as err:
        # Parser errors may embed contents of a private backup. Use sanitized diagnostics for those cases.
        message = str(err) if type(err) is ValueError else type(err).__name__
        print("UptimeFlare migration failed: " + message, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
