"""Offline, synthetic SQLite fixtures. No Zotero process, library or MCP endpoint."""
import contextlib
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import zipfile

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
        stack.enter_context(patch.object(marks, 'ZOT', root))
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

    def test_list_combined_with_any_write_flag_is_rejected(self):
        # Before the guard, every case below matched `if args.list or ...`, so it
        # printed the marked items and returned 0 without touching MCP: the exit
        # status looked like a completed write.
        for flags in (['--add', 'X'], ['--remove', 'KEY'], ['--collections', 'leaf'],
                      ['--apply']):
            with self.subTest(flags=flags):
                error = io.StringIO()
                with patch('sys.argv', ['mark', '--list', *flags, '--apply']), \
                     contextlib.redirect_stderr(error), \
                     self.assertRaises(SystemExit) as raised:
                    marks.main()
                self.assertEqual(raised.exception.code, 2)
                self.assertIn('--list', error.getvalue())
        marks.mcp.assert_not_called()

    def test_list_alone_still_reports(self):
        output = io.StringIO()
        with patch('sys.argv', ['mark', '--list']), \
             patch.object(marks, 'marked', return_value=[('KEY', 'title')]) as marked, \
             contextlib.redirect_stdout(output):
            self.assertEqual(marks.main(), 0)
        marked.assert_called_once()
        self.assertIn('KEY', output.getvalue())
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

    def run_notes(self, *flags):
        with patch('sys.argv', ['notes', *flags]):
            return notes.main()

    def add_note(self, key, html):
        """A top-level (parentless) note plus its items row."""
        item = self.conn.execute('SELECT COALESCE(MAX(itemID),0)+1 FROM items').fetchone()[0]
        self.conn.execute("INSERT INTO items VALUES (?,?,?)", (item, 2, key))
        self.conn.execute("INSERT INTO itemNotes VALUES (?,NULL,?)", (item, html))
        self.conn.commit()

    def note_run(self, plan, *flags):
        """Run the note builder against a synthetic plan; return write_note/call mocks."""
        with patch.object(notes, 'discover', return_value=plan), \
             patch.object(notes, 'load', return_value=([], (1, 'COLKEY'))), \
             patch.object(notes, 'call', return_value={'data': {'noteKey': 'NEW'}}) as call:
            code = self.run_notes(*flags)
        return code, call

    @staticmethod
    def actions(call):
        """[(tool, arguments)] in call order."""
        return [(c.args[1], c.args[2]) for c in call.call_args_list]

    def test_hand_written_index_note_is_never_updated(self):
        self.add_note('HAND', '<h1>分类索引：leaf</h1><p>我的手工正文</p>')
        code, call = self.note_run([(1, '应用', 'leaf', 'leaf')], '--apply')
        self.assertEqual(code, 0)
        self.assertEqual([a for a in self.actions(call) if a[0] == 'write_note'], [])
        body = self.conn.execute(
            "SELECT note FROM itemNotes WHERE parentItemID IS NULL").fetchone()[0]
        self.assertIn('我的手工正文', body)

    def test_generated_index_note_is_updated_in_place(self):
        self.add_note('GEN',
                      '<h1>分类索引：leaf</h1>'
                      f'<p>{notes.GENERATED_MARK} —— 自动生成</p>'
                      '<p>本笔记由分类子集 leaf 自动汇总，共 1 篇。</p>')
        code, call = self.note_run([(1, '应用', 'leaf', 'leaf')], '--apply')
        self.assertEqual(code, 0)
        writes = [a for a in self.actions(call) if a[0] == 'write_note']
        self.assertEqual(len(writes), 1)
        self.assertEqual(writes[0][1]['action'], 'update')
        self.assertEqual(writes[0][1]['noteKey'], 'GEN')
        self.assertIn(notes.GENERATED_MARK, writes[0][1]['content'])
        self.assertEqual(set(writes[0][1]), {'action', 'noteKey', 'content'})
        tags = [t for tool, arg in self.actions(call) if tool == 'write_tag'
                for t in arg['tags']]
        self.assertIn(notes.GENERATED_TAG, tags)

    def test_generated_marker_tag_alone_is_enough(self):
        self.add_note('TAGGED', '<h1>分类索引：leaf</h1><p>旧版本</p>')
        self.conn.execute("INSERT INTO tags(name) VALUES (?)", (notes.GENERATED_TAG,))
        tag_id = self.conn.execute("SELECT tagID FROM tags WHERE name = ?",
                                   (notes.GENERATED_TAG,)).fetchone()[0]
        item = self.conn.execute("SELECT itemID FROM items WHERE key = 'TAGGED'").fetchone()[0]
        self.conn.execute("INSERT INTO itemTags VALUES (?,?,0)", (item, tag_id))
        self.conn.commit()
        code, call = self.note_run([(1, '应用', 'leaf', 'leaf')], '--apply')
        self.assertEqual(code, 0)
        writes = [a for a in self.actions(call) if a[0] == 'write_note']
        self.assertEqual([w[1]['noteKey'] for w in writes], ['TAGGED'])

    def test_nested_h1_markup_still_identified(self):
        # Zotero may re-serialise a heading with inline tags inside it; a marker
        # note must stay updatable, otherwise every run would duplicate it.
        self.add_note('SPAN',
                      '<h1><span>分类索引：leaf</span></h1>'
                      f'<p>{notes.GENERATED_MARK}</p>')
        code, call = self.note_run([(1, '应用', 'leaf', 'leaf')], '--apply')
        self.assertEqual(code, 0)
        writes = [a for a in self.actions(call) if a[0] == 'write_note']
        self.assertEqual([w[1]['noteKey'] for w in writes], ['SPAN'])

    def test_legacy_unmarked_index_note_is_skipped_without_adopt(self):
        self.add_note('LEGACY',
                      '<h1>分类索引：leaf</h1>'
                      '<p>本笔记由分类子集 leaf 自动汇总，共 1 篇。</p>'
                      '<h2>文献列表</h2>')
        code, call = self.note_run([(1, '应用', 'leaf', 'leaf')], '--apply')
        self.assertEqual(code, 0)
        self.assertEqual(self.actions(call), [])
        body = self.conn.execute(
            "SELECT note FROM itemNotes WHERE parentItemID IS NULL").fetchone()[0]
        self.assertIn('自动汇总', body)

    def test_adopt_takes_over_only_structurally_generated_notes(self):
        self.add_note('LEGACY',
                      '<h1>分类索引：leaf</h1>'
                      '<p>本笔记由分类子集 leaf 自动汇总，共 1 篇。</p>'
                      '<h2>文献列表</h2>')
        self.add_note('HAND', '<h1>分类索引：other</h1><p>我的手工正文</p>')
        plan = [(1, '应用', 'leaf', 'leaf'), (2, '应用', 'other', 'other')]
        code, call = self.note_run(plan, '--adopt', '--apply')
        self.assertEqual(code, 0)
        writes = [a for a in self.actions(call) if a[0] == 'write_note']
        self.assertEqual(len(writes), 1)
        self.assertEqual(writes[0][1]['noteKey'], 'LEGACY')

    def test_mcp_error_is_not_success(self):
        for module in [marks, notes]:
            module.mcp.return_value = ({"error": {"code": -1}}, 'mock')
            with self.assertRaises(RuntimeError):
                module.call('mock', 'test', {})


