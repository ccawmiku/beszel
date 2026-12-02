import contextlib
import io
import json
import os
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import sqlite3
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import patch

from audit_db import align, inspect_schema, observations, read_database, utc
from bridge import main
from catalog import classifier, collector_catalog

SCHEMA = """
CREATE TABLE traffic_buckets (
    bucket_ts INTEGER NOT NULL, root_domain TEXT NOT NULL, tx_bytes INTEGER NOT NULL,
    rx_bytes INTEGER NOT NULL, conn_count INTEGER NOT NULL, PRIMARY KEY(bucket_ts, root_domain)
);
CREATE TABLE recent_domains (
    bucket_ts INTEGER NOT NULL, full_domain TEXT NOT NULL, root_domain TEXT NOT NULL,
    ech_ext INTEGER NOT NULL, tx_bytes INTEGER NOT NULL, rx_bytes INTEGER NOT NULL,
    conn_count INTEGER NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY(bucket_ts, full_domain)
);
"""
SOURCE = """
CREATE TABLE source_buckets (
    bucket_ts INTEGER NOT NULL, inbound_port INTEGER NOT NULL, source_ip INTEGER NOT NULL,
    conn_count INTEGER NOT NULL, last_seen INTEGER NOT NULL,
    PRIMARY KEY (bucket_ts, inbound_port, source_ip)
) WITHOUT ROWID
"""
TOKEN = "synthetic-credential-for-local-test"


class MockHub(BaseHTTPRequestHandler):
    def do_POST(self):
        self.server.posts += 1
        if self.headers.get("Authorization") != "Bearer " + TOKEN:
            self.send_error(401)
            return
        if self.path != "/api/personal/v1/traffic/observations":
            self.send_error(404)
            return
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if payload["version"] != 1:
            self.send_error(400)
            return
        rows = payload["observations"]
        self.server.received.append(len(rows))
        for record in rows:
            self.server.records[(record["systemId"], record["key"], record["observedAt"])] = record
        if self.server.fail_on_post == self.server.posts:
            self.send_error(503)
            return
        data = json.dumps({"accepted": len(rows)}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path != "/api/status":
            self.send_error(404)
            return
        body = json.dumps({"running": True, "web_only": False, "local_ip": "192.0.2.15", "socket_drops_total": 5})
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *args):
        pass


class TrafficBridgeTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.db = self.root / "legacy.sqlite"
        self.snapshot = self.root / "snapshot.sqlite"
        self.state = self.root / "progress.json"
        self.start = align(int(time.time())) - 600
        self.hub = ThreadingHTTPServer(("127.0.0.1", 0), MockHub)
        self.addCleanup(self.hub.server_close)
        self.hub.records = {}
        self.hub.posts = 0
        self.hub.received = []
        self.hub.fail_on_post = 0
        thread = Thread(target=self.hub.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.hub.shutdown)
        self.endpoint = f"http://127.0.0.1:{self.hub.server_port}"
        env = patch.dict(os.environ, {"BESZEL_PERSONAL_TRAFFIC_TOKEN": TOKEN, "BESZEL_PERSONAL_TRAFFIC_TOKEN_FILE": ""})
        env.start()
        self.addCleanup(env.stop)

    def build_db(self, sourced=None, domains=1):
        conn = sqlite3.connect(self.db)
        self.addCleanup(conn.close)
        conn.executescript("PRAGMA journal_mode=WAL; " + SCHEMA)
        conn.executemany("INSERT INTO traffic_buckets VALUES (?, ?, ?, ?, ?)", (
            (self.start, f"host{number}.example.test", number, 4, 1) for number in range(domains)
        ))
        conn.execute("INSERT INTO traffic_buckets VALUES (?, '未识别', 6, 0, 2)", (self.start + 300,))
        conn.execute("INSERT INTO recent_domains VALUES (?, 'a.home.example.test', 'home.example.test', 1, 2, 3, 1, ?)",
                     (self.start, self.start + 42))
        if sourced:
            conn.executescript(SOURCE)
            conn.execute("INSERT INTO source_buckets VALUES (?, 443, ?, 2, ?)", (self.start, 3221225995, self.start + 60))
            if sourced == "bytes":
                conn.execute("ALTER TABLE source_buckets ADD COLUMN upload_bytes INTEGER NOT NULL DEFAULT 0")
                conn.execute("ALTER TABLE source_buckets ADD COLUMN download_bytes INTEGER NOT NULL DEFAULT 0")
                conn.execute("UPDATE source_buckets SET download_bytes = 4")
        conn.commit()
        return conn

    def cli(self, *args, expected=0):
        output, error = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(error):
            status = main([str(arg) for arg in args])
        self.assertEqual(expected, status, error.getvalue())
        return output.getvalue(), error.getvalue()

    def plan(self, *extra):
        return ["migrate", "--db", self.snapshot, "--system-id", "fixture-system", "--hub", self.endpoint,
                "--state", self.state, *extra]

    def test_historical_migration_validates_counts_and_resumes_lost_ack(self):
        source = self.build_db(sourced="connections", domains=460)
        self.assertTrue(self.db.with_name(self.db.name + "-wal").exists())
        self.cli("snapshot", "--db", self.db, "--output", self.snapshot)
        self.assertEqual(0o600, self.snapshot.stat().st_mode & 0o777)
        options = self.plan("--include-subdomains", "--sources", "address")
        output, _ = self.cli(*options, "--dry-run")
        planned = json.loads(output)
        self.assertEqual("source-connections-v2", planned["schema"])
        self.assertEqual({"domain": 461, "source": 1, "subdomain": 1}, planned["rows"])
        self.assertEqual(6 + sum(range(460)), planned["totals"]["domain.txBytes"])
        self.assertEqual(460 * 4, planned["totals"]["domain.rxBytes"])
        self.assertEqual(1, planned["missing"]["source.uploadBytes"])
        self.assertFalse(self.state.exists())
        self.assertEqual(0, self.hub.posts)
        self.hub.fail_on_post = 2
        self.cli(*options, expected=1)
        self.assertEqual(200, json.loads(self.state.read_text())["acknowledged"])
        self.assertEqual([200, 200], self.hub.received)
        self.cli(*options)
        self.assertEqual([200, 200, 200, 63], self.hub.received)
        self.assertEqual(planned["observations"], len(self.hub.records))
        self.assertEqual(463, json.loads(self.state.read_text())["acknowledged"])
        self.cli(*options)
        self.assertEqual(4, self.hub.posts)
        # Source traffic remains unmodified and independently queryable.
        self.assertEqual(461, source.execute("SELECT count(*) FROM traffic_buckets").fetchone()[0])
        rows = [item["details"] for item in self.hub.records.values()]
        self.assertIn({"bucketSeconds": 300, "connections": 2, "kind": "domain", "rootDomain": "未识别",
                       "txBytes": 6, "rxBytes": 0, "unidentified": True, "category": "unidentified"}, rows)
        source_row = next(item for item in rows if item["kind"] == "source")
        self.assertEqual("192.0.2.11", source_row["source"])
        self.assertIsNone(source_row["uploadBytes"])

    def test_live_delta_updates_and_heartbeat_filter_sensitive_fields(self):
        source = self.build_db(sourced="bytes")
        token = self.root / "pseudonym"
        token.write_bytes(b"a" * 40)
        sync = ["sync", "--db", self.db, "--hub", self.endpoint, "--system-id", "fixture-system", "--state", self.state,
                "--collector-url", self.endpoint, "--sources", "pseudonym", "--pseudonym-key-file", token]
        self.cli(*sync)
        first = len(self.hub.records)
        initial = next(row for row in self.hub.records.values() if row["details"]["kind"] == "source")
        self.assertTrue(initial["label"].startswith("ip-"))
        self.assertEqual(0, initial["details"]["uploadBytes"])
        self.assertEqual(4, initial["details"]["downloadBytes"])
        source.execute("UPDATE traffic_buckets SET tx_bytes = tx_bytes + 10 WHERE root_domain = 'host0.example.test'")
        source.commit()
        self.cli(*sync)
        self.assertEqual(first, len(self.hub.records))
        self.assertEqual(10, next(item for item in self.hub.records.values()
                                  if item["label"] == "host0.example.test")["details"]["txBytes"])
        heartbeat = next(item for item in self.hub.records.values() if item["details"]["kind"] == "collector")
        self.assertEqual("ok", heartbeat["status"])
        self.assertIn("socketDrops", heartbeat["details"])
        self.assertNotIn("192.0.2.", json.dumps(list(self.hub.records.values())))

    def test_default_privacy_and_empty_window(self):
        self.build_db(sourced="bytes")
        with read_database(self.db) as db:
            schema = inspect_schema(db)
            rows = list(observations(db, schema, "fixture-system", self.start, self.start + 600))
            self.assertEqual({row["details"]["kind"] for row in rows}, {"domain"})
            self.assertEqual([utc(self.start), utc(self.start + 300)], [row["observedAt"] for row in rows])
            missing = list(observations(db, schema, "fixture-system", self.start + 600, self.start + 1200))
            self.assertEqual([], missing)

    def test_initial_schema_and_unknown_columns(self):
        source = self.build_db()
        with read_database(self.db) as db:
            self.assertEqual("domains-v1", inspect_schema(db))
        source.execute("ALTER TABLE recent_domains RENAME COLUMN ech_ext TO renamed_flag")
        source.commit()
        _, error = self.cli(*["migrate", "--db", self.db, "--dry-run"], expected=1)
        self.assertIn("recent_domains.ech_ext", error)

    def test_corrupt_input_has_no_backup_and_no_network(self):
        self.db.write_text("bad database")
        self.cli("snapshot", "--db", self.db, "--output", self.snapshot, expected=1)
        self.assertFalse(self.snapshot.exists())
        self.assertEqual(0, self.hub.posts)

    def test_collector_config_preserves_recognized_settings(self):
        self.build_db()
        config = self.root / "audit.env"
        config.write_text('VLESS_AUDIT_IFACE=eth0\nVLESS_AUDIT_INSTANCE_NAME="fixture host"\nOTHER_TOKEN=sensitive\n')
        protected = self.root / "audit-backup.env"
        self.cli("snapshot", "--db", self.db, "--output", self.snapshot, "--config", config, "--config-output", protected)
        self.assertEqual('VLESS_AUDIT_IFACE=eth0\nVLESS_AUDIT_INSTANCE_NAME="fixture host"\n', protected.read_text())
        self.assertEqual(0o600, protected.stat().st_mode & 0o777)

    def test_legacy_classification_rules_respect_exact_and_suffix_matches(self):
        source = self.root / "domain.rs"
        source.write_text("""Some(match domain {
            "something.test" | "example.test" => { ("Example", Ai) }
            _ if domain.ends_with(".hosting.test")
                || domain.ends_with(".cloud.test") => ("Example hosting", Cloud),
            _ => return None,
        })""")
        lookup = classifier(collector_catalog(source))
        self.assertEqual({"category": "ai", "serviceLabel": "Example"}, lookup("example.test"))
        self.assertEqual("cloud", lookup("a.cloud.test")["category"])
        self.assertEqual({}, lookup("cloud.test.example.test"))


if __name__ == "__main__":
    unittest.main()
