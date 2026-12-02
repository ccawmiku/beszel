import contextlib
import io
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import bridge

AT = 1_788_166_800_000
EXPORT_SECRET = "a" * 64
HUB_SECRET = "b" * 64
SYSTEM_ID = "a1b2c3d4e5f6g7h"


def snapshot():
    cfg = {"id": "node-a", "name": "测试探针", "enabled": True, "primary": "a.example.org",
           "backups": ["backup.example.org"], "staleMinutes": 30}
    primary = {"host": cfg["primary"], "tcpMs": 0, "tlsMs": None, "certValid": False, "ocspStapled": False,
               "tlsRecordBytes": 5400, "health": {"level": "critical", "reasons": ["Certificate error"]}}
    backup = {"host": cfg["backups"][0], "tcpMs": 20, "health": {"level": "ok", "reasons": []}}
    event = {"id": "11111111-1111-4111-8111-111111111111", "node": cfg["id"], "at": AT - 6000,
             "channel": "agent", "kind": "alert", "title": "[告警] Certificate error", "delivery": "pending",
             "attempts": 2, "retryAt": AT + 5000}
    node = {"config": cfg, "lastSeen": AT - 5500, "enabledAt": AT - 120_000, "offline": False,
            "report": {"checkedAt": AT - 6010, "listen443": False, "xray": "active", "targets": [primary, backup]},
            "external": {"host": cfg["primary"], "at": AT - 50, "status": 200, "httpMs": 8},
            "targets": [primary, backup], "agentHealth": {"level": "critical", "reasons": ["TCP 443"]},
            "externalHealth": {"level": "ok", "reasons": []}, "events": [event], "realityRecordLimit": 8192}
    return {"version": 1, "at": AT, "nodes": [node]}


class ProjectionTests(unittest.TestCase):
    def test_keeps_sources_status_times_and_zero(self):
        rows = bridge.project_snapshot(snapshot(), {"node-a": SYSTEM_ID})
        self.assertEqual(len(rows), 5)
        primary = next(row for row in rows if row["label"] == "a.example.org" and row["details"]["channel"] == "agent")
        self.assertEqual((primary["status"], primary["systemId"]), ("critical", SYSTEM_ID))
        self.assertEqual(primary["observedAt"], bridge.rfc3339(AT - 6010))
        self.assertEqual(primary["details"]["metrics"]["tcpMs"], 0)
        self.assertIsNone(primary["details"]["metrics"]["tlsMs"])
        self.assertIs(primary["details"]["metrics"]["ocspStapled"], False)
        self.assertNotIn("dnsMs", primary["details"]["metrics"])
        incident = next(row for row in rows if row["details"]["channel"] == "incident")
        self.assertEqual((incident["status"], incident["details"]["event"]["attempts"]), ("critical", 2))

    def test_reads_admin_and_kv_shapes(self):
        source = snapshot()
        node = source["nodes"][0]
        admin = {"now": AT, "nodes": [dict(node, events=[])], "events": node["events"]}
        self.assertEqual(bridge.project_snapshot(admin), bridge.project_snapshot(source))
        for field in ("offline", "targets", "agentHealth", "externalHealth", "realityRecordLimit"):
            del node[field]
        for target in node["report"]["targets"]:
            del target["health"]
        legacy = {"at": AT + 31 * 60_000, "nodes": [node]}
        rows = bridge.project_snapshot(legacy)
        hb = next(row for row in rows if row["details"]["channel"] == "heartbeat")
        self.assertEqual(hb["status"], "offline")
        agent = next(row for row in rows if row["details"]["channel"] == "agent")
        self.assertEqual(agent["status"], "unknown")
        self.assertEqual(agent["observedAt"], bridge.rfc3339(AT - 6010))

    def test_pause_and_missing_are_distinct(self):
        source = snapshot()
        node = source["nodes"][0]
        node["report"] = node["external"] = node["lastSeen"] = node["agentHealth"] = None
        node["events"] = node["targets"] = []
        self.assertEqual([row["status"] for row in bridge.project_snapshot(source)], ["unavailable"])
        node["config"]["enabled"] = False
        self.assertEqual([row["status"] for row in bridge.project_snapshot(source)], ["paused"])

    def test_rejects_corrupt_versions_and_timestamps(self):
        for corrupted in ({"version": True}, {"version": 2}, {"at": float("inf")}, {"nodes": ["bad"]}):
            with self.subTest(corrupted=corrupted), self.assertRaises(bridge.BridgeError):
                bridge.project_snapshot(dict(snapshot(), **corrupted))

    def test_strips_unrecognized_source_fields(self):
        source = snapshot()
        source["nodes"][0]["config"]["credential"] = "not-for-hub"
        source["nodes"][0]["external"]["headers"] = {"Authorization": "not-for-hub"}
        self.assertNotIn("not-for-hub", json.dumps(bridge.project_snapshot(source)))

    def test_splits_batches_by_size_and_count(self):
        rows = [{"id": i} for i in range(509)]
        self.assertEqual([count for _, count in bridge.batches(rows)], [250, 250, 9])
        with patch.object(bridge, "MAX_BYTES", 100):
            actual = [len(payload) for payload, _ in bridge.batches([{"field": "测试" * 7}] * 3)]
        self.assertEqual(len(actual), 3)
        self.assertTrue(all(size <= 100 for size in actual))


