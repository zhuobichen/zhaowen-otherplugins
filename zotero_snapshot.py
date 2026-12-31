"""Consistent SQLite copies for the three standalone Zotero utilities."""
from contextlib import closing, contextmanager
from pathlib import Path
import sqlite3
import tempfile
import time


def _copy(source, target):
    busy_since = None

    def check_busy(status, remaining, total):
        nonlocal busy_since
        if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            if busy_since is None:
                busy_since = time.monotonic()
            elif time.monotonic() - busy_since > 5:
                raise sqlite3.OperationalError("Zotero database busy. Close Zotero and retry.")
        else:
            busy_since = None

    uri = Path(source).resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as connection:
        connection.backup(target, pages=512, progress=check_busy, sleep=0.05)


@contextmanager
def snapshot(source):
    # SQLite's private temporary database disappears on close, even on errors.
    with closing(sqlite3.connect("")) as target:
        _copy(source, target)
        target.execute("PRAGMA query_only=ON")
        yield target


def verified_backup(source, parent):
    """Call under BEGIN IMMEDIATE, before the first mutation."""
    Path(parent).mkdir(exist_ok=True, parents=True)
    folder = Path(tempfile.mkdtemp(prefix="tags-", dir=parent))
    temp = folder / "pending.sqlite"
    with closing(sqlite3.connect(temp)) as target:
        _copy(source, target)
        if target.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise sqlite3.DatabaseError("Backup did not pass quick_check")
    temp.rename(folder / "zotero.sqlite")
    return folder
