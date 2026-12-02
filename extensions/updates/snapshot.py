"""Translate the pinned update collector's schema v1 into Hub observations."""
from datetime import datetime, timezone
from hashlib import sha256
import json
import re


UTC_FORMAT = re.compile(r"^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$")


def timestamp(value):
    if not isinstance(value, str) or not UTC_FORMAT.fullmatch(value):
        raise ValueError("Expected a timestamp with a timezone")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)
    if parsed.year < 1970:
        raise ValueError("Timestamp is outside the supported range")
    return parsed.isoformat().replace("+00:00", "Z")


def series(kind, scope, name):
    source = json.dumps([scope, name], separators=(",", ":"), ensure_ascii=False)
    return kind + ":" + sha256(source.encode()).hexdigest()


def object_list(data, name):
    rows = data[name]
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise ValueError(f"{name} must be an array of objects")
    return rows


def select(data, names):
    return {name: data[name] for name in names if name in data}


def row(kind, name, scope, at, observation_status, *, system_id=None, **details):
    if not isinstance(name, str) or not name.strip():
        raise ValueError(f"{kind} name must be a non-empty string")
    result = {
        "key": series(kind, scope, name),
        "label": name[:180],
        "observedAt": at,
        "status": observation_status,
        "details": {"kind": kind, **details},
    }
    if system_id:
        result["systemId"] = system_id
    return result


def collector_state(data):
    config = data.get("config") or {}
    pending = object_list(data, "pending_alerts") if "pending_alerts" in data else None
    quiet = data.get("in_quiet_hours")
    notified = data.get("notified_fingerprints")
    return config, pending, quiet, None if notified is None else set(notified)


