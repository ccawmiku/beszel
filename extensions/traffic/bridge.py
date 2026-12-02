#!/usr/bin/env python3
"""Send VPS-Audit aggregates to Beszel Personal or check a legacy SQLite database."""
import argparse
from collections import Counter
from contextlib import ExitStack
import itertools
import json
import os
from pathlib import Path
import re
import shlex
import sqlite3
import sys
import tempfile
import time

from audit_db import BUCKET, align, inspect_schema, integrity_check, observation, observations, read_database, utc
from catalog import collector_catalog, country_code, read_catalog, read_geoip
from transport import (
    MAX_BATCH, checkpoint, encode, file_digest, fsync_parent, normalize_url, private_write, request_json, send_batch,
)

COLLECTOR_VARIABLES = {
    "BUCKET_DAYS", "DB", "FLUSH_INTERVAL_SECS", "GEOIP_DB", "IDLE_TIMEOUT_SECS", "IFACE", "INBOUND_PORT",
    "INSTANCE_NAME", "LISTEN", "LOCAL_IP", "MAX_ACTIVE_FLOWS", "MAX_FLOW_PREFIX", "MAX_GLOBAL_PENDING",
    "PENDING_TIMEOUT_SECS", "RCVBUF_BYTES", "RECENT_HOURS", "WEB_ONLY",
}
COUNTERS = ("txBytes", "rxBytes", "connections", "uploadBytes", "downloadBytes")
HOUR = 3600


def database_copy(source, destination):
    with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".audit-backup-", delete=False) as temporary:
        working_path = Path(temporary.name)
    try:
        with read_database(source) as original:
            original.execute("BEGIN")
            inspect_schema(original)
            integrity_check(original)
            with ExitStack() as stack:
                clone = sqlite3.connect(working_path)
                stack.callback(clone.close)
                original.backup(clone)
                clone.execute("PRAGMA journal_mode = DELETE")
                inspect_schema(clone)
                integrity_check(clone)
        with working_path.open("rb") as stream:
            os.fsync(stream.fileno())
        os.link(working_path, destination)
        fsync_parent(destination)
    finally:
        working_path.unlink(missing_ok=True)


def extract_collector_config(path):
    assignments = {}
    for line in path.read_text().splitlines():
        # Preserve quoting and whitespace so systemd still applies the same values.
        key, sep, value = line.strip().partition("=")
        if not sep or not key.strip().startswith("VLESS_AUDIT_"):
            continue
        name = key.strip().removeprefix("VLESS_AUDIT_")
        if name in COLLECTOR_VARIABLES:
            try:
                shlex.split(value, comments=False)
            except ValueError:
                raise ValueError("Multiline VPS-Audit environment values must be migrated manually") from None
            assignments[name] = value
    return "".join(f"VLESS_AUDIT_{name}={value}\n" for name, value in assignments.items()).encode("utf-8")


def summarize(rows):
    counts, totals, missing = Counter(), Counter(), Counter()
    min_ts, max_ts = None, None
    for row in rows:
        kind = row["details"]["kind"]
        counts[kind] += 1
        when = row["observedAt"]
        min_ts = min(min_ts or when, when)
        max_ts = max(max_ts or when, when)
        for field in COUNTERS:
            if field in row["details"]:
                value = row["details"][field]
                if value is None:
                    missing[f"{kind}.{field}"] += 1
                else:
                    totals[f"{kind}.{field}"] += value
    return {"observations": sum(counts.values()), "rows": dict(counts), "totals": dict(totals),
            "missing": dict(missing), "firstObservedAt": min_ts, "lastObservedAt": max_ts}


def body_rows(args, db, schema, start, end, profile):
    return observations(db, schema, args.system_id, start, end, **profile)


def chunks(rows):
    iterator = iter(rows)
    while batch := list(itertools.islice(iterator, MAX_BATCH)):
        yield batch


def upload_progress(hub, token, rows, prior, progress):
    sent = prior
    for batch in chunks(rows):
        send_batch(hub, token, batch)
        sent += len(batch)
        progress(sent)
    return sent


def profile_for(args, stack):
    profile = {"include_subdomains": args.include_subdomains, "sources": args.sources}
    scope = {"includeSubdomains": args.include_subdomains, "sources": args.sources}
    if args.sources == "pseudonym":
        if args.pseudonym_key_file is None:
            raise ValueError("--pseudonym-key-file is required in pseudonym mode")
        key = args.pseudonym_key_file.read_bytes().rstrip(b"\r\n")
        if len(key) < 32:
            raise ValueError("A pseudonym key of at least 32 bytes is required")
        profile["pseudonym_key"] = key
        scope["pseudonymKeyDigest"] = file_digest(args.pseudonym_key_file)
    if args.geoip:
        if args.sources == "off":
            raise ValueError("The GeoIP database requires source export")
        geo = stack.enter_context(read_geoip(args.geoip))
        profile["locate"] = lambda address: country_code(geo, address)
        scope["geoipDigest"] = file_digest(args.geoip)
    if args.catalog:
        profile["classify"] = read_catalog(args.catalog)
        scope["catalogDigest"] = file_digest(args.catalog)
    return profile, scope


