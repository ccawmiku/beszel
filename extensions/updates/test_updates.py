import argparse
from contextlib import closing
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from bridge import batches, connect, execute, flush, stage
from migrate import apply, load
from snapshot import from_snapshot


T1 = "2025-12-01T00:00:00Z"
T2 = "2025-12-01T01:00:00Z"


def sample(at=T1):
    return {
        "schema_version": 1, "generated_at": at, "source": "beszel-updates-hub", "expected_refresh_hours": 2,
        "excluded_windows_count": 1,
        "systems": [{
            "system_id": "system123456789", "system_name": "测试主机", "alias": "alias1", "status": "up",
            "packages": {
                "status": "reported", "checked_at": at, "manager": "apt", "security_known": True,
                "security_updates_reported": 1, "normal_update_count": 0,
                "security_updates": [{"name": "openssl", "available": "3.2.1", "installed": "3.2.0"}],
                "normal_package_groups": [],
            },
            "containers": [{
                "container": "service", "observed_at": at, "health": "unhealthy", "update_available": False,
                "current_version": "1.2.3", "latest_version": "1.2.3",
                "digest": "sha256:fixture", "labels": {"oci_revision": "2deffea"},
            }],
            "components": [],
        }],
        "repos": [{"repo": "example/test", "alerts_complete": False,
                   "open_security_alerts": [], "open_dependabot_prs": []}],
    }


class UpdateBridgeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                self.server.requests.append(self.path)
                if self.headers.get("Authorization") != "Bearer test-token":
                    self.send_error(401)
                    return
                size = int(self.headers["Content-Length"])
                data = json.loads(self.rfile.read(size))
                if self.server.fail_at and len(self.server.requests) == self.server.fail_at:
                    self.send_error(503)
                    return
                assert data["version"] == 1
                for row in data["observations"]:
                    self.server.rows[row["key"], row["observedAt"]] = row
                response = json.dumps({"accepted": len(data["observations"])}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(response)

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.thread.join()
        cls.server.server_close()

    def setUp(self):
        self.server.requests = []
        self.server.rows = {}
        self.server.fail_at = None

    def test_zero_unknown_and_status_sources(self):
        rows = from_snapshot(sample(), state={
            "config": {"muted_systems": [], "muted_packages": ["alias1:openssl"]},
            "pending_alerts": [],
        })
        by_kind = {row["details"]["kind"]: row for row in rows}
        self.assertEqual(by_kind["package-coverage"]["details"]["normalUpdateCount"], 0)
        self.assertEqual(by_kind["package"]["details"]["alertStatus"], "muted")
        self.assertEqual(by_kind["container"]["status"], "critical")
        self.assertEqual(by_kind["container"]["details"]["hostStatus"], "up")
        self.assertEqual(by_kind["container"]["details"]["labels"]["oci_revision"], "2deffea")
        self.assertEqual(by_kind["dependabot"]["status"], "unknown")
        missing = sample()
        missing["systems"][0]["packages"]["status"] = "fetch_failed"
        coverage = from_snapshot(missing)[1]
        self.assertIsNone(coverage["details"]["normalUpdateCount"])
        self.assertEqual(coverage["status"], "unavailable")

    def test_collector_can_repeat_security_update_in_the_regular_package_list(self):
        data = sample()
        system = data["systems"][0]
        system["packages"]["security_known"] = False
        system["containers"][0]["status"] = "exited"
        raw = {system["system_id"]: {"packages": [
            {"name": "openssl", "available": "3.2.1", "current": "3.2.0"},
            {"name": "local-package", "available": "2.0", "current": "1.0"},
        ]}}
        rows = from_snapshot(data, raw_packages=raw)
        packages = {row["label"]: row["status"] for row in rows if row["details"]["kind"] == "package"}
        self.assertEqual(packages, {"openssl": "critical", "local-package": "warning"})
        container = next(row for row in rows if row["details"]["kind"] == "container")
        self.assertEqual(container["status"], "critical")
        self.assertEqual(container["details"]["status"], "exited")

    def test_outbox_retry_and_removal_after_interrupted_check(self):
        with TemporaryDirectory() as tmp, closing(connect(Path(tmp) / "queue.sqlite3")) as db:
            original = from_snapshot(sample())
            package_id = original[2]["key"]
            stage(db, original)
            self.server.fail_at = 1
            with self.assertRaises(HTTPError):
                flush(db, self.base, "test-token")
            self.assertEqual(len(self.server.rows), 0)
            unavailable = sample(T2)
            unavailable["systems"][0]["packages"]["status"] = "fetch_failed"
            stage(db, from_snapshot(unavailable))
            self.assertGreater(flush(db, self.base, "test-token"), 0)
            self.assertTrue(db.execute("SELECT 1 FROM inventory WHERE series=?", (package_id,)).fetchone())
            new = sample("2025-12-01T02:00:00Z")
            new["systems"][0]["packages"]["security_updates"] = []
            stage(db, from_snapshot(new))
            flush(db, self.base, "test-token")
            self.assertTrue(self.server.rows[package_id, "2025-12-01T02:00:00Z"]["details"]["retired"])
            self.assertEqual(flush(db, self.base, "test-token"), 0)

    def test_same_collection_reaches_edge_even_when_hub_fails(self):
        at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        snapshot = sample(at)
        outputs = []

        def source(_config, _cache):
            collector.beszel_details("package-updates", snapshot["systems"][0]["system_id"], "readonly")
            return snapshot

        collector = SimpleNamespace(
            beszel_records=lambda *_: [],
            beszel_details=lambda *_: {"packages": [{"name": "regular", "current": "1", "available": "2"}]},
            collect=source, push_to_worker=lambda _, data: outputs.append(data),
        )
        with TemporaryDirectory() as tmp:
            config = Path(tmp) / "config.json"
            config.touch(mode=0o600)
            config.write_text("{}")
            self.server.fail_at = 1
            args = argparse.Namespace(source=Path(tmp), config=config, state_dir=Path(tmp) / "state", dry_run=False,
                                      retry_only=False)
            with patch("bridge.load_collector", return_value=collector), patch.dict(os.environ, {
                "BESZEL_UPDATES_HUB_URL": self.base, "BESZEL_PERSONAL_UPDATES_TOKEN": "test-token",
            }):
                self.assertFalse(execute(args))
                self.assertEqual(outputs, [snapshot])
                args.retry_only = True
                self.assertTrue(execute(args))
            self.assertIn("regular", {row["label"] for row in self.server.rows.values()})

    def test_legacy_worker_import_detects_duplicates_and_resumes(self):
        data = {
            "snapshot:latest": sample(T2),
            "diffs:recent": [{
                "at": T1, "has_changes": True,
                "changes": [{"alias": "alias1", "kind": "container", "name": "service", "change": "upgraded",
                             "from": "1.2", "to": "1.3"}],
            }],
            "config:dnd": {"muted_packages": ["openssl"]},
            "alerts:pending": [],
        }
        raw = json.dumps(data).encode()
        plan, counts = load(raw, {"system123456789": "target123456789"})
        items = plan[0]
        self.assertEqual(counts["diffBatches"], 1)
        self.assertEqual(items[0]["systemId"], "target123456789")
        self.assertEqual(items[0]["details"]["previousVersion"], "1.2")
        self.assertEqual(items[0]["observedAt"], T1)
        self.assertEqual(items[0]["key"], next(x["key"] for x in items[1:] if x["label"] == "service"))
        with TemporaryDirectory() as tmp:
            output = Path(tmp) / "backups"
            self.server.fail_at = 2
            multi = [items[:2], items[2:]]
            with self.assertRaises(HTTPError):
                apply(raw, multi, "test", output, self.base, "test-token")
            submitted = apply(raw, multi, "test", output, self.base, "test-token")
            self.assertEqual(submitted, len(items) - 2)
            self.assertEqual(apply(raw, multi, "test", output, self.base, "test-token"), 0)
            self.assertEqual(len(self.server.rows), counts["observations"])
            self.assertEqual(next(output.glob("*.json")).read_bytes(), raw)
            self.assertEqual(len(self.server.requests), 3)
        data["snapshot:latest"]["schema_version"] = 99
        with self.assertRaises(ValueError):
            load(json.dumps(data).encode(), {})

    def test_legacy_pages_retains_original_package_versions(self):
        data = {
            "schema_version": 1, "source": "Beszel", "generated_at": T1, "expected_refresh_hours": 6,
            "systems": [{
                "system": "host", "observed_at": T1, "containers": [], "beszel_agent": "0.11.5",
                "packages": {
                    "status": "reported", "manager": "apt", "checked_at": T1, "security_updates_reported": 0,
                    "updates": [{"name": "pkg", "installed": "0.0.1", "available": "0.1.0", "security_update": False}],
                },
            }],
        }
        with self.assertRaises(ValueError):
            load(json.dumps(data).encode(), {})
        plan, _ = load(json.dumps(data).encode(), {"host": "mapped-system-id"})
        package = next(x for x in plan[0] if x["details"]["kind"] == "package")
        self.assertEqual(package["systemId"], "mapped-system-id")
        self.assertEqual(package["details"]["currentVersion"], "0.0.1")

    def test_batch_capacity(self):
        self.assertEqual([len(items) for items in batches([{"key": "a"}] * 251)], [250, 1])
        with self.assertRaises(ValueError):
            list(batches([{"details": {"value": "é" * (2 * 1024 * 1024)}}]))


if __name__ == "__main__":
    unittest.main()
