"""Mark or unmark items as important with the ``▲`` tag.

The Collection Tags column renders ``▲`` as a red chip ahead of the category
labels, so this tag needs no separate column turn on.

Usage:
    python mark_important.py --list                 # show what is marked
    python mark_important.py --add K1 K2 K3         # mark items
    python mark_important.py --remove K1            # unmark
    python mark_important.py --collections 深度学习  # mark a whole sub-collection
    python mark_important.py --collections 深度学习 --remove

Examples preview the changes. Append --apply to write through MCP.
--list only reports, so it is rejected when combined with --add / --remove /
--collections / --apply instead of silently listing and exiting 0.

Item keys are the 8-character Zotero keys shown in the column's tooltip and in
``zotero://select/library/items/<KEY>`` links.
"""
from __future__ import annotations

import argparse
import json
from zotero_snapshot import snapshot
import urllib.request
from pathlib import Path

ZOT = Path(r"E:\CodeProject\Zotero")
MCP_URL = "http://127.0.0.1:23120/mcp"
TAG = "▲"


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
    res, _ = mcp({"jsonrpc": "2.0", "id": 5, "method": "tools/call",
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
    return data


def items_in(collection_name):
    with snapshot(ZOT / "zotero.sqlite") as con:
        rows = con.execute(
            """
            SELECT i.key,
              (SELECT idv.value FROM itemData id
                 JOIN itemDataValues idv ON idv.valueID = id.valueID
                 JOIN fields f ON f.fieldID = id.fieldID
               WHERE id.itemID = i.itemID AND f.fieldName = 'title') AS title
            FROM collections c
            JOIN collectionItems ci ON ci.collectionID = c.collectionID
            JOIN items i ON i.itemID = ci.itemID
            JOIN itemTypes it ON it.itemTypeID = i.itemTypeID
            WHERE c.collectionName = ? AND it.typeName <> 'note'
            ORDER BY title
            """,
            (collection_name,),
        ).fetchall()
    return rows


def marked():
    with snapshot(ZOT / "zotero.sqlite") as con:
        rows = con.execute(
            """
            SELECT i.key,
              (SELECT idv.value FROM itemData id
                 JOIN itemDataValues idv ON idv.valueID = id.valueID
                 JOIN fields f ON f.fieldID = id.fieldID
               WHERE id.itemID = i.itemID AND f.fieldName = 'title') AS title
            FROM items i
            JOIN itemTags it ON it.itemID = i.itemID
            JOIN tags t ON t.tagID = it.tagID
            WHERE t.name = ?
            ORDER BY title
            """,
            (TAG,),
        ).fetchall()
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--add", nargs="*", default=None)
    parser.add_argument("--remove", nargs="*", default=None)
    parser.add_argument("--collections", nargs="*", default=None,
                        help="collection names to operate on as a group")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    if args.add is not None and args.remove is not None:
        parser.error("Use --add and --remove in separate invocations")
    if args.list:
        # --list only reports; letting it share an invocation with a write would
        # take the read branch and still exit 0, so the caller could not tell a
        # listing from a completed write.
        conflicts = [opt for opt, given in (
            ("--add", args.add is not None),
            ("--remove", args.remove is not None),
            ("--collections", args.collections is not None),
            ("--apply", args.apply),
        ) if given]
        if conflicts:
            parser.error("--list only prints the marked items and writes nothing; "
                         f"drop {', '.join(conflicts)} to list, or drop --list to write")
    if args.list or (not args.add and not args.remove and not args.collections):
        rows = marked()
        print(f"已标记 ▲ 的条目：{len(rows)}")
        for key, title in rows:
            print(f"  {key}  {(title or '')[:70]}")
        return 0

    targets = []
    if args.collections:
        for name in args.collections:
            found = items_in(name)
            print(f"{name}: {len(found)} 篇")
            targets.extend(k for k, _ in found)
    if args.add:
        targets.extend(args.add)
    removing = args.remove is not None
    if args.remove:
        targets.extend(args.remove)

    targets = sorted(set(targets))
    action = "remove" if removing else "add"
    print(f"将 {action} 标签 {TAG} → {len(targets)} 个条目")

    if not args.apply:
        print("\ndry run; pass --apply to write")
        return 0

    init, sid = mcp({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                     "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                                "clientInfo": {"name": "mark", "version": "1"}}})
    mcp({"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)

    ok = fail = 0
    for key in targets:
        res = call(sid, "write_tag", {"action": action, "itemKey": key, "tags": [TAG]})
        if res.get("success") is False:
            fail += 1
            print(f"  FAILED {key}: {str(res)[:100]}")
        else:
            ok += 1
    print(f"\n完成: 成功 {ok}  失败 {fail}")
    return int(fail > 0)


if __name__ == "__main__":
    raise SystemExit(main())
