#!/usr/bin/env python3
"""Preflight or import software update history from a local Worker KV / Pages export."""
import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile

from bridge import batches, encode, send_batch, setup
from snapshot import ensure_unique, from_snapshot, object_list, row, series, timestamp


KV_KEYS = {"snapshot:latest", "diffs:recent", "config:dnd", "brief:latest",
           "alerts:pending", "alerts:notified", "status:meta"}
CHANGES = {"added", "removed", "upgraded", "downgraded", "digest_changed", "version_changed"}


def pages_snapshot(data, system_map):
    """The discontinued static Pages writer used schema 1 with a different host shape."""
    if data.get("source") != "Beszel" or data.get("schema_version") != 1:
        raise ValueError("Unsupported Pages inventory schema")
    systems = []
    supplements = {}
    for item in object_list(data, "systems"):
        name = item["system"]
        if name not in system_map:
            raise ValueError("Each Pages host requires a name-to-system-ID mapping")
        system_id = system_map[name]
        package = item["packages"]
        packages = package.get("updates") or []
        security = [value for value in packages if value.get("security_update") is True]
        supplements[system_id] = {
            "packages": [{"name": p["name"], "current": p.get("installed"), "available": p["available"],
                          "security": p.get("security_update")} for p in packages],
        }
        systems.append({
            "system_id": system_id, "system_name": name, "alias": name,
            "status": "up" if package["status"] == "reported" else "unknown",
            "observed_at": item["observed_at"], "os": item.get("os"),
            "packages": {
                **package, "security_updates": security,
                "security_known": True if security or any(p.get("security_update") is False for p in packages) else None,
                "normal_package_groups": [], "normal_update_count": len(packages) - len(security),
            },
            "containers": item["containers"],
            "components": [{"name": "beszel-agent", "version": item["beszel_agent"], "source": "beszel"}]
                          if item.get("beszel_agent") else [],
        })
    return from_snapshot({**data, "systems": systems}, raw_packages=supplements)


def kv_snapshot(export, system_map):
    unknown = set(export) - KV_KEYS
    if unknown:
        raise ValueError("Unsupported KV export keys")
    snap = export.get("snapshot:latest")
    diffs = object_list({"diffs": export.get("diffs:recent", [])}, "diffs")
    config = export.get("config:dnd")
    if config is not None and not isinstance(config, dict):
        raise ValueError("Unexpected DND configuration format")
    meta = export.get("status:meta") or {}
    notified = export.get("alerts:notified") or {}
    pending = export.get("alerts:pending")
    if not isinstance(meta, dict) or not isinstance(notified, dict) or (pending is not None and not isinstance(pending, list)):
        raise ValueError("Unexpected legacy queue state format")
    state = {"config": config, "notified_fingerprints": list(notified)} if config is not None or notified else {}
    if pending is not None:
        state["pending_alerts"] = pending
    current = from_snapshot(snap, state=state or None, system_map=system_map) if snap is not None else []
    rows = {(item["key"], item["observedAt"]): item for item in current}
    aliases = {
        item["alias"]: (system_map.get(item["system_id"], item["system_id"]), item["system_name"])
        for item in (snap or {}).get("systems", [])
    }
    active = {item["key"] for item in current}
    for diff in diffs:
        at = timestamp(diff["at"])
        for order, change in enumerate(object_list(diff, "changes")):
            alias = change["alias"]
            kind = change["kind"]
            name = change["name"]
            change_type = change["change"]
            if kind not in {"system", "container", "component"} or change_type not in CHANGES:
                raise ValueError("Unknown history event type")
            system_id, host = aliases.get(alias, (None, alias))
            key = series(kind, system_id or alias, name)
            details = {
                "change": change_type, "previousVersion": change.get("from"),
                "nextVersion": change.get("to"), "legacyEventOrder": order,
            }
            if (key, at) in rows:
                item = rows[(key, at)]
                if "change" in item["details"]:
                    raise ValueError("Duplicate historical event timestamp for one asset")
                item["details"].update(details)
                continue
            item = row(
                kind, name, system_id or alias, at, "unknown", system_id=system_id, host=host, alias=alias,
                retired=key not in active, **details,
            )
            rows[(key, at)] = item
    return list(rows.values()), {
        "diffBatches": len(diffs), "hasDndConfig": config is not None, "legacyPending": len(pending or []),
        "legacyNotified": len(notified), "hasLegacyMeta": bool(meta), "hasBrief": "brief:latest" in export,
    }


