"""Authenticated sends and private, replay-safe checkpoint files."""
from contextlib import contextmanager
import fcntl
import hashlib
from ipaddress import ip_address
import json
import os
from pathlib import Path
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

MAX_BATCH = 200
MAX_RESPONSE = 64 * 1024


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, newurl):
        return None


OPENER = build_opener(ProxyHandler({}), NoRedirect())


def normalize_url(value, loopback_only=False):
    url = urlsplit(value)
    forbidden = url.username is not None or url.password is not None or url.query or url.fragment
    if forbidden or not url.hostname or url.scheme not in ("https", "http"):
        raise ValueError("Invalid endpoint URL")
    try:
        loopback = ip_address(url.hostname).is_loopback
    except ValueError:
        loopback = False
    if (url.scheme == "http" or loopback_only) and not loopback:
        raise ValueError("HTTP endpoints and local status APIs must use a loopback IP")
    return value.rstrip("/")


def request_json(url, data=None, token=None):
    headers = {"Accept": "application/json", "User-Agent": "Beszel-Personal-Traffic/1.0"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    try:
        with OPENER.open(Request(url, headers=headers, data=data), timeout=15) as response:
            body = response.read(MAX_RESPONSE + 1)
    except HTTPError as error:
        error.close()
        raise ValueError(f"Endpoint returned HTTP {error.code}") from None
    except (TimeoutError, URLError) as error:
        raise ValueError(f"Endpoint request failed ({type(error).__name__})") from None
    if len(body) > MAX_RESPONSE:
        raise ValueError("Endpoint response exceeds size limit")
    return json.loads(body)


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def send_batch(hub, token, rows):
    if not 0 < len(rows) <= MAX_BATCH:
        raise ValueError("Invalid traffic observation batch size")
    body = encode({"version": 1, "observations": rows})
    if len(body) >= 2 * 1024 * 1024:
        raise ValueError("Traffic observation batch exceeds Hub request limit")
    ack = request_json(hub + "/api/personal/v1/traffic/observations", body, token)
    count = ack.get("accepted") if isinstance(ack, dict) else None
    if type(count) is not int or count != len(rows):
        raise ValueError("Hub did not acknowledge the complete batch")


def file_digest(path):
    with open(path, "rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def private_write(path, payload, replace):
    path = Path(path)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", delete=False) as temporary:
        temp_path = Path(temporary.name)
        try:
            temporary.write(payload)
            temporary.flush()
            os.fsync(temporary.fileno())
            if replace:
                os.replace(temp_path, path)
            else:
                os.link(temp_path, path)
            fsync_parent(path)
        finally:
            temp_path.unlink(missing_ok=True)


def fsync_parent(path):
    directory = os.open(Path(path).parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


@contextmanager
def checkpoint(path, scope):
    path = Path(path)
    lock_path = path.with_name(path.name + ".lock")
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("A traffic import is already using this checkpoint") from None
        digest = hashlib.sha256(encode(scope)).hexdigest()
        if path.exists():
            state = json.loads(path.read_text())
            if state.get("version") != 1 or state.get("scope") != digest:
                raise ValueError("Checkpoint scope changed. Verify source, destination, and export options.")

        else:
            state = {"version": 1, "scope": digest}

        def save():
            private_write(path, encode(state) + b"\n", replace=True)

        yield state, save
