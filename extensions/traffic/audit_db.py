"""Read VPS-Audit's published SQLite schema without writing to the collector."""
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import hmac
import ipaddress
from pathlib import Path
import sqlite3

BUCKET = 300
UNIDENTIFIED = "未识别"
TRAFFIC = ("bucket_ts", "root_domain", "tx_bytes", "rx_bytes", "conn_count")
RECENT = ("bucket_ts", "full_domain", "root_domain", "ech_ext", "tx_bytes", "rx_bytes", "conn_count", "last_seen")
SOURCE = ("bucket_ts", "inbound_port", "source_ip", "conn_count", "last_seen")
SOURCE_BYTES = ("upload_bytes", "download_bytes")


def utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat().replace("+00:00", "Z")


def align(seconds):
    return seconds // BUCKET * BUCKET


@contextmanager
def read_database(path, immutable=False):
    uri = Path(path).resolve().as_uri()
    mode = "mode=ro&immutable=1" if immutable else "mode=ro"
    db = sqlite3.connect(f"{uri}?{mode}", uri=True, timeout=5)
    try:
        db.execute("PRAGMA trusted_schema = OFF")
        db.execute("PRAGMA query_only = ON")
        yield db
    finally:
        db.close()


def inspect_schema(db):
    def table(name, required, primary_key, optional=()):
        columns = db.execute(f"PRAGMA table_info({name})").fetchall()
        if not columns:
            return None
        types = {entry[1]: entry[2].upper() for entry in columns}
        text_columns = {"root_domain", "full_domain"}
        for column in required + tuple(key for key in optional if key in types):
            expected = "TEXT" if column in text_columns else "INTEGER"
            if types.get(column) != expected:
                raise ValueError(f"Unsupported SQLite layout: {name}.{column}")
        keys = tuple(row[1] for row in sorted(columns, key=lambda row: row[5]) if row[5])
        if keys != primary_key:
            raise ValueError(f"Unsupported SQLite primary key for {name}")
        return types

    if table("traffic_buckets", TRAFFIC, TRAFFIC[:2]) is None:
        raise ValueError("Missing VPS-Audit traffic_buckets table")
    if table("recent_domains", RECENT, RECENT[:2]) is None:
        raise ValueError("Missing VPS-Audit recent_domains table")
    source = table("source_buckets", SOURCE, SOURCE[:3], SOURCE_BYTES)
    if source is None:
        return "domains-v1"
    bytes_columns = set(SOURCE_BYTES) & source.keys()
    if bytes_columns:
        if bytes_columns != set(SOURCE_BYTES):
            raise ValueError("Incomplete VPS-Audit source byte migration")
        return "source-bytes-v3"
    return "source-connections-v2"


def integrity_check(db):
    if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise ValueError("SQLite quick_check failed")


def _count(value):
    if type(value) is not int or value < 0:
        raise ValueError("Invalid counter in VPS-Audit data")
    return value


def _domain(value):
    if not isinstance(value, str) or not value or len(value) > 253:
        raise ValueError("Invalid domain in VPS-Audit data")
    if any(ord(char) < 32 or ord(char) == 127 for char in value):
        raise ValueError("Invalid domain in VPS-Audit data")
    return value


def observation(kind, dimensions, system_id, timestamp, label, details, status="ok"):
    identity = "\0".join(str(part) for part in dimensions).encode("utf-8")
    key = kind + "-" + hashlib.sha256(identity).hexdigest()
    return {
        "key": key,
        "systemId": system_id,
        "observedAt": utc(timestamp),
        "label": label,
        "status": status,
        "details": {"kind": kind, **details},
    }


def observations(db, schema, system_id, start, end, include_subdomains=False,
                 sources="off", pseudonym_key=None, locate=None, classify=None):
    def query(columns, table, keys):
        return db.execute(
            f"SELECT {', '.join(columns)} FROM {table} "
            f"WHERE bucket_ts >= ? AND bucket_ts < ? ORDER BY {', '.join(keys)}",
            (start, end),
        )

    def bucket(ts):
        if _count(ts) % BUCKET != 0:
            raise ValueError("Unaligned VPS-Audit bucket timestamp")
        return {"bucketSeconds": BUCKET}

    for ts, root, tx, rx, conns in query(TRAFFIC, "traffic_buckets", TRAFFIC[:2]):
        root = _domain(root)
        category = (classify(root) or {"category": "other"}) if classify else {}
        if root == UNIDENTIFIED:
            category = {"category": "unidentified"}
        yield observation("domain", (root,), system_id, ts, root, {
            **bucket(ts), "rootDomain": root, **category, "unidentified": root == UNIDENTIFIED,
            "txBytes": _count(tx), "rxBytes": _count(rx), "connections": _count(conns),
        })

    if include_subdomains:
        for ts, full, root, ech, tx, rx, conns, seen in query(RECENT, "recent_domains", RECENT[:2]):
            full, root = _domain(full), _domain(root)
            if type(ech) is not int or ech not in (0, 1):
                raise ValueError("Invalid ECH flag in VPS-Audit data")
            category = (classify(full) or classify(root) or {"category": "other"}) if classify else {}
            yield observation("subdomain", (full,), system_id, ts, full, {
                **bucket(ts), "rootDomain": root, "fullDomain": full, "ech": bool(ech), **category,
                "txBytes": _count(tx), "rxBytes": _count(rx), "connections": _count(conns),
                "lastSeenAt": utc(_count(seen)),
            })

    if sources == "off" or schema == "domains-v1":
        return
    if sources == "pseudonym" and (not pseudonym_key or len(pseudonym_key) < 32):
        raise ValueError("A pseudonym key of at least 32 bytes is required")
    extra = SOURCE_BYTES if schema == "source-bytes-v3" else ("NULL", "NULL")
    for ts, port, ip, conns, seen, upload, download in query(SOURCE + extra, "source_buckets", SOURCE[:3]):
        if _count(port) not in range(1, 65536):
            raise ValueError("Invalid inbound port in VPS-Audit data")
        address = ipaddress.IPv4Address(_count(ip))
        label = str(address)
        if sources == "pseudonym":
            digest = hmac.digest(pseudonym_key, system_id.encode() + b"\0" + address.packed, "sha256")
            label = "ip-" + digest.hex()[:24]
        yield observation("source", (port, label), system_id, ts, label, {
            **bucket(ts), "source": label, "inboundPort": port,
            "connections": _count(conns), "lastSeenAt": utc(_count(seen)),
            "uploadBytes": _count(upload) if schema == "source-bytes-v3" else None,
            "downloadBytes": _count(download) if schema == "source-bytes-v3" else None,
            "countryCode": locate(address) if locate else None,
            "geolocationEnabled": locate is not None,
        })
