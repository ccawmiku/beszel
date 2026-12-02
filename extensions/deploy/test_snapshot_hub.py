import hashlib
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest

snapshot = runpy.run_path(str(Path(__file__).with_name("snapshot-hub.py")))["snapshot"]


class HubSnapshotTest(unittest.TestCase):
    def test_snapshot_preserves_committed_wal_and_config(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source"
            source.mkdir()
            destination = Path(directory) / "backup"
            with sqlite3.connect(source / "data.db") as db:
                db.execute("PRAGMA journal_mode=WAL")
                db.execute("CREATE TABLE systems (id TEXT)")
                db.execute("INSERT INTO systems VALUES ('system001')")
                db.commit()
                (source / "config.yml").write_text("systems: []\n")
                self.assertEqual(snapshot(source)["databases"], {"data.db": {"systems": 1}})
                self.assertFalse(destination.exists())
                report = snapshot(source, destination)
                self.assertEqual(report["databases"], {"data.db": {"systems": 1}})
                self.assertEqual((destination / "config.yml").read_text(), "systems: []\n")
                self.assertFalse((destination / "data.db-wal").exists())
                self.assertEqual((destination / "data.db").stat().st_mode & 0o777, 0o600)
                manifest = json.loads((destination / "snapshot-sha256.json").read_text())
                self.assertEqual(manifest["data.db"], hashlib.sha256((destination / "data.db").read_bytes()).hexdigest())
                with self.assertRaises(FileExistsError):
                    snapshot(source, destination)
                self.assertTrue((destination / "data.db").exists())

    def test_corrupt_source_cleans_up_partial_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source"
            source.mkdir()
            (source / "data.db").write_bytes(b"corrupt-contents")
            destination = Path(directory) / "backup"
            with self.assertRaises(sqlite3.DatabaseError):
                snapshot(source, destination)
            self.assertFalse(destination.exists())
            self.assertTrue((source / "data.db").exists())
