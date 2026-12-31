"""Offline, synthetic SQLite fixtures. No Zotero process, library or MCP endpoint."""
import contextlib
import io
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import make_index_notes as notes
import mark_important as marks
import sync_collections_to_tags as sync


class ZoteroTests(unittest.TestCase):
    def setUp(self):
        stack = self.stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.db = root / "zotero.sqlite"
        self.backups = root / "backups"
        self.conn = stack.enter_context(contextlib.closing(sqlite3.connect(self.db)))
        self.conn.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE collections(collectionID, collectionName, parentCollectionID);
            CREATE TABLE collectionItems(itemID, collectionID);
            CREATE TABLE itemTypes(itemTypeID, typeName);
            CREATE TABLE items(itemID, itemTypeID, key);
            CREATE TABLE itemTags(itemID, tagID, type);
            CREATE TABLE tags(tagID INTEGER PRIMARY KEY, name TEXT UNIQUE);
            CREATE TABLE itemNotes(itemID, parentItemID, note);
            CREATE TABLE deletedItems(itemID);
            INSERT INTO items VALUES (1,1,'KEY');
            INSERT INTO itemTypes VALUES (1,'book');
            INSERT INTO tags(name) VALUES ('manual');
            INSERT INTO itemTags VALUES (1,1,0);
            INSERT INTO collections VALUES (1,'leaf',NULL);
            INSERT INTO collectionItems VALUES (1,1);
        """)
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
        stack.enter_context(patch.multiple(sync, DB=str(self.db), BACKUP_DIR=str(self.backups)))
        stack.enter_context(patch.object(sync, 'CACHE_DIR', str(root / 'cache'), create=True))
        stack.enter_context(patch.object(sync, 'zotero_running', return_value=False))
        stack.enter_context(patch.object(notes, 'ZOT', root))
        stack.enter_context(patch.object(notes, 'discover', return_value=[]))
        stack.enter_context(patch.object(notes, 'mcp', return_value=({}, 'mock')))
        stack.enter_context(patch.object(marks, 'mcp', return_value=({}, 'mock')))

    def run_sync(self, *flags):
        with patch('sys.argv', ['sync', *flags]):
            return sync.main()

    def test_failure_to_open_source_never_reuses_stale_cache(self):
        self.assertEqual(self.run_sync(), 0)
        with patch.object(sync, 'DB', str(self.db.parent / 'gone')):
            with self.assertRaises(sqlite3.OperationalError):
                self.run_sync()

    def test_readonly_wal_and_independent_snapshots(self):
        from zotero_snapshot import snapshot
        with snapshot(self.db) as first:
            self.conn.execute("INSERT INTO tags(name) VALUES ('new')")
            self.conn.commit()
            self.conn.execute("INSERT INTO tags(name) VALUES ('uncommitted')")
            with snapshot(self.db) as second:
                sql = 'SELECT COUNT(*) FROM tags'
                self.assertEqual(first.execute(sql).fetchone()[0], 1)
                self.assertEqual(second.execute(sql).fetchone()[0], 2)
                with self.assertRaises(sqlite3.OperationalError):
                    second.execute("DELETE FROM tags")

    def test_unique_verified_backups_and_preserved_manual_tags(self):
        self.assertEqual(self.run_sync('--apply'), 0)
        self.conn.execute("UPDATE collections SET collectionName='changed'")
        self.conn.commit()
        self.assertEqual(self.run_sync('--apply'), 0)
        paths = list(self.backups.rglob("zotero.sqlite"))
        self.assertEqual(len(paths), 2)
        counts = []
        for path in paths:
            with contextlib.closing(sqlite3.connect(path)) as backup:
                self.assertEqual(backup.execute("PRAGMA quick_check").fetchone(), ("ok",))
                counts.append(backup.execute("SELECT COUNT(*) FROM itemTags").fetchone()[0])
        self.assertEqual(sorted(counts), [1, 2])
        self.assertEqual(set(self.conn.execute("SELECT name FROM tags JOIN itemTags USING(tagID)")),
                         {('manual',), ('分类/changed',)})

    def test_changed_plan_stops_before_writing(self):
        original = sync.build_plan
        def drift(connection):
            result = original(connection)
            if drift.first:
                drift.first = False
                self.conn.execute("UPDATE collections SET collectionName='changed'")
                self.conn.commit()
            return result
        drift.first = True
        with patch.object(sync, "build_plan", side_effect=drift):
            self.assertNotEqual(self.run_sync('--apply'), 0)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM itemTags").fetchone()[0], 1)

    def test_ignored_insert_does_not_report_success(self):
        self.conn.execute("CREATE TRIGGER skip BEFORE INSERT ON itemTags BEGIN SELECT RAISE(IGNORE); END")
        self.assertNotEqual(self.run_sync('--apply'), 0)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM tags").fetchone()[0], 1)

    def test_dry_run_no_mcp(self):
        with patch('sys.argv', ['notes']):
            self.assertEqual(notes.main(), 0)
        notes.mcp.assert_not_called()

    def test_mark_operations_cannot_reverse_each_other(self):
        with patch('sys.argv', ['mark', '--add', 'X', '--remove', 'Y', '--apply']):
            with self.assertRaises(SystemExit):
                marks.main()
        marks.mcp.assert_not_called()

    def test_documented_collection_remove_uses_remove(self):
        with patch('sys.argv', ['mark', '--collections', 'leaf', '--remove', '--apply']), \
             patch.object(marks, 'items_in', return_value=[('KEY', 'title')]), \
             patch.object(marks, 'call', return_value={'success': False}) as call:
            self.assertNotEqual(marks.main(), 0)
            self.assertEqual(call.call_args.args[2]["action"], "remove")

    def test_backup_failure_prevents_any_changes(self):
        with patch.object(sync, 'verified_backup', side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.run_sync('--apply')
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM tags").fetchone()[0], 1)
        self.conn.execute('BEGIN IMMEDIATE')
        self.conn.rollback()

    def test_process_check_failure_stops_writes(self):
        sync.zotero_running.return_value = None
        self.assertNotEqual(self.run_sync('--apply'), 0)
        self.assertFalse(self.backups.exists())

    def test_mcp_error_is_not_success(self):
        for module in [marks, notes]:
            module.mcp.return_value = ({"error": {"code": -1}}, 'mock')
            with self.assertRaises(RuntimeError):
                module.call('mock', 'test', {})


if __name__ == '__main__':
    unittest.main()
