"""Generate one index note per classification sub-collection.

Usage:
    python make_index_notes.py                 # dry run: show what would change
    python make_index_notes.py --apply         # write / update the notes
    python make_index_notes.py --only 深度学习 --apply
    python make_index_notes.py --only "综述 > 机器学习" --apply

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

Idempotent: an existing ``分类索引：<label>`` note is updated in place rather
than duplicated.
"""
from __future__ import annotations

import argparse
import json
import re
from zotero_snapshot import snapshot
import urllib.request
from pathlib import Path

ZOT = Path(r"E:\CodeProject\Zotero")
MCP_URL = "http://127.0.0.1:23120/mcp"
TAG = "分类索引"
SUMMARY_LIMIT = 320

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

        # Locate existing index notes straight from the database.
        # The note body is HTML, so a label containing ">" comes back as "&gt;";
        # unescape before matching or every run would create a duplicate.
        existing = {}
        for key, note in con.execute("""
            SELECT i.key, n.note FROM items i
            JOIN itemNotes n ON n.itemID = i.itemID
            WHERE n.parentItemID IS NULL
              AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID = i.itemID)
        """):
            m = re.search(r"分类索引：([^<\n]+)", note or "")
            if m:
                label = (m.group(1).strip()
                         .replace("&gt;", ">").replace("&lt;", "<").replace("&amp;", "&"))
                if label in existing and args.apply and any(d["label"] == label for d in plan):
                    raise RuntimeError("Multiple notes for the same label. Resolve duplicates first.")
                existing[label] = key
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
        print(f"  {label:28s} {action} {key}  ({len(note)} chars)")
    return int(failed > 0)


if __name__ == "__main__":
    raise SystemExit(main())
