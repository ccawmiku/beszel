import copy
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from migrate_state import (
    digest, d1_sql, local_import, normalize, read_source, rollback, stored_state, parse_json,
)


class MigrationTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.legacy = {
            "lastUpdate": 1700000180,
            "overallUp": 0,
            "overallDown": 1,
            "incident": {"demo": [
                {"start": [1700000000], "end": 1700000000, "error": ["dummy"]},
                {"start": [1700000060, 1700000120], "end": None, "error": ["HTTP status", "timeout"]},
            ]},
            "latency": {"demo": [
                {"time": 1700000000, "loc": "TEST", "ping": 0},
                {"time": 1700000060, "loc": "TEST", "ping": 252},
                {"time": 1700000180, "loc": "TEST2", "ping": 65535},
            ]},
        }

    def test_kv_preflight_sqlite_verify_and_idempotent_replay(self):
        source = self.directory / "kv.json"
        source.write_text(json.dumps({"state": json.dumps(self.legacy)}))
        normalized, counts, version = normalize(*read_source(source))
        self.assertEqual(version, "kv-legacy")
        self.assertEqual(counts, {"monitors": 1, "incidentRecords": 2, "incidents": 1, "latencySamples": 3})
        self.assertEqual(normalized["latency"]["demo"]["ping"], "0000fc00ffff")
        self.assertEqual(normalized["latency"]["demo"]["loc"], {"v": ["TEST", "TEST2"], "c": [2, 1]})
        destination = self.directory / "new.sqlite"
        self.assertEqual(local_import(destination, normalized, None), "imported")
        self.assertEqual(local_import(destination, normalized, None), "already-imported")
        self.assertEqual(digest(normalize(*read_source(destination))[0]), digest(normalized))
        self.assertEqual(json.loads(source.read_text())["state"], json.dumps(self.legacy))

    def test_d1_sql_import_backup_and_rollback(self):
        original = normalize("kv-json", self.legacy)[0]
        sql = self.directory / "old-d1.sql"
        d1_sql(sql, original)
        from_export, counts, version = normalize(*read_source(sql))
        self.assertEqual((from_export, counts["latencySamples"], version), (original, 3, "d1-segmented-v1"))
        destination = self.directory / "current.sqlite"
        local_import(destination, from_export, None)
        modified = copy.deepcopy(from_export)
        modified["lastUpdate"] += 60
        with self.assertRaisesRegex(ValueError, "pass --backup"):
            local_import(destination, modified, None)
        backup = self.directory / "before.sqlite"
        self.assertEqual(local_import(destination, modified, backup), "imported")
        self.assertEqual(digest(normalize(*read_source(backup))[0]), digest(original))
        rollback(destination, backup, digest(modified))
        with sqlite3.connect(destination) as conn:
            self.assertEqual(parse_json(stored_state(conn)[1]), original)

    def test_rejects_corruption_and_truncated_payload_without_filling_gaps(self):
        compact = normalize("kv-json", self.legacy)[0]
        compact["latency"]["demo"]["ping"] = ""
        with self.assertRaises(ValueError):
            normalize("d1-state", compact)
        invalid_sql = self.directory / "invalid.sql"
        invalid_sql.write_text("ATTACH DATABASE 'unexpected.sqlite' AS unexpected;")
        with self.assertRaises(sqlite3.DatabaseError):
            read_source(invalid_sql)
        malformed = self.directory / "bad.json"
        malformed.write_text('{"state":{},"state":{}}')
        with self.assertRaisesRegex(ValueError, "duplicate JSON key"):
            read_source(malformed)


if __name__ == "__main__":
    unittest.main()
