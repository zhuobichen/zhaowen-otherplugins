"""Generate one index note per classification sub-collection.

Usage:
    python make_index_notes.py                 # dry run: show what would change
    python make_index_notes.py --apply         # write / update the notes
    python make_index_notes.py --only 深度学习 --apply
    python make_index_notes.py --only "综述 > 机器学习" --apply
    python make_index_notes.py --adopt --apply   # take over pre-marker notes

Each note lists every item in the sub-collection with a clickable
``zotero://select/library/items/KEY`` link and a one-paragraph summary taken
from that item's own note.

Summary rules (v2 — fixes hard-cut mid-sentence):
  * drop the boilerplate header (``摘要笔记｜``, ``年份：``, ``来源：``, ``分类：``)
  * prefer the body after ``核心贡献`` / ``核心结论`` / ``主要发现`` / ``主要结果``
  * keep whole sentences up to ``SUMMARY_LIMIT`` chars, then append ``…``
    only when something was actually dropped

Sub-collections are discovered from the database (no hardcoded list), keyed by
collectionID, so two collections that share a name (``方法 > 机器学习`` and
``综述 > 机器学习``) no longer collide.

Identifying our own notes (v3 — never overwrite somebody else's note):
  A top-level note is only rewritten when ALL of these hold:
    1. its first heading is exactly ``分类索引：<label>``;
    2. ``<label>`` is a label this run actually plans to write;
    3. it carries the generation marker — the body line ``make_index_notes:generated``
       or the tag ``make_index_notes/generated``, both written by this script.
  Notes that look like an index note but carry no marker are reported and left
  untouched (a hand-written note may legitimately contain the string). They also
  block creating a new note for that label, so no duplicates appear.
  Legacy notes written before the marker existed can be taken over in place with
  ``--adopt``, which additionally requires the body to carry this script's own
  structure (``自动汇总`` + ``文献列表``). Hand-written text never matches that.

Idempotent: an existing marked index note is updated in place rather than
duplicated.
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
from zotero_snapshot import snapshot
import urllib.request
from pathlib import Path

ZOT = Path(r"E:\CodeProject\Zotero")
MCP_URL = "http://127.0.0.1:23120/mcp"
TAG = "分类索引"
SUMMARY_LIMIT = 320

# Machine-readable proof that a note was written by this script. A top-level
# note is only ever updated in place when it carries one of these.
GENERATED_MARK = "make_index_notes:generated"
GENERATED_TAG = "make_index_notes/generated"
LABEL_PREFIX = "分类索引："

# First heading of a note, whether it is stored HTML or still-markdown text.
HEADING = re.compile(r"<h1[^>]*>(.*?)</h1>|^[ \t]*#[ \t]+([^\n]*)$", re.I | re.M | re.S)

# Phrases only build() emits: the structural half of the legacy (--adopt) check,
# so a hand-written note that merely repeats the label is never taken over.
BODY_SIGNATURE = ("自动汇总", "文献列表")

# Top-level containers we index under. Sub-collections of anything else are ignored.
ROOTS = ("应用", "方法", "综述")

# Marker that starts the substantive part of a note.
BODY_MARKERS = ("核心贡献", "核心结论", "主要发现", "主要结果", "核心摘要", "一句话")

# Sentence terminators: Chinese punctuation, or ". " before a capital / end.
SENT_END = re.compile(r"[。！？；!?;]|\.(?=\s|$)")


def strip_html(html: str) -> str:
    text = re.sub(r"<[^>]+>", " ", html or "")
    text = text.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
    return re.sub(r"\s+", " ", text).strip()


def drop_boilerplate(text: str) -> str:
    """Remove the 摘要笔记 header and the 年份/来源/分类 metadata run-in."""
    # Remove leading "摘要笔记｜作者 (年) 标题"
    text = re.sub(r"^摘要笔记[｜|]\s*", "", text)
    # Prefer the body after the first marker
    for marker in BODY_MARKERS:
        idx = text.find(marker)
        if idx != -1:
            return text[idx + len(marker):].lstrip(" ：:，,。")
    # Fallback: cut everything through the last "分类 ：... " segment
    m = re.search(r"分类\s*[:：][^。]{0,40}?[。\s]", text)
    if m:
        return text[m.end():].strip()
    return text


def first_heading(html: str) -> str:
    """Text of the note's first heading (``<h1>`` in HTML, or a leading ``# ``)."""
    m = HEADING.search(html or "")
    if not m:
        return ""
    raw = m.group(1) if m.group(1) is not None else m.group(2)
    return strip_html(raw).strip()