class XpiPackageTests(unittest.TestCase):
    """The committed .xpi must be the current build, not a stale archive.

    The retired 23.3.2 package stored its entries as ``chrome\\content\\...`` and
    kept the old ``zhaowen-skill`` homepage. ``ZipInfo.filename`` is normalised
    to forward slashes by the stdlib, so only ``orig_filename`` shows what the
    archive really contains.
    """

    root = Path(__file__).resolve().parent

    def packaged(self):
        manifest = json.loads((self.root / "manifest.json").read_text(encoding="utf-8-sig"))
        path = self.root / "dist" / f"collection-tags-{manifest['version']}.xpi"
        if not path.exists():
            self.skipTest(f"not built yet: {path}")
        archive = zipfile.ZipFile(path)
        self.addCleanup(archive.close)
        return manifest, archive

    def test_entries_use_forward_slashes(self):
        _, archive = self.packaged()
        entries = [info.orig_filename for info in archive.infolist()]
        self.assertEqual([name for name in entries if "\\" in name], [])
        self.assertIn("manifest.json", entries)
        self.assertIn("bootstrap.js", entries)

    def test_packaged_manifest_matches_source(self):
        manifest, archive = self.packaged()
        packaged = json.loads(archive.read("manifest.json").decode("utf-8-sig"))
        self.assertEqual(packaged["version"], manifest["version"])
        self.assertEqual(packaged["homepage_url"], manifest["homepage_url"])
        for icon in manifest["icons"].values():
            self.assertIn(icon, archive.namelist())

    def test_archive_extracts(self):
        _, archive = self.packaged()
        self.assertIsNone(archive.testzip())


if __name__ == '__main__':
    unittest.main()