class TransportTests(unittest.TestCase):
    def setUp(self):
        self.rows = {}
        self.hub_requests = 0
        self.hub_up = True
        self.fetches = 0
        self.redirect = False
        test = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                test.assertEqual(self.path, bridge.EXPORT_PATH)
                test.assertEqual(self.headers.get("Authorization"), "Bearer " + EXPORT_SECRET)
                test.fetches += 1
                if test.redirect:
                    self.send_response(302)
                    self.send_header("Location", self.path)
                    self.end_headers()
                    return
                self.reply(200, snapshot())

            def do_POST(self):
                test.assertEqual(self.path, bridge.HUB_PATH)
                test.assertEqual(self.headers.get("Authorization"), "Bearer " + HUB_SECRET)
                test.hub_requests += 1
                if not test.hub_up:
                    self.reply(503, {})
                    return
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                test.assertEqual(body["version"], 1)
                for row in body["observations"]:
                    test.rows[(row["key"], row["observedAt"])] = row
                self.reply(200, {"accepted": len(body["observations"])})

            def reply(self, status, body):
                encoded = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.runner = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.runner.start()
        base = f"http://127.0.0.1:{self.server.server_port}"
        self.vars = {
            "SNI_WATCHDOG_URL": base, "SNI_WATCHDOG_EXPORT_TOKEN": EXPORT_SECRET,
            "BESZEL_PERSONAL_URL": base, "BESZEL_PERSONAL_TLS_TOKEN": HUB_SECRET,
        }

    def tearDown(self):
        self.server.shutdown()
        self.runner.join()
        self.server.server_close()

    def run_bridge(self, *args):
        with (patch.dict(os.environ, self.vars), patch.object(bridge.time, "sleep"),
              contextlib.redirect_stdout(io.StringIO()) as stdout, contextlib.redirect_stderr(io.StringIO()) as stderr):
            code = bridge.main(args)
        return code, stdout.getvalue(), stderr.getvalue()

    def test_hub_outage_and_idempotent_retry(self):
        self.hub_up = False
        self.assertEqual(self.run_bridge("sync")[0], 1)
        self.assertEqual(self.hub_requests, 3)
        self.assertEqual(len(self.rows), 0)
        self.hub_up = True
        self.assertEqual(self.run_bridge("sync")[0], 0)
        self.assertEqual(self.run_bridge("sync")[0], 0)
        self.assertEqual(len(self.rows), 5)
        self.assertEqual(self.fetches, 3)

    def test_export_and_import_dry_run_and_replay(self):
        with tempfile.TemporaryDirectory() as tmp:
            exported = Path(tmp) / "snapshot.json"
            self.assertEqual(self.run_bridge("export", str(exported))[0], 0)
            self.assertEqual(self.run_bridge("export", str(exported))[0], 1)
            self.assertEqual(exported.stat().st_mode & 0o777, 0o600)
            before = exported.read_bytes()
            dry = self.run_bridge("import", str(exported), "--dry-run")
            self.assertEqual(dry[0], 0)
            self.assertIn("validated=5", dry[1])
            self.assertEqual(len(self.rows), 0)
            self.assertEqual(self.run_bridge("import", str(exported))[0], 0)
            self.assertEqual(len(self.rows), 5)
            self.assertEqual(exported.read_bytes(), before)

    def test_redirect_fails_without_forwarding_secret(self):
        self.redirect = True
        self.assertEqual(self.run_bridge("sync")[0], 1)
        self.assertEqual(self.fetches, 1)
        self.assertEqual(self.hub_requests, 0)


if __name__ == "__main__":
    unittest.main()