def heading_label(html: str):
    """Label when the *first* heading is ``分类索引：<label>``, else ``None``."""
    text = first_heading(html)
    for prefix in (LABEL_PREFIX, "分类索引:"):
        if text.startswith(prefix):
            return text[len(prefix):].strip()
    return None


def body_looks_generated(html: str) -> bool:
    """True only when the body carries this script's own fixed phrases."""
    text = strip_html(html)
    return all(phrase in text for phrase in BODY_SIGNATURE)


def note_tags(con, item_id: int) -> set:
    """Tags of one note; empty when the tag tables are not readable."""
    try:
        rows = con.execute(
            "SELECT t.name FROM itemTags it JOIN tags t ON t.tagID = it.tagID "
            "WHERE it.itemID = ?", (item_id,))
        return {row[0] for row in rows}
    except sqlite3.Error:
        return set()


def scan_existing(con, known_labels):
    """Classify every live top-level note into ours / not-provably-ours.

    Returns ``(owned, candidates, duplicates)``:

    ``owned``       ``{label: noteKey}`` — marker present, safe to update.
    ``candidates``  ``[{'key', 'label', 'generated'}]`` — looks like an index note
                    but has no marker; never overwritten, only reported.
    ``duplicates``  ``[(label, noteKey)]`` — extra owned notes sharing a label.
    """
    owned, candidates, duplicates = {}, [], []
    labels = set(known_labels)
    for item_id, key, note in con.execute("""
        SELECT i.itemID, i.key, n.note FROM items i
        JOIN itemNotes n ON n.itemID = i.itemID
        WHERE n.parentItemID IS NULL
          AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID = i.itemID)
    """):
        html = note or ""
        # The note body is HTML, so a label containing ">" comes back as "&gt;";
        # heading_label() unescapes before comparing.
        label = heading_label(html)
        if not label or label not in labels:
            continue
        if GENERATED_MARK not in html and GENERATED_TAG not in note_tags(con, item_id):
            candidates.append({"key": key, "label": label,
                               "generated": body_looks_generated(html)})
        elif label in owned:
            duplicates.append((label, key))
        else:
            owned[label] = key
    return owned, candidates, duplicates


def summarize(html: str, limit: int = SUMMARY_LIMIT) -> str:
    """One-paragraph summary that never stops mid-sentence."""
    text = drop_boilerplate(strip_html(html))
    if not text:
        return ""
    if len(text) <= limit:
        return text
    window = text[: limit + 80]
    # Walk sentence ends inside the limit and keep the last one
    last = None
    for m in SENT_END.finditer(window):
        if m.end() <= limit:
            last = m.end()
        else:
            break
    if last and last >= limit * 0.4:
        return text[:last].rstrip() + " …"
    # No usable sentence boundary — cut on a word boundary and flag it
    cut = window.rfind(" ", 0, limit)
    cut = cut if cut > limit * 0.6 else limit
    return text[:cut].rstrip(" ，,") + " …"


def discover(con) -> list[tuple[int, str, str, str]]:
    """Return every indexable sub-collection as (id, root, name, label)."""
    cur = con.cursor()
    roots = {name: cid for cid, name in
             cur.execute("SELECT collectionID, collectionName FROM collections")
             if name in ROOTS}
    out = []
    names = {}
    for cid, name, parent in cur.execute(
            "SELECT collectionID, collectionName, parentCollectionID FROM collections"):
        if parent in roots.values():
            root = next(r for r, i in roots.items() if i == parent)
            out.append([cid, root, name])
            names.setdefault(name, []).append(cid)
    # Disambiguate duplicate leaf names by prefixing the root
    result = []
    for cid, root, name in out:
        label = name if len(names[name]) == 1 else f"{root} > {name}"
        result.append((cid, root, name, label))
    result.sort(key=lambda x: (ROOTS.index(x[1]), x[2]))
    return result


