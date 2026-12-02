#!/usr/bin/env python3
"""Send SNI Watchdog measurements to Beszel without proxying probe traffic."""

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

MAX_BYTES = 2 * 1024 * 1024
BATCH_SIZE = 250
MAX_DETAILS_BYTES = 64 * 1024
EXPORT_PATH = "/api/beszel/v1/snapshot"
HUB_PATH = "/api/personal/v1/tls/observations"
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
NODE_ID = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?")
CONFIG_FIELDS = (
    "id", "name", "ip", "enabled", "primary", "backups", "revision",
    "warnMs", "criticalMs", "failures", "staleMinutes", "cooldownMinutes",
)
PROBE_FIELDS = (
    "addresses", "dnsMs", "tcpMs", "tlsMs", "tlsVersion", "alpn", "group", "certValid",
    "certDays", "ocspStapled", "tlsRecordBytes", "httpStatus", "locationHost", "locationScheme", "cdn", "error",
)
EXTERNAL_FIELDS = ("addresses", "dnsMs", "httpMs", "status", "locationHost", "locationScheme", "cdn", "error")
EVENT_FIELDS = ("id", "node", "channel", "kind", "title", "body", "attempts", "retryAt", "delivery")
HEALTH = {"ok": "ok", "warn": "warning", "critical": "critical"}


