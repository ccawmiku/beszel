"""Load a classification table supplied by the original collector owner."""
import hashlib
import json
from pathlib import Path
import re

KINDS = {"ai", "video", "social", "development", "cloud", "platform", "games", "files"}
HOST = r'"(\.?[a-z0-9][a-z0-9.-]*)"'
LABEL = r'"([^"\\\r\n]+)"'
PAIR = rf"\(\s*{LABEL}\s*,\s*([A-Z][a-zA-Z]*)\s*\)"
ARM = re.compile(rf"\s*(.*?)\s*=>\s*(?:\{{\s*{PAIR}\s*\}}|{PAIR})\s*,?", re.DOTALL)


def collector_catalog(path):
    source = Path(path).read_bytes()
    code = source.decode("utf-8")
    match = re.search(r"Some\(match domain \{(.*?)_\s*=>\s*return None\s*,\s*\}\)", code, re.S)
    if not match:
        raise ValueError("Unsupported VPS-Audit classification source")
    body = match.group(1).strip()
    entries = []
    while body:
        arm = ARM.match(body)
        if not arm:
            raise ValueError("Unsupported VPS-Audit classification rule")
        pattern, label1, kind1, label2, kind2 = arm.groups()
        if pattern.startswith("_ if "):
            guards = re.split(r"\s*\|\|\s*", pattern[5:].strip())
            matches = [re.fullmatch(rf"domain\.ends_with\(\s*{HOST}\s*\)", guard) for guard in guards]
            if any(item is None or not item[1].startswith(".") for item in matches):
                raise ValueError("Unsupported VPS-Audit suffix classification rule")
            entries.extend({"suffix": item[1], "label": label1 or label2, "kind": (kind1 or kind2).lower()}
                           for item in matches)
        else:
            matches = [re.fullmatch(HOST, domain) for domain in re.split(r"\s*\|\s*", pattern)]
            if any(item is None or item[1].startswith(".") for item in matches):
                raise ValueError("Unsupported VPS-Audit hostname classification rule")
            entries.extend({"domain": item[1], "label": label1 or label2, "kind": (kind1 or kind2).lower()}
                           for item in matches)
        body = body[arm.end():].strip()
    result = {"version": 1, "sourceSha256": hashlib.sha256(source).hexdigest(), "rules": entries}
    classifier(result)
    return result


def classifier(contents):
    if contents.get("version") != 1 or not isinstance(contents.get("rules"), list):
        raise ValueError("Unsupported VPS-Audit catalog version")
    domains, suffixes = {}, {}
    for rule in contents["rules"]:
        kind, label = rule.get("kind"), rule.get("label")
        if kind not in KINDS or not isinstance(label, str) or not label:
            raise ValueError("Invalid VPS-Audit catalog label")
        target = domains if "domain" in rule else suffixes
        value = rule.get("domain", rule.get("suffix"))
        if not isinstance(value, str) or value in target or not re.fullmatch(r"\.?[a-z0-9][a-z0-9.-]*", value):
            raise ValueError("Invalid or repeated VPS-Audit catalog rule")
        target[value] = {"serviceLabel": label, "category": kind}

    def lookup(domain):
        if domain in domains:
            return domains[domain]
        for ending, details in suffixes.items():
            if domain.endswith(ending):
                return details
        return {}

    return lookup


def read_catalog(path):
    lookup = classifier(json.loads(Path(path).read_text()))
    return lookup


def read_geoip(path):
    import maxminddb  # Optional. The MMDB remains local to the adapter.

    return maxminddb.open_database(str(path), mode=maxminddb.MODE_MMAP)


def country_code(db, address):
    entry = db.get(str(address))
    result = (entry or {}).get("country", {}).get("iso_code")
    return result if isinstance(result, str) and re.fullmatch(r"[A-Z]{2}", result) else None