def read_token():
    path = os.getenv("BESZEL_PERSONAL_TRAFFIC_TOKEN_FILE")
    value = Path(path).read_text().strip() if path else os.getenv("BESZEL_PERSONAL_TRAFFIC_TOKEN", "")
    if not re.fullmatch(r"[!-~]{32,4096}", value):
        raise ValueError("Set BESZEL_PERSONAL_TRAFFIC_TOKEN_FILE or BESZEL_PERSONAL_TRAFFIC_TOKEN")
    return value


def perform_migration(args, profile, scope, cutoff):
    end = args.until if args.until is not None else cutoff + BUCKET
    start = args.start or 0
    if end <= start or end > cutoff + BUCKET:
        raise ValueError("Migration time range must end after its start and at or before the current bucket ends")
    if not args.dry_run:
        if not args.state or not args.hub or not args.system_id:
            raise ValueError("Migration needs --hub, --system-id and --state")
        args.hub = normalize_url(args.hub)
        assert_snapshot_file(args.db)

    with read_database(args.db, immutable=not args.dry_run) as db:
        db.execute("BEGIN")
        integrity_check(db)
        schema = inspect_schema(db)
        make_rows = lambda: body_rows(args, db, schema, start, end, profile)
        plan = {"schema": schema, **summarize(make_rows())}
        print(json.dumps(plan, sort_keys=True), flush=True)
        if args.dry_run:
            return

        scope.update({"backupDigest": file_digest(args.db), "from": start, "until": args.until, "hub": args.hub})
        with checkpoint(args.state, scope) as (state, save):
            offset = state.get("acknowledged", 0)
            if type(offset) is not int or not 0 <= offset <= plan["observations"]:
                raise ValueError("Invalid migration checkpoint offset")
            if offset == plan["observations"]:
                print(f"Verified {offset} observations", flush=True)
                return

            def mark_progress(value):
                state["acknowledged"] = value
                save()
                print(f"Acknowledged {value}/{plan['observations']} observations", flush=True)

            sent = upload_progress(args.hub, read_token(), itertools.islice(make_rows(), offset, None), offset, mark_progress)
            if sent != plan["observations"]:
                raise ValueError("Acknowledged row count differs from migration plan")


def assert_snapshot_file(path):
    path = path.resolve()
    for ending in ("-wal", "-journal"):
        sidecar = path.with_name(path.name + ending)
        if sidecar.exists() and sidecar.stat().st_size:
            raise ValueError("Create a standalone SQLite snapshot before migration")
    with read_database(path, immutable=True) as db:
        # A private rollback-capable backup must not depend on live WAL state.
        with path.open("rb") as raw_header:
            raw_header.seek(18)
            if raw_header.read(2) != b"\x01\x01":
                raise ValueError("Create a standalone SQLite snapshot before migration")
        inspect_schema(db)


def collector_heartbeat(args, schema, now):
    detail = {"collectorSchema": schema, "bucketSeconds": BUCKET,
              "sourceMode": args.sources, "subdomains": args.include_subdomains}
    status = "unknown"
    if args.collector_url:
        try:
            result = request_json(args.collector_url + "/api/status")
            if not isinstance(result, dict) or type(result.get("running")) is not bool or type(result.get("web_only")) is not bool:
                raise ValueError("Unexpected collector status response")
            status = "paused" if result["web_only"] else ("ok" if result["running"] else "offline")
            last_flush = result.get("last_flush_at")
            detail["lastFlushAt"] = utc(last_flush) if type(last_flush) is int and 0 <= last_flush <= now else None
            for source_field, field in (
                ("socket_drops_total", "socketDrops"), ("flow_limit_drops", "flowLimitDrops"),
                ("source_limit_drops", "sourceLimitDrops"), ("pending_budget_drops", "pendingBudgetDrops"),
            ):
                value = result.get(source_field)
                if type(value) is int and value >= 0:
                    detail[field] = value
        except ValueError:
            status = "unavailable"
    return observation("collector", ("vps-audit",), args.system_id, align(now), "VPS-Audit", detail, status)