def load(raw, system_map):
    if not isinstance(system_map, dict) or not all(
        isinstance(source_id, str) and isinstance(target_id, str) and source_id and target_id
        for source_id, target_id in system_map.items()
    ):
        raise ValueError("Host mapping requires a JSON object with string host names or IDs and target IDs")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("Export is not a JSON object")
    if data.get("source") == "Beszel":
        rows = pages_snapshot(data, system_map)
        counts = {"pagesInventories": 1}
    elif data and KV_KEYS & data.keys():
        rows, counts = kv_snapshot(data, system_map)
    else:
        raise ValueError("Unsupported export: expected Worker KV keys or a legacy Pages inventory")
    ensure_unique(rows)
    newest = datetime.now(timezone.utc) + timedelta(minutes=5)
    for item in rows:
        if datetime.fromisoformat(item["observedAt"].replace("Z", "+00:00")) > newest:
            raise ValueError("Export contains an observation beyond the Hub clock tolerance")
    rows.sort(key=lambda item: (datetime.fromisoformat(item["observedAt"].replace("Z", "+00:00")), item["key"]))
    return list(batches(rows)), {"observations": len(rows), **counts}


def apply(raw, plan, identity, state_dir, base, token):
    setup(state_dir)
    checksum = sha256(raw).hexdigest()
    backup = state_dir / f"{checksum}.json"
    if not backup.exists():
        with tempfile.NamedTemporaryFile(dir=state_dir, prefix="backup-") as handle:
            handle.write(raw)
            handle.flush()
            os.fsync(handle.fileno())
            try:
                os.link(handle.name, backup)
            except FileExistsError:
                pass
    if sha256(backup.read_bytes()).hexdigest() != checksum:
        raise ValueError("Source export backup checksum verification failed")
    with (state_dir / "import.lock").open("a") as lock, closing(sqlite3.connect(state_dir / "imports.sqlite3")) as progress:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        progress.execute("""
            CREATE TABLE IF NOT EXISTS acknowledgements (
                identity TEXT NOT NULL,
                batch INTEGER NOT NULL,
                PRIMARY KEY (identity, batch)
            )
        """)
        submitted = 0
        for index, batch in enumerate(plan, 1):
            exists = progress.execute(
                "SELECT 1 FROM acknowledgements WHERE identity = ? AND batch = ?", (identity, index),
            ).fetchone()
            if not exists:
                send_batch(base, token, batch)
                with progress:
                    progress.execute("INSERT OR IGNORE INTO acknowledgements VALUES (?, ?)", (identity, index))
                submitted += len(batch)
            print(f"Batch {index}/{len(plan)} verified", file=sys.stderr)
        return submitted


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("export", type=Path)
    parser.add_argument("--system-map", type=Path)
    parser.add_argument("--state-dir", type=Path)
    parser.add_argument("--dry-run", action="store_true", help="Validate without network or output files")
    args = parser.parse_args()
    try:
        raw = args.export.read_bytes()
        system_map = json.loads(args.system_map.read_bytes()) if args.system_map else {}
        plan, counts = load(raw, system_map)
        hub = None if args.dry_run else os.environ["BESZEL_UPDATES_HUB_URL"]
        if hub:
            if not args.state_dir:
                parser.error("Import requires --state-dir for backups and acknowledgements")
            os.umask(0o077)
            identity = sha256(encode([hub, plan])).hexdigest()
            counts["newlyAcknowledged"] = apply(
                raw, plan, identity, args.state_dir, hub, os.environ["BESZEL_PERSONAL_UPDATES_TOKEN"],
            )
        print(json.dumps(counts))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, sqlite3.Error) as error:
        print(f"Software update migration failed ({type(error).__name__})", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