def load(con, collection_id: int):
    cur = con.cursor()
    rows = cur.execute(
        """
        SELECT i.key,
          (SELECT idv.value FROM itemData id
             JOIN itemDataValues idv ON idv.valueID = id.valueID
             JOIN fields f ON f.fieldID = id.fieldID
           WHERE id.itemID = i.itemID AND f.fieldName = 'title') AS title,
          (SELECT idv.value FROM itemData id
             JOIN itemDataValues idv ON idv.valueID = id.valueID
             JOIN fields f ON f.fieldID = id.fieldID
           WHERE id.itemID = i.itemID AND f.fieldName = 'date') AS date,
          (SELECT n.note FROM itemNotes n
             WHERE n.parentItemID = i.itemID LIMIT 1) AS note
        FROM collectionItems ci
        JOIN items i ON i.itemID = ci.itemID
        JOIN itemTypes it ON it.itemTypeID = i.itemTypeID
        WHERE ci.collectionID = ? AND it.typeName <> 'note'
        ORDER BY CASE WHEN date IS NULL OR date = '' THEN 1 ELSE 0 END, date, i.key
        """,
        (collection_id,),
    ).fetchall()
    col = cur.execute("SELECT collectionID, key FROM collections WHERE collectionID = ?",
                      (collection_id,)).fetchone()
    return rows, col


def build(label: str, rows) -> str:
    note_has = [r for r in rows if r[3]]
    no_date = [r for r in rows if not (r[2] or "").strip()]
    lines = [
        f"# 分类索引：{label}",
        "",
        f"{GENERATED_MARK} —— 本笔记由 make_index_notes.py 生成，"
        "重复运行会覆盖更新，请勿在正文里保留手工修改。",
        "",
        f"本笔记由分类子集 `{label}` 自动汇总，共 {len(rows)} 篇。点击标题跳转到条目。",
        "",
        f"- 有笔记：{len(note_has)} 篇",
        f"- 无笔记：{len(rows) - len(note_has)} 篇",
    ]
    if no_date:
        lines.append(f"- 缺日期字段：{len(no_date)} 篇（元数据待补）")
    lines += ["", "## 文献列表", ""]
    for key, title, date, note in rows:
        digits = re.findall(r"(?:19|20)\d{2}", date or "")
        year = digits[0] if digits else "—"
        safe = (title or key).replace("[", "(").replace("]", ")")
        lines.append(f"### {year} · [{safe}](zotero://select/library/items/{key})")
        lines.append("")
        summary = summarize(note) if note else ""
        lines.append(f"*{summary}*" if summary else "*(暂无笔记)*")
        lines.append("")
    return "\n".join(lines)


def mcp(payload, session=None):
    headers = {"Content-Type": "application/json",
               "Accept": "application/json, text/event-stream"}
    if session:
        headers["Mcp-Session-Id"] = session
    req = urllib.request.Request(MCP_URL, data=json.dumps(payload).encode(),
                                 headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=60) as resp:
        raw = resp.read().decode("utf-8", "ignore")
        sid = resp.headers.get("Mcp-Session-Id") or session
    if not raw.strip():
        return {}, sid
    if raw.startswith(("event:", "id:")):
        for line in raw.splitlines():
            if line.startswith("data:"):
                raw = line[5:].strip()
                break
    return json.loads(raw), sid