def live_sync(args, profile, scope, cutoff, now):
    if not args.hub or not args.system_id:
        raise ValueError("Live sync needs --hub and --system-id")
    args.hub = normalize_url(args.hub)
    scope.update({"hub": args.hub, "sourcePath": str(args.db.resolve()), "from": args.start})
    if args.collector_url:
        args.collector_url = normalize_url(args.collector_url, loopback_only=True)
    token = read_token()

    with checkpoint(args.state, scope) as (state, save):
        previous = state.get("watermark", args.start if args.start is not None else max(0, cutoff - args.replay))
        if type(previous) is not int or previous < 0 or align(previous) != previous:
            raise ValueError("Invalid live traffic checkpoint")
        if previous > cutoff:
            return

        start = max(args.start or 0, previous - args.replay)
        for lower in range(start, cutoff, HOUR):
            upper = min(lower + HOUR, cutoff)
            # Release the WAL read transaction before making any network requests.
            with tempfile.TemporaryFile() as spool:
                with read_database(args.db) as db:
                    db.execute("BEGIN")
                    schema = inspect_schema(db)
                    for row in body_rows(args, db, schema, lower, upper, profile):
                        spool.write(encode(row) + b"\n")
                spool.seek(0)
                count = upload_progress(args.hub, token, (json.loads(line) for line in spool), 0, lambda _: None)
            if upper > previous:
                state["watermark"] = upper
                save()
            print(f"Synced {count} observations through {utc(upper)} (exclusive)", flush=True)

        with read_database(args.db) as db:
            schema = inspect_schema(db)
        send_batch(args.hub, token, [collector_heartbeat(args, schema, now)])


def epoch(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("Use Unix seconds as an integer") from None
    if not 0 <= number <= 253402300799 or align(number) != number:
        raise argparse.ArgumentTypeError("Use a nonnegative Unix timestamp aligned to 300 seconds")
    return number


def parse_args(argv=None):
    root = argparse.ArgumentParser(description=__doc__)
    commands = root.add_subparsers(dest="command", required=True)
    snapshot = commands.add_parser("snapshot", help="Create an independent SQLite backup with mode 0600")
    snapshot.add_argument("--db", type=Path, required=True)
    snapshot.add_argument("--output", type=Path, required=True)
    snapshot.add_argument("--config", type=Path)
    snapshot.add_argument("--config-output", type=Path)

    catalog = commands.add_parser("catalog", help="Generate a local service catalog from the collector's Rust source")
    catalog.add_argument("--source", type=Path, required=True)
    catalog.add_argument("--output", type=Path, required=True)

    for command, help_text in (
        ("migrate", "Validate and import a standalone SQLite backup"),
        ("sync", "Synchronize closed buckets from a live SQLite database"),
    ):
        parser = commands.add_parser(command, help=help_text)
        parser.add_argument("--db", type=Path, required=True)
        parser.add_argument("--hub", default=os.getenv("VPS_AUDIT_HUB_URL"))
        parser.add_argument("--system-id", default=os.getenv("VPS_AUDIT_SYSTEM_ID"))
        parser.add_argument("--state", type=Path, required=command == "sync")
        parser.add_argument("--from", dest="start", type=epoch)
        parser.add_argument("--include-subdomains", action="store_true")
        parser.add_argument("--sources", choices=("off", "pseudonym", "address"), default="off")
        parser.add_argument("--pseudonym-key-file", type=Path)
        parser.add_argument("--catalog", type=Path)
        parser.add_argument("--geoip", type=Path)
        if command == "sync":
            parser.add_argument("--replay", type=epoch, default=1200, help="Seconds to replay for late updates")
            parser.add_argument("--collector-url", help="Optional loopback address of the collector's API")
        else:
            parser.add_argument("--until", type=epoch, help="Exclusive end of migration window")
            parser.add_argument("--dry-run", action="store_true", help="Validate and count without network or writes")
    return root.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    try:
        if args.command == "snapshot":
            if bool(args.config) != bool(args.config_output):
                raise ValueError("--config and --config-output must be used together")
            if args.config_output and (args.config_output.exists() or args.output.resolve() == args.config_output.resolve()):
                raise ValueError("Choose a new, separate configuration output path")
            config = extract_collector_config(args.config) if args.config else None
            database_copy(args.db, args.output)
            if config is not None:
                private_write(args.config_output, config, replace=False)
            print(json.dumps({"sqliteSha256": file_digest(args.output), "configExported": config is not None}))
        elif args.command == "catalog":
            private_write(args.output, encode(collector_catalog(args.source)) + b"\n", replace=False)
        else:
            if args.system_id and not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", args.system_id):
                raise ValueError("Invalid Beszel system ID")
            args.system_id = args.system_id or "dry-run"
            if args.system_id == "dry-run" and not getattr(args, "dry_run", False):
                raise ValueError("A Beszel system ID is required")
            with ExitStack() as stack:
                profile, scope = profile_for(args, stack)
                scope.update({"mode": args.command, "systemId": args.system_id, "hub": args.hub})
                now = int(time.time())
                cutoff = align(now)
                if args.command == "migrate":
                    perform_migration(args, profile, scope, cutoff)
                else:
                    live_sync(args, profile, scope, cutoff, now)
    except (ImportError, OSError, ValueError, OverflowError, sqlite3.Error) as error:
        print(f"Traffic bridge: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