def from_snapshot(snapshot, state=None, raw_packages=None, system_map=None):
    if not isinstance(snapshot, dict) or type(snapshot.get("schema_version")) is not int or snapshot["schema_version"] != 1:
        raise ValueError("Unsupported update snapshot schema version")
    at = timestamp(snapshot["generated_at"])
    refresh = snapshot["expected_refresh_hours"]
    if type(refresh) not in (int, float) or not 0 < refresh <= 720:
        raise ValueError("Invalid snapshot refresh interval")
    config, pending, quiet, notified = collector_state(state or {})
    muted_systems = {name.casefold() for name in config.get("muted_systems", [])}
    muted_packages = {name.casefold() for name in config.get("muted_packages", [])}
    observations = [
        row("heartbeat", "Software update collector", "", at, "ok",
            expectedRefreshHours=refresh, excludedWindowsCount=snapshot.get("excluded_windows_count"))
    ]
    for system in object_list(snapshot, "systems"):
        source_id = system["system_id"]
        system_id = (system_map or {}).get(source_id, source_id)
        host = system["system_name"]
        alias = system["alias"]
        package = system["packages"]
        system_status = system["status"]
        package_status = package["status"]
        if package_status not in {"reported", "not_reported", "fetch_failed", "system_unavailable"}:
            raise ValueError("Unknown package collection status")
        identities = {host.casefold(), alias.casefold()}
        host_muted = bool(identities & muted_systems) if state else None
        metadata = {
            "system_id": system_id,
            "host": host,
            "alias": alias,
            "hostStatus": system_status,
            "expectedRefreshHours": refresh,
        }

        def alerts(item, fingerprint=None):
            muted = host_muted
            if muted is not None:
                package_names = {item.casefold(), *(f"{host_name}:{item.casefold()}" for host_name in identities)}
                muted = muted or bool(package_names & muted_packages)
            matching = pending is not None and any(
                (p.get("alias") == alias or p.get("system_name") == host) and p.get("item") == item
                for p in pending
            )
            return {
                "muted": muted,
                "alertStatus": "muted" if muted else
                    ("queued" if matching else "notified" if notified is not None and fingerprint in notified else
                     "not_queued" if pending is not None else None),
            }

        checked = package.get("checked_at")
        package_metadata = {
            "sourceObservedAt": timestamp(checked) if checked else None,
            "securityKnown": package.get("security_known"),
            "manager": package.get("manager"),
        }
        coverage_status = {
            "reported": "ok", "not_reported": "unknown", "fetch_failed": "unavailable",
            "system_unavailable": "unavailable",
        }[package_status]
        coverage_gap = package_status == "not_reported" and any(
            marker in (system.get("os") or "").casefold() for marker in ("synology", "openwrt", "istoreos")
        )
        live_package = (raw_packages or {}).get(source_id, {})
        security = live_package.get("security_count", package.get("security_updates_reported"))
        if security == 0 and package.get("security_known") is False and "security_count" not in live_package:
            # Older collectors used the empty per-package security list as a fallback.
            security = None
        normal = package.get("normal_update_count")
        if coverage_status == "ok":
            if security:
                coverage_status = "critical"
            elif normal or security:
                coverage_status = "warning"
        observations.append(row(
            "package-coverage", "System packages", system_id, at, coverage_status,
            **metadata, **package_metadata, muted=host_muted,
            coverage="unsupported" if coverage_gap else package_status,
            securityUpdatesReported=security if package_status == "reported" else None,
            normalUpdateCount=normal if package_status == "reported" else None,
            quietHours=quiet,
        ))

        if package_status == "reported":
            security_updates = object_list(package, "security_updates")
            security_names = {item["name"] for item in security_updates}
            for item in security_updates:
                observations.append(row(
                    "package", item["name"], system_id, at, "critical", **metadata, **package_metadata,
                    **alerts(item["name"], f'pkg:{alias}:{item["name"]}:{item["available"]}'), currentVersion=item.get("installed"),
                    latestVersion=item["available"], updateType="security", securityRisk="security",
                ))
            groups = object_list(package, "normal_package_groups")
            if raw_packages is not None and source_id in raw_packages:
                regular = {}
                for item in object_list(raw_packages[source_id], "packages"):
                    if (item.get("name") and item.get("available") and item["name"] not in security_names
                            and not (item.get("security") and package.get("security_known"))):
                        regular[item["name"]] = item
                for name, item in regular.items():
                    observations.append(row(
                        "package", name, system_id, at, "warning", **metadata, **package_metadata,
                        **alerts(name), currentVersion=item.get("current"),
                        latestVersion=item["available"], updateType="package", securityRisk=None,
                    ))
            for group in groups:
                observations.append(row(
                    "package-group", group["group"], system_id, at, "warning", **metadata, **package_metadata,
                    updateType="package-group", packageNames=group["packages"], packageCount=group["count"],
                    sampleInstalled=group.get("sample_installed"), sampleAvailable=group.get("sample_available"),
                    rebootLikely=group.get("reboot_likely"),
                ))

        for container in object_list(system, "containers"):
            name = container["container"]
            health = container.get("health")
            update = container.get("update_available")
            newer = container.get("newer_image_reported")
            container_status = (container.get("status") or "").split(" ", 1)[0].lower()
            status = "unknown"
            if health == "unhealthy" or container_status in {"dead", "exited"}:
                status = "critical"
            elif container_status == "paused":
                status = "paused"
            elif health == "starting" or update is True or newer is True or container.get("breaking_hint"):
                status = "warning"
            elif update is False:
                status = "ok"
            if container.get("security_hint") and (update is True or newer is True) and status == "warning":
                status = "critical"
            source_at = container.get("observed_at")
            observations.append(row(
                "container", name, system_id, at, status, **metadata,
                **alerts(name, f'ctr:{alias}:{name}:{container.get("latest_version") or "newer"}'),
                sourceObservedAt=timestamp(source_at) if source_at else None,
                currentVersion=container.get("current_version"), latestVersion=container.get("latest_version"),
                securityRisk="hint" if container.get("security_hint") else None,
                updateType=container.get("version_gap"),
                **select(container, (
                    "image_reference", "registry", "repository", "tag", "digest", "repo_digests", "image_id",
                    "status", "health", "restart_count", "started_at", "created_at", "labels", "source_type",
                    "upstream_repo", "latest_published_at", "update_available", "newer_image_reported",
                    "security_hint", "breaking_hint", "release_notes_excerpt",
                )),
            ))

        components = {component["name"]: component for component in object_list(system, "components")}
        if system.get("docker_engine"):
            components.setdefault("docker-engine", {"version": system["docker_engine"], "source": "docker"})
        if system.get("compose_version"):
            components.setdefault("docker-compose", {"version": system["compose_version"], "source": "docker-label"})
        for name, component in components.items():
            observations.append(row(
                "component", name, system_id, at, "ok", **metadata, muted=host_muted,
                currentVersion=component["version"], source=component["source"],
                sourceObservedAt=timestamp(system["observed_at"]) if system.get("observed_at") else None,
            ))

    for repo in object_list({"repos": snapshot.get("repos", [])}, "repos"):
        name = repo["repo"]
        advisories = object_list(repo, "open_security_alerts")
        pull_requests = object_list(repo, "open_dependabot_prs")
        complete = repo.get("alerts_complete")
        levels = {item.get("severity") for item in advisories}
        status = "unknown"
        if levels & {"critical", "high"}:
            status = "critical"
        elif advisories or pull_requests:
            status = "warning"
        elif complete:
            status = "ok"
        risk = next((level for level in ("critical", "high", "medium", "moderate", "low") if level in levels), None)
        queued = pending is not None and any(p.get("alias") == name for p in pending)
        changed = notified is not None and any(
            f'repo:{name}:{item.get("package_name")}:{item.get("patched_version") or item.get("severity")}' in notified
            for item in advisories
        )
        repo_muted = (name.casefold() in muted_systems) if state else None
        observations.append(row(
            "dependabot", name, "", at, status, securityRisk=risk, updateType="dependabot",
            muted=repo_muted,
            alertStatus="muted" if repo_muted else "queued" if queued else "notified" if changed else
                "not_queued" if pending is not None else None,
            expectedRefreshHours=refresh, securityAlerts=advisories, pullRequests=pull_requests,
            alertsComplete=complete,
        ))
    ensure_unique(observations)
    return observations


def ensure_unique(observations):
    keys = {(item["key"], item["observedAt"]) for item in observations}
    if len(keys) != len(observations):
        raise ValueError("Duplicate asset and timestamp in update data")


def retired(previous, current):
    seen = {item["key"] for item in current}
    coverage = {item["systemId"]: item for item in current if item["details"]["kind"] == "package-coverage"}
    at = current[0]["observedAt"]
    result = []
    for old in previous:
        details = old["details"]
        if old["key"] in seen or details["kind"] in {"heartbeat", "dependabot"}:
            continue
        host = coverage.get(old.get("systemId"))
        # Do not mark assets removed based on a failed package or host check.
        # Collection did not prove that they disappeared.
        if host is None or host["details"]["hostStatus"] != "up":
            continue
        if details["kind"] in {"package", "package-group"} and host["details"]["coverage"] != "reported":
            continue
        result.append({
            **old,
            "observedAt": at,
            "status": "unknown",
            "details": {"kind": details["kind"], "retired": True},
        })
    return result