def call(session, tool, arguments):
    res, _ = mcp({"jsonrpc": "2.0", "id": 9, "method": "tools/call",
                  "params": {"name": tool, "arguments": arguments}}, session)
    result = res.get("result")
    if res.get("error") or not isinstance(result, dict) or result.get("isError"):
        raise RuntimeError(f"{tool}: MCP request failed")
    try:
        data = json.loads(result["content"][0]["text"])
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise RuntimeError(f"{tool}: invalid MCP response") from exc
    if not isinstance(data, dict) or not data or data.get("error"):
        raise RuntimeError(f"{tool}: invalid or unsuccessful result")
    if data.get("success") is False:
        raise RuntimeError(f"{tool}: write failed")
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--only", help="single sub-collection name or 'root > name'")
    parser.add_argument("--adopt", action="store_true",
                        help="take over pre-marker index notes whose body still "
                             "matches this script's own structure")
    args = parser.parse_args()

    with snapshot(ZOT / "zotero.sqlite") as con:
        subs = discover(con)
        if args.only:
            subs = [s for s in subs if args.only in (s[2], s[3])]
            if not subs:
                print(f"no sub-collection matched {args.only!r}")
                return 1

        plan = []
        for cid, root, name, label in subs:
            rows, col = load(con, cid)
            plan.append({"id": cid, "root": root, "name": name,
                         "label": label, "rows": rows, "collection": col})
            print(f"{label:28s} {len(rows):3d} 篇  collection={col[0] if col else '?'} key={col[1] if col else '?'}")

        # Locate existing index notes straight from the database. Only notes that
        # carry our generation marker are ever rewritten; anything else that looks
        # like an index note is reported and left untouched (a person may
        # legitimately write "分类索引：<label>" by hand).
        existing, candidates, duplicates = scan_existing(
            con, [d["label"] for d in plan])

        planned = {d["label"] for d in plan}
        blocked = {}
        for cand in candidates:
            label, key = cand["label"], cand["key"]
            if args.adopt and cand["generated"]:
                if label in existing and args.apply and label in planned:
                    raise RuntimeError("Multiple notes for the same label. "
                                       "Resolve duplicates first.")
                existing[label] = key
                print(f"  采纳旧索引笔记（--adopt）{label} -> {key}")
                continue
            blocked.setdefault(label, []).append(key)
            why = ("正文结构与本脚本不符，--adopt 也不采纳" if args.adopt
                   else "无生成标记，不覆盖")
            print(f"  跳过疑似非脚本索引笔记：{label} key={key}（{why}）")
        for label, key in duplicates:
            if args.apply and label in planned:
                raise RuntimeError("Multiple notes for the same label. "
                                   "Resolve duplicates first.")
            print(f"  重复索引笔记：{label} key={key}")
        if blocked:
            print("  以下 label 本次不新建笔记，以免与已有笔记重复："
                  + ", ".join(sorted(blocked)))
            print(f"  若确认那是本脚本生成的旧笔记：在正文加一行 {GENERATED_MARK} "
                  f"或打上标签 {GENERATED_TAG}，")
            print("  或显式加 --adopt 让脚本按正文结构判定后接管。")
    print(f"\n已有索引笔记: {len(existing)} 个")

    if not args.apply:
        print("\ndry run; pass --apply to write")
        return 0

    init, sid = mcp({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                     "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                                "clientInfo": {"name": "batch", "version": "1"}}})
    mcp({"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)

    failed = 0
    for data in plan:
        label = data["label"]
        if label in blocked:
            print(f"  {label:28s} SKIPPED（已有未标记的疑似笔记，见上面的提示）")
            continue
        note = build(label, data["rows"])
        title_key = existing.get(label)
        if title_key:
            call(sid, "write_note", {"action": "update", "noteKey": title_key,
                                     "content": note})
            key, action = title_key, "updated"
        else:
            res = call(sid, "write_note", {"action": "create", "content": note})
            key = res.get("data", {}).get("noteKey")
            action = "created"
        if not key:
            failed += 1
            print(f"  {label}: FAILED")
            continue
        if data["collection"]:
            call(sid, "add_items_to_collection",
                 {"collectionKey": data["collection"][1], "itemKeys": [key]})
        call(sid, "write_tag", {"action": "add", "itemKey": key, "tags": [TAG]})
        call(sid, "write_tag", {"action": "add", "itemKey": key,
                                "tags": [GENERATED_TAG]})
        print(f"  {label:28s} {action} {key}  ({len(note)} chars)")
    return int(failed > 0)


if __name__ == "__main__":
    raise SystemExit(main())