class BridgeError(Exception):
    """A diagnostic that contains no source data."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def bounded_json(stream):
    raw = stream.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise BridgeError("JSON exceeds the 2 MiB limit")

    def reject_constant(_):
        raise ValueError("non-finite number")

    try:
        return json.loads(raw, parse_constant=reject_constant)
    except (ValueError, RecursionError):
        raise BridgeError("invalid JSON") from None


def record(value):
    if not isinstance(value, dict):
        raise BridgeError("expected an object in Watchdog data")
    return value


def millis(value):
    if type(value) is not int or not 0 <= value <= 253402300799999:
        raise BridgeError("invalid Watchdog millisecond timestamp")
    return value


def rfc3339(value):
    return (EPOCH + timedelta(milliseconds=millis(value))).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def select(value, fields):
    return {name: value[name] for name in fields if name in value}


def optional_record(value):
    return {} if value is None else record(value)


def list_of(value, limit):
    if not isinstance(value, list) or len(value) > limit:
        raise BridgeError("invalid Watchdog collection")
    return value


def target_key(target):
    if not isinstance(target, str) or not re.fullmatch(r"[A-Za-z0-9.-]{1,253}", target):
        raise BridgeError("invalid target name")
    return hashlib.sha256(target.encode()).hexdigest()


def level(health):
    value = optional_record(health).get("level")
    return HEALTH.get(value, "unknown") if isinstance(value, str) else "unknown"


def project_snapshot(source, systems=None):
    source = record(source)
    systems = systems or {}
    version = source.get("version")
    if "version" in source and (type(version) is not int or version != 1):
        raise BridgeError("unsupported TLS snapshot version")
    if version == 1 or "at" in source:
        at = millis(source.get("at"))
    else:
        at = millis(source.get("now"))
    nodes = list_of(source.get("nodes"), 10)
    observations = {}
    node_labels = {}

    for node in nodes:
        node = record(node)
        config = record(node.get("config"))
        node_id, label = config.get("id"), config.get("name")
        if not isinstance(node_id, str) or not NODE_ID.fullmatch(node_id) or node_id in node_labels:
            raise BridgeError("invalid or repeated Watchdog node")
        if (not isinstance(label, str) or not label.strip() or len(label) > 60 or
                re.search(r"[\x00-\x1f\x7f]", label) or type(config.get("enabled")) is not bool):
            raise BridgeError("invalid Watchdog node configuration")
        node_labels[node_id] = label
        details = {"config": select(config, CONFIG_FIELDS), "node": node_id}
        system_id = systems.get(node_id)
        report = optional_record(node.get("report"))
        external = optional_record(node.get("external"))
        seen = node.get("lastSeen")
        if seen is not None:
            millis(seen)
        stale_minutes = config.get("staleMinutes")
        if type(stale_minutes) is not int or not 15 <= stale_minutes <= 1440:
            raise BridgeError("invalid heartbeat threshold")
        offline = node.get("offline")
        if offline is None and ("enabledAt" in node or seen is not None):
            previous = seen if seen is not None else millis(node["enabledAt"])
            offline = at - previous > stale_minutes * 60_000
        if offline is not None and type(offline) is not bool:
            raise BridgeError("invalid Watchdog heartbeat state")

        status = level(node.get("agentHealth"))
        if not config["enabled"]:
            status = "paused"
        elif offline:
            status = "offline"
        elif seen is None:
            status = "unavailable"
        emit(
            observations, f"{node_id}:heartbeat", at, label, status,
            {**details, "channel": "heartbeat", "lastSeen": seen, "enabledAt": node.get("enabledAt"),
             "health": node.get("agentHealth"), "incidents": node.get("incidents"),
             "localService": select(report, ("xray", "xrayVersion", "listen443"))},
            system_id,
        )

        targets = list_of(node.get("targets", report.get("targets", [])), 6)
        for probe in targets:
            probe = record(probe)
            target = probe.get("host")
            key = f"{node_id}:agent:{target_key(target)}"
            emit(
                observations, key, millis(report.get("checkedAt")), target, level(probe.get("health")),
                {**details, "channel": "agent", "target": target, "primary": target == config.get("primary"),
                 "runId": report.get("runId"), "health": probe.get("health"), "expectedRefreshHours": stale_minutes / 60,
                 "tlsRecordLimit": node.get("realityRecordLimit"), "metrics": select(probe, PROBE_FIELDS)},
                system_id,
            )
        if external:
            target = external.get("host")
            key = f"{node_id}:external:{target_key(target)}"
            emit(
                observations, key, millis(external.get("at")), target, level(node.get("externalHealth")),
                {**details, "channel": "external", "target": target, "health": node.get("externalHealth"),
                 "metrics": select(external, EXTERNAL_FIELDS), "expectedRefreshHours": 40 / 60},
                system_id,
            )
        for event in list_of(node.get("events", []), 35):
            project_event(observations, event, node_labels, systems, expected_node=node_id)

    for event in list_of(source.get("events", []), 350):
        project_event(observations, event, node_labels, systems)

    return sorted(observations.values(), key=lambda item: (item["observedAt"], item["key"]))


def project_event(observations, event, labels, systems, expected_node=None):
    event = record(event)
    node = event.get("node")
    event_id = event.get("id")
    if (not isinstance(node, str) or node not in labels or (expected_node is not None and expected_node != node)
            or not isinstance(event_id, str) or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", event_id)):
        raise BridgeError("invalid Watchdog event identity")
    title = event.get("title", "")
    status = "unknown"
    if event.get("kind") == "recovery":
        status = "ok"
    elif isinstance(title, str) and title.startswith("[预警]"):
        status = "warning"
    elif isinstance(title, str) and title.startswith("[告警]"):
        status = "critical"
    channel = event.get("channel")
    if channel not in ("agent", "external", "heartbeat", "reality"):
        raise BridgeError("unknown Watchdog event channel")
    emit(observations, f"{node}:incident:{channel}", millis(event.get("at")), labels[node], status,
         {"node": node, "channel": "incident", "event": select(event, EVENT_FIELDS)}, systems.get(node))


def emit(observations, key, at, label, status, details, system_id):
    observed = rfc3339(at)
    if at > int(time.time() * 1000) + 300_000:
        raise BridgeError("Watchdog observation is more than five minutes in the future")
    details["kind"] = details["channel"]
    if len(json_bytes(details)) > MAX_DETAILS_BYTES:
        raise BridgeError("a Watchdog details object exceeds the 64 KiB limit")
    row = {"key": key, "observedAt": observed, "label": label, "status": status, "details": details}
    if system_id is not None:
        row["systemId"] = system_id
    identity = (key, observed)
    if identity in observations and observations[identity] != row:
        raise BridgeError("conflicting Watchdog rows at the same timestamp")
    observations[identity] = row


def endpoint(env, suffix):
    value = os.environ.get(env, "").rstrip("/")
    try:
        url = urllib.parse.urlsplit(value)
        local_http = url.scheme == "http" and url.hostname in {"localhost", "127.0.0.1", "::1"}
        if (
            (url.scheme != "https" and not local_http) or not url.hostname or url.query or url.fragment
            or url.username is not None or url.password is not None or url.path or any(char.isspace() for char in value)
        ):
            raise ValueError()
        _ = url.port
    except ValueError:
        raise BridgeError(f"{env} must be an HTTPS origin or a loopback HTTP test origin") from None
    return value + suffix


def token(name):
    value = os.environ.get(name, "")
    if not re.fullmatch(r"[!-~]{32,256}", value):
        raise BridgeError(f"{name} must be a securely generated token")
    return value


def request(url, secret, payload=None):
    headers = {"Authorization": f"Bearer {secret}", "Accept": "application/json", "User-Agent": "Beszel-Personal-TLS/1.0"}
    if payload is not None:
        headers["Content-Type"] = "application/json"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    req = urllib.request.Request(url, data=payload, headers=headers)
    for attempt in range(3):
        try:
            with opener.open(req, timeout=15) as response:
                return bounded_json(response)
        except urllib.error.HTTPError as error:
            status = error.code
            error.close()
            if status not in {408, 429, 500, 502, 503, 504} or attempt == 2:
                raise BridgeError(f"endpoint returned HTTP {status}") from None
        except (TimeoutError, OSError):
            if attempt == 2:
                raise BridgeError("endpoint unavailable") from None
        time.sleep(2 ** attempt)


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def batch_payload(rows):
    return json_bytes({"version": 1, "observations": rows})


def batches(rows):
    overhead = len(batch_payload([]))
    start, size = 0, overhead
    for index, row in enumerate(rows):
        row_bytes = len(json_bytes(row))
        if row_bytes + overhead > MAX_BYTES:
            raise BridgeError("a Watchdog observation exceeds the Hub body limit")
        if index - start == BATCH_SIZE or size + row_bytes + 1 > MAX_BYTES:
            yield batch_payload(rows[start:index]), index - start
            start, size = index, overhead
        size += row_bytes + int(index > start)
    if start < len(rows):
        yield batch_payload(rows[start:]), len(rows) - start


def load_json(path):
    with path.open("rb") as stream:
        return bounded_json(stream)


def system_mapping(path):
    if path is None:
        return {}
    mapping = record(load_json(path))
    for node, system in mapping.items():
        if not NODE_ID.fullmatch(node) or not isinstance(system, str) or not re.fullmatch(r"[a-z0-9]{15}", system):
            raise BridgeError("invalid node-to-Beszel system mapping")
    return mapping


def export_file(path, contents):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            temporary = stream.name
            stream.write(contents)
            stream.flush()
            os.fsync(stream.fileno())
        os.link(temporary, path)
    finally:
        if temporary is not None:
            os.unlink(temporary)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--system-map", type=Path)
    sub = parser.add_subparsers(required=True, dest="action")
    sync = sub.add_parser("sync", help="fetch the live Worker export and send a snapshot once")
    migrate = sub.add_parser("import", help="import an existing JSON export or KV archive")
    export = sub.add_parser("export", help="save a live Worker export as a new owner-only JSON file")
    export.add_argument("snapshot", type=Path)
    for command in (sync, migrate):
        command.add_argument("--dry-run", action="store_true", help="validate and count rows without writing to Hub")
    migrate.add_argument("snapshot", type=Path)
    args = parser.parse_args(argv)

    try:
        if args.action == "import":
            raw = load_json(args.snapshot)
        else:
            raw = request(endpoint("SNI_WATCHDOG_URL", EXPORT_PATH), token("SNI_WATCHDOG_EXPORT_TOKEN"))
        rows = project_snapshot(raw, system_mapping(args.system_map))
        pending = list(batches(rows))
        checksum = hashlib.sha256(batch_payload(rows)).hexdigest()
        print(f"validated={len(rows)} sha256={checksum}", flush=True)
        if args.action == "export":
            raw_bytes = json_bytes(raw)
            if len(raw_bytes) > MAX_BYTES:
                raise BridgeError("export exceeds the 2 MiB limit")
            export_file(args.snapshot, raw_bytes)
            return 0
        if args.dry_run or not pending:
            return 0
        destination = endpoint("BESZEL_PERSONAL_URL", HUB_PATH)
        secret = token("BESZEL_PERSONAL_TLS_TOKEN")
        accepted = 0
        for payload, count in pending:
            response = record(request(destination, secret, payload))
            reported = response.get("accepted")
            if type(reported) is not int or reported != count:
                raise BridgeError("Hub acknowledgement does not match batch size")
            accepted += count
            print(f"accepted={accepted}/{len(rows)}", flush=True)
        return 0
    except (BridgeError, OSError, ValueError, RecursionError) as error:
        print(str(error) if isinstance(error, BridgeError) else "TLS transfer failed", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
