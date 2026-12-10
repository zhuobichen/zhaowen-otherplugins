/* Paper Suite — Relevance: score library items against YOUR paper via an
 * OpenAI-compatible chat completion endpoint.
 *
 * Design notes (same ground truth as the other two modules):
 *   - No hard-coded paths. Everything the user must supply (endpoint, key,
 *     model, the baseline manuscript) lives in Zotero prefs under
 *     `extensions.paper-suite.*`, so the .xpi carries no personal data and any
 *     user can fill their own in.
 *   - Scores are cached on disk under the Zotero data directory, not in
 *     prefs: a 400-item library would bloat prefs.js.
 *   - The column is registered hidden by default; the user opts in from the
 *     header context menu.
 *   - Column label must stay ASCII ("Relevance"): non-ASCII labels get mangled
 *     by the tree. Cell content may be Chinese.
 */

var PS_RC_LOG = "paper-suite.log";

/** <dataDir>/paper-suite as an nsIFile, or null. */
function psSuiteDir(create) {
  try {
    var d = Zotero.File.pathToFile(Zotero.DataDirectory.dir);
    d.append("paper-suite");
    if (create && !d.exists()) {
      try { d.create(Ci.nsIFile.DIRECTORY_TYPE, 0o755); } catch (e) {}
    }
    return d;
  } catch (e) { return null; }
}

function psFileIn(name) {
  var d = psSuiteDir(true);
  if (!d) return null;
  var f = d.clone();
  f.append(name);
  return f;
}

function rcLog(msg) {
  var line = "[relevance] " + msg + "\n";
  try { Zotero.debug("[paper-suite]" + line); } catch (e) {}
  try {
    var file = psFileIn("relevance.log");
    if (!file) return;
    var stream = Cc["@mozilla.org/network/file-output-stream;1"]
      .createInstance(Ci.nsIFileOutputStream);
    stream.init(file, 0x02 | 0x08 | 0x10, 0o644, 0);
    var bytes = new TextEncoder().encode(new Date().toISOString() + " " + line);
    stream.write(String.fromCharCode.apply(null, Array.from(bytes)), bytes.length);
    stream.close();
  } catch (e) { /* logging must never break the plugin */ }
}

/* ------------------------------------------------------------------ config */

var PS_PREF = "extensions.paper-suite.";
var PS_DEFAULT_BASE = "https://api.openai.com/v1";
var PS_DEFAULT_MODEL = "gpt-4o-mini";
var PS_DEFAULT_TIMEOUT = 90;

function prefGet(name, fallback) {
  try {
    var v = Zotero.Prefs.get(PS_PREF + name, true);
    if (v === undefined || v === null || v === "") return fallback;
    return v;
  } catch (e) {
    return fallback;
  }
}

function prefSet(name, value) {
  try { Zotero.Prefs.set(PS_PREF + name, value, true); } catch (e) {}
}

function readConfig() {
  return {
    baseURL: String(prefGet("api.baseURL", PS_DEFAULT_BASE)).trim(),
    key: String(prefGet("api.key", "")).trim(),
    model: String(prefGet("api.model", PS_DEFAULT_MODEL)).trim(),
    timeout: Number(prefGet("api.timeout", PS_DEFAULT_TIMEOUT)) || PS_DEFAULT_TIMEOUT,
    baseline: String(prefGet("baseline", "")).trim(),
  };
}

/* ------------------------------------------------------------ score store */

var PS_STORE = null;

function storeDir() {
  var d = psSuiteDir(true);
  return d ? d.path : "";
}

function storePath() {
  var f = psFileIn("relevance.json");
  return f ? f.path : "";
}

async function ensureStoreDir() {
  psSuiteDir(true);
}

async function loadStore() {
  if (PS_STORE) return PS_STORE;
  PS_STORE = { version: 1, scores: {} };
  try {
    var text = await Zotero.File.getContentsAsync(storePath());
    var j = JSON.parse(text);
    if (j && typeof j === "object" && j.scores) PS_STORE = j;
  } catch (e) {
    /* first run: no file yet */
  }
  return PS_STORE;
}

async function saveStore() {
  try {
    await ensureStoreDir();
    await Zotero.File.putContentsAsync(storePath(), JSON.stringify(PS_STORE, null, 1));
    rcLog("store saved, " + Object.keys(PS_STORE.scores).length + " rows");
  } catch (e) {
    rcLog("store save failed: " + e);
  }
}

/* --------------------------------------------------------------- the model */

var PS_SYSTEM = [
  "You are an academic literature screener.",
  "Given a BASELINE paper and a CANDIDATE paper, rate how much the candidate",
  "supports, challenges, or provides methods/data for the baseline.",
  "",
  "Return STRICT JSON only, no prose, no code fences:",
  '{"score": <integer 0-100>, "reason": "<one short sentence, <=25 words>"}',
  "",
  "Scoring guide:",
  "  90-100  directly comparable study on the same question/population",
  "  70-89   same question, different setting/method; worth citing",
  "  40-69   related background, methods, or data source",
  "  10-39   same broad field, different question",
  "  0-9     unrelated",
  "Do not inflate. If the candidate is off-topic, say so with a low score."
].join("\n");

function clip(text, max) {
  var s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) + " …" : s;
}

function buildUserPrompt(baseline, item) {
  var title = "";
  var abs = "";
  try { title = item.getField("title") || ""; } catch (e) {}
  try { abs = item.getField("abstractNote") || ""; } catch (e) {}
  var year = "";
  try { year = item.getField("date") || ""; } catch (e) {}
  return [
    "BASELINE (the paper I am writing):",
    clip(baseline, 4000),
    "",
    "CANDIDATE:",
    "Title: " + title,
    "Year: " + clip(year, 20),
    "Abstract: " + (abs ? clip(abs, 2000) : "(no abstract available; judge from the title only and say so in reason)"),
    "",
    'Return only {"score":N,"reason":"..."}.'
  ].join("\n");
}

function parseScoreResponse(text) {
  var content = String(text || "");
  var m = content.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("模型没有返回 JSON：" + clip(content, 200));
  var j;
  try { j = JSON.parse(m[0]); } catch (e) {
    throw new Error("JSON 解析失败：" + clip(m[0], 200));
  }
  var n = Number(j.score);
  if (!isFinite(n)) throw new Error("score 字段不是数字：" + clip(m[0], 160));
  n = Math.max(0, Math.min(100, n));
  return { score: n, reason: String(j.reason || "").slice(0, 400) };
}

function httpErrorHint(e) {
  var status = e && (e.status || (e.response && e.response.status));
  var body = "";
  try { body = e.responseText || (e.response && e.response.text) || ""; } catch (x) {}
  var tail = body ? " | " + clip(body, 300) : "";
  if (status === 401 || status === 403) {
    return "认证失败（HTTP " + status + "）。检查 API Key 是否正确、是否与 base URL 匹配。" + tail;
  }
  if (status === 404) {
    return "接口不存在（HTTP 404）。base URL 通常要以 /v1 结尾，例如 https://api.openai.com/v1 。" + tail;
  }
  if (status === 429) {
    return "被限流或余额不足（HTTP 429）。" + tail;
  }
  if (status >= 500) {
    return "服务端错误（HTTP " + status + "），稍后重试。" + tail;
  }
  return "请求失败：" + (e && e.message ? e.message : String(e)) + (status ? " (HTTP " + status + ")" : "") + tail;
}

async function requestScore(cfg, item) {
  var url = cfg.baseURL.replace(/\/+$/, "") + "/chat/completions";
  var payload = {
    model: cfg.model,
    temperature: 0,
    messages: [
      { role: "system", content: PS_SYSTEM },
      { role: "user", content: buildUserPrompt(cfg.baseline, item) }
    ]
  };

  var send = async function (withJsonMode) {
    var body = Object.assign({}, payload);
    if (withJsonMode) body.response_format = { type: "json_object" };
    return await Zotero.HTTP.request("POST", url, {
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cfg.key
      },
      body: JSON.stringify(body),
      timeout: cfg.timeout * 1000,
      responseType: "text"
    });
  };

  var res;
  try {
    res = await send(true);
  } catch (e1) {
    // Many relay/self-hosted endpoints reject response_format with a 400.
    // Only retry on a client error that is not auth-related.
    var st = e1 && (e1.status || (e1.response && e1.response.status));
    if (st === 400 || st === 422) {
      rcLog("json mode rejected (" + st + "), retrying without response_format");
      try {
        res = await send(false);
      } catch (e2) {
        throw new Error(httpErrorHint(e2));
      }
    } else {
      throw new Error(httpErrorHint(e1));
    }
  }

  var text = res.responseText;
  var j;
  try { j = JSON.parse(text); } catch (e) {
    throw new Error("接口返回的不是 JSON（检查 base URL 是否指向 OpenAI 兼容接口）：" + clip(text, 200));
  }
  var msg = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (!msg) {
    throw new Error("响应里没有 choices[0].message.content：" + clip(text, 240));
  }
  return parseScoreResponse(msg);
}

/* ------------------------------------------------------------------- menu */

var psMenuState = { window: null, installed: false, popup: null, onShowing: null, onHidden: null };

function psRegularSelection() {
  var items = [];
  try { items = Zotero.getActiveZoteroPane().getSelectedItems() || []; } catch (e) {}
  return items.filter(function (it) {
    try { return typeof it.isRegularItem === "function" && it.isRegularItem(); } catch (e) { return false; }
  });
}

function psMakeMenuItem(doc, label, cls, onClick) {
  var mi = doc.createXULElement("menuitem");
  mi.className = "menuitem-iconic " + cls;
  mi.setAttribute("label", label);
  mi.addEventListener("command", function () {
    Promise.resolve()
      .then(onClick)
      .catch(function (e) {
        rcLog("menu action failed: " + e);
        psAlert("Paper Suite", "操作失败：" + (e && e.message ? e.message : e));
      });
  });
  return mi;
}

function psAlert(title, message) {
  try {
    var win = Zotero.getMainWindow();
    Services.prompt.alert(win, title, message);
  } catch (e) {
    rcLog("alert failed: " + e + " | " + message);
  }
}

function psPrompt(win, title, text, value, isPassword) {
  var out = { value: value === undefined ? "" : String(value) };
  try {
    if (isPassword && typeof Services.prompt.promptPassword === "function") {
      return { ok: Services.prompt.promptPassword(win, title, text, out, null), value: out.value };
    }
    return { ok: Services.prompt.prompt(win, title, text, out, null), value: out.value };
  } catch (e) {
    rcLog("prompt failed: " + e);
    return { ok: false, value: "" };
  }
}

async function configureAPI() {
  var win = Zotero.getMainWindow();
  var cfg = readConfig();

  var step = function (title, text, current, isPassword) {
    var r = psPrompt(win, "Paper Suite 设置 · " + title, text, current, isPassword);
    if (!r.ok) return null;
    return String(r.value).trim();
  };

  var base = step("API 地址",
    "OpenAI 兼容接口的 base URL（通常以 /v1 结尾）。\n例如 https://api.openai.com/v1 或 https://api.deepseek.com/v1",
    cfg.baseURL);
  if (base === null) return;
  if (!base) { psAlert("Paper Suite", "base URL 不能为空。"); return; }

  var key = step("API Key",
    "只保存在本机 Zotero 偏好设置里，不会写进插件包，也不会上传到别处。\n留空则不修改（当前" + (cfg.key ? "已设置" : "未设置") + "）。",
    "", true);
  if (key === null) return;
  var finalKey = key || cfg.key;

  var model = step("模型名", "要调用的模型，例如 gpt-4o-mini、deepseek-chat、qwen2.5-72b-instruct。",
    cfg.model);
  if (model === null) return;

  var baseline = step("我的论文（基准）",
    "把你自己论文的标题 + 摘要 + 核心贡献粘进来（可长）。\n每条文献都会跟这段文字比较。",
    cfg.baseline);
  if (baseline === null) return;

  prefSet("api.baseURL", base);
  prefSet("api.key", finalKey);
  prefSet("api.model", model);
  prefSet("baseline", baseline);
  rcLog("config updated: base=" + base + " model=" + model + " baselineLen=" + baseline.length);
  psAlert("Paper Suite", "已保存。\n\n地址：" + base + "\n模型：" + model +
    "\n基准论文：" + baseline.length + " 字\n\n现在可以右键条目 → 评分。");
}

function showStatus() {
  var cfg = readConfig();
  var n = PS_STORE ? Object.keys(PS_STORE.scores).length : 0;
  psAlert("Paper Suite 状态",
    "API 地址：" + (cfg.baseURL || "（未设置）") +
    "\n模型：" + (cfg.model || "（未设置）") +
    "\nAPI Key：" + (cfg.key ? "已设置（" + cfg.key.length + " 字符）" : "（未设置）") +
    "\n基准论文：" + (cfg.baseline ? cfg.baseline.length + " 字" : "（未设置）") +
    "\n已评分条目：" + n +
    "\n\n分数文件：\n" + storePath());
}

/* --------------------------------------------------------------- scoring */

var psProgress = null;

function psStartProgress(total) {
  try {
    psProgress = new Zotero.ProgressWindow({ closeOnClick: false });
    psProgress.changeHeadline("Paper Suite · 相关度评分");
    psProgress.lines = [];
    psProgress.show();
    return psProgress;
  } catch (e) {
    rcLog("progress unavailable: " + e);
    return null;
  }
}

function psSetProgress(i, total, text) {
  try {
    if (!psProgress) return;
    var line;
    if (!psProgress.lines[i]) {
      line = new psProgress.ItemProgress(null, text);
      psProgress.lines[i] = line;
    } else {
      line = psProgress.lines[i];
      line.setText(text);
    }
    line.setProgress(Math.round(((i + 1) / total) * 100));
  } catch (e) {}
}

function psEndProgress(message) {
  try {
    if (!psProgress) return;
    if (message) {
      var l = new psProgress.ItemProgress(null, message);
      l.setProgress(100);
    }
    psProgress.startCloseTimer(6000);
  } catch (e) {}
  psProgress = null;
}

/**
 * Has this item already been scored against the CURRENT baseline?
 *
 * Imported rows (and rows from before baselineHash existed) carry no hash. They
 * are treated as done on purpose: re-scoring them would silently re-spend the
 * user's tokens on work they already paid for. Only a row that records a
 * DIFFERENT baseline hash is considered stale, because that is the case where
 * the old number really does not answer the current question.
 */
function psIsDone(row, hash) {
  if (!row) return false;
  if (!row.baselineHash) return true;
  if (!hash) return true;
  return row.baselineHash === hash;
}

function psRegularOnly(list) {
  var out = [];
  for (var i = 0; i < list.length; i++) {
    try {
      var it = list[i];
      if (it && typeof it.isRegularItem === "function" && it.isRegularItem()) out.push(it);
    } catch (e) {}
  }
  return out;
}

/** Every regular item currently shown in the item tree (collection, search, …). */
function psCurrentViewItems() {
  var pane = Zotero.getActiveZoteroPane();
  var list = [];
  try {
    var view = pane && pane.itemsView;
    if (view && typeof view.getSortedItems === "function") {
      var res = view.getSortedItems();
      list = Array.isArray(res) ? res : (res && res.items) || [];
    }
  } catch (e) { rcLog("getSortedItems failed: " + e); }

  if (!list.length) {
    try {
      var coll = pane.getSelectedCollection();
      if (coll) list = coll.getChildItems();
    } catch (e) {}
  }
  if (!list.length) {
    try { list = Zotero.Items.getAll(Zotero.Libraries.userLibraryID); } catch (e) {}
  }
  return psRegularOnly(list);
}

/**
 * Core loop. Never re-scores an item that psIsDone() accepts, saves every few
 * items so an interrupted run is resumable instead of starting over.
 */
async function psRunScoring(win, list, scopeLabel) {
  var cfg = readConfig();
  if (!cfg.key) {
    psAlert("Paper Suite", "还没有填 API Key。\n\n先右键任意条目 → Paper Suite → 设置 API。");
    await configureAPI();
    cfg = readConfig();
    if (!cfg.key) return;
  }
  if (!cfg.baseline) {
    psAlert("Paper Suite", "还没有填「我的论文（基准）」。\n\n先右键任意条目 → Paper Suite → 设置 API，把摘要粘进去。");
    return;
  }

  await loadStore();
  var hash = psHash(cfg.baseline);

  var todo = [], skipped = 0, stale = 0;
  for (var i = 0; i < list.length; i++) {
    var row = PS_STORE.scores[list[i].key];
    if (psIsDone(row, hash)) {
      skipped++;
      if (row && row.baselineHash && row.baselineHash !== hash) stale++;
    } else {
      todo.push(list[i]);
    }
  }

  if (!todo.length) {
    psAlert("Paper Suite",
      scopeLabel + "共 " + list.length + " 篇，全部已处理，无需重复调用接口。\n\n" +
      "想重算的话：先「清除相关度分数」再跑。");
    return;
  }

  var eta = Math.ceil((todo.length * (cfg.timeout > 30 ? 4 : 3)) / 60);
  var msg = scopeLabel + "共 " + list.length + " 篇。\n\n" +
    "已处理、将跳过：" + skipped + " 篇\n" +
    "本次需要调用：" + todo.length + " 篇\n" +
    (stale ? "（其中 " + stale + " 篇基准论文已变，会重算）\n" : "") +
    "\n预计 5–" + Math.max(eta * 2, 6) + " 分钟，费用由你自己的 API Key 承担。\n\n开始？";
  if (!Services.prompt.confirm(win, "Paper Suite · 批量评分", msg)) return;

  psStartProgress(todo.length);
  var ok = 0, fail = 0, firstError = "";

  for (var j = 0; j < todo.length; j++) {
    var it = todo[j];
    var title = "";
    try { title = it.getField("title") || it.key; } catch (e) { title = it.key; }
    psSetProgress(j, todo.length, (j + 1) + "/" + todo.length + "  " + clip(title, 60));
    try {
      var r = await requestScore(cfg, it);
      PS_STORE.scores[it.key] = {
        score: r.score,
        reason: r.reason,
        model: cfg.model,
        ts: Date.now(),
        baselineHash: hash
      };
      ok++;
    } catch (e) {
      fail++;
      if (!firstError) firstError = title + " → " + (e && e.message ? e.message : e);
      rcLog("score failed for " + it.key + ": " + e);
    }
    // Persist every few items: a crashed or closed Zotero then resumes from
    // here instead of paying for the same items again.
    if ((j + 1) % 5 === 0 || j === todo.length - 1) {
      await saveStore();
    }
    // Be a good citizen: small gap between calls so 429s are rarer.
    await Zotero.Promise.delay(120);
  }

  await saveStore();
  try {
    var tree = Zotero.getActiveZoteroPane().itemsView;
    if (tree && typeof tree.refresh === "function") tree.refresh();
  } catch (e) {}

  psEndProgress("完成：成功 " + ok + " 篇，失败 " + fail + " 篇，跳过 " + skipped + " 篇");
  if (fail) {
    psAlert("Paper Suite", "有 " + fail + " 篇失败。\n\n第一条错误：\n" + firstError +
      "\n\n已成功的 " + ok + " 篇已保存，再跑一次只会重试失败的那些。");
  }
}

async function scoreSelection(win) {
  var items = psRegularSelection();
  if (!items.length) {
    psAlert("Paper Suite", "先在中间列表里选中若干篇文献（条目，不是附件）。");
    return;
  }
  await psRunScoring(win, items, "选中 ");
}

async function psBatchScore(win) {
  var items = psCurrentViewItems();
  if (!items.length) {
    psAlert("Paper Suite", "当前列表里没有可评分的条目。");
    return;
  }
  await psRunScoring(win, items, "当前列表 ");
}

function psHash(text) {
  var h = 0;
  var s = String(text || "");
  for (var i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(16);
}

async function clearScores() {
  var items = psRegularSelection();
  await loadStore();
  if (!items.length) {
    psAlert("Paper Suite", "先选中要清除分数的条目。");
    return;
  }
  var n = 0;
  for (var i = 0; i < items.length; i++) {
    if (PS_STORE.scores[items[i].key]) { delete PS_STORE.scores[items[i].key]; n++; }
  }
  if (n) await saveStore();
  try {
    var tree = Zotero.getActiveZoteroPane().itemsView;
    if (tree && typeof tree.refresh === "function") tree.refresh();
  } catch (e) {}
  psAlert("Paper Suite", "已清除 " + n + " 条分数。");
}

/* --------------------------------------------------------------- the menu */

function psInstallMenu(win) {
  if (!win || psMenuState.installed) return;
  var popup = win.document.getElementById("zotero-itemmenu");
  if (!popup) return;
  var doc = win.document;

  var onShowing = function () {
    try {
      var stale = popup.querySelectorAll(".paper-suite-item");
      for (var i = 0; i < stale.length; i++) stale[i].remove();

      var regular = psRegularSelection();
      if (!regular.length) return;

      var sep = doc.createXULElement("menuseparator");
      sep.className = "paper-suite-item";

      var miScore = psMakeMenuItem(doc,
        "评分选中文献（" + regular.length + " 篇）", "paper-suite-item",
        function () { return scoreSelection(win); });
      var miBatch = psMakeMenuItem(doc,
        "批量评分当前列表（跳过已处理）", "paper-suite-item",
        function () { return psBatchScore(win); });
      var miClear = psMakeMenuItem(doc, "清除相关度分数", "paper-suite-item", clearScores);
      var miConfig = psMakeMenuItem(doc, "设置 API…", "paper-suite-item", configureAPI);
      var miStatus = psMakeMenuItem(doc, "状态…", "paper-suite-item", showStatus);

      var anchor = popup.querySelector(
        "menuitem[id^='zotero-menuitem-add-note'], menuitem.zotero-menuitem-attach-note");
      var ref = anchor && anchor.parentNode === popup ? anchor.nextSibling : null;
      var nodes = [sep, miScore, miBatch, miClear, miConfig, miStatus];
      for (var k = 0; k < nodes.length; k++) {
        if (ref) popup.insertBefore(nodes[k], ref);
        else popup.appendChild(nodes[k]);
      }
    } catch (e) {
      rcLog("menu popupshown failed: " + e);
    }
  };

  var onHidden = function () {
    try {
      var stale = popup.querySelectorAll(".paper-suite-item");
      for (var i = 0; i < stale.length; i++) stale[i].remove();
    } catch (e) {}
  };

  popup.addEventListener("popupshown", onShowing);
  popup.addEventListener("popuphidden", onHidden);
  psMenuState.window = win;
  psMenuState.popup = popup;
  psMenuState.onShowing = onShowing;
  psMenuState.onHidden = onHidden;
  psMenuState.installed = true;
  rcLog("menu installed");
}

function psUninstallMenu() {
  try {
    if (psMenuState.popup) {
      if (psMenuState.onShowing) psMenuState.popup.removeEventListener("popupshown", psMenuState.onShowing);
      if (psMenuState.onHidden) psMenuState.popup.removeEventListener("popuphidden", psMenuState.onHidden);
    }
  } catch (e) {}
  psMenuState = { window: null, installed: false, popup: null, onShowing: null, onHidden: null };
}

/* ----------------------------------------------------------------- column */

var PS_COL_KEY = null;
var psRegistered = false;
var psPollTimer = null;

function psCellParts(data) {
  var parts = String(data || "").split("|");
  return { score: parts[0] || "", reason: parts.length > 1 ? parts.slice(1).join("|") : "" };
}

function psDataProvider(item) {
  try {
    if (!item || !item.key || !PS_STORE) return "";
    var row = PS_STORE.scores[item.key];
    if (!row) return "";
    var score = Number(row.score);
    if (!isFinite(score)) return "";
    // Column contract: "<sortKey>|<display>|<payload>". Zotero strips the sort
    // key before calling renderCell, so renderCell sees "<display>|<payload>".
    // encodeURIComponent keeps "|" out of the payload.
    var reason = encodeURIComponent(String(row.reason || ""));
    return String(Math.round(score)).padStart(3, "0") + "|" + String(Math.round(score)) + "|" + reason;
  } catch (e) {
    return "";
  }
}

function psRenderCell(index, data, column, isFirstColumn, doc) {
  var document = doc || Zotero.getMainWindow().document;
  var cell = document.createElement("span");
  cell.className = "cell";
  cell.style.cssText = "display:inline-flex;align-items:center;gap:4px;white-space:nowrap;overflow:hidden;";
  if (!data) return cell;

  var parts = psCellParts(data);
  var scoreText = parts.score;
  var reasonText = "";
  try { reasonText = decodeURIComponent(parts.reason || ""); } catch (e) { reasonText = ""; }

  var n = parseFloat(scoreText);
  if (!isFinite(n)) n = 0;
  var bg = "#EEF2F6", ink = "#334155", edge = "#CBD5E1";
  if (n >= 60) { bg = "#E7F5EC"; ink = "#166534"; edge = "#86EFAC"; }
  else if (n >= 40) { bg = "#FFF4DC"; ink = "#92400E"; edge = "#FCD34D"; }

  var pill = document.createElement("span");
  pill.textContent = String(Math.round(n));
  pill.style.cssText = [
    "display:inline-block", "padding:1px 6px", "border-radius:9px",
    "font-size:0.82em", "line-height:15px", "font-weight:600",
    "color:" + ink, "background:" + bg,
    "border:1px solid " + edge, "white-space:nowrap"
  ].join(";");
  pill.title = reasonText
    ? "与本文的相关度 " + Math.round(n) + "/100\n" + reasonText
    : "与本文的相关度 " + Math.round(n) + "/100";
  cell.appendChild(pill);
  return cell;
}

async function psEnsureColumn() {
  if (psRegistered) return true;
  try {
    PS_COL_KEY = await Zotero.ItemTreeManager.registerColumn({
      dataKey: "relevanceScore",
      label: "Relevance",
      pluginID: "paper-suite@zhuobichen.github.io",
      enabledTreeIDs: ["main"],
      flex: 0,
      width: "90",
      fixedWidth: false,
      minWidth: 60,
      showInColumnPicker: true,
      columnPickerSubMenu: true,
      zoteroPersist: ["width", "hidden", "sortDirection"],
      dataProvider: psDataProvider,
      renderCell: psRenderCell
    });
    psRegistered = true;
    rcLog("column registered: " + PS_COL_KEY);
    return true;
  } catch (e) {
    rcLog("column register failed: " + e);
    return false;
  }
}

/* ------------------------------------------------------------------- boot */

/**
 * Make the Relevance column visible on first install.
 *
 * A freshly registered column is hidden until the user ticks it in the header
 * picker. For a plugin whose whole point is that column, that reads as "it did
 * not install". We mirror what the Collection Tags module already does: flip
 * `hidden` on the tree's own column prefs and let Zotero persist them. Every
 * call is private API, so each step is guarded and a failure just leaves the
 * column hidden (the user can still enable it by hand).
 */
function psRevealColumn() {
  try {
    var win = Zotero.getMainWindow();
    var tree = win && win.ZoteroPane ? win.ZoteroPane.itemsView : null;
    var prefs = tree && tree._columnPrefs;
    if (!prefs) return;
    var k = Object.keys(prefs).filter(function (x) {
      return x.indexOf("relevanceScore") >= 0;
    })[0];
    if (!k) { rcLog("reveal: no column pref yet"); return; }
    if (!prefs[k].hidden) { rcLog("reveal: already visible"); return; }
    prefs[k].hidden = false;
    prefs[k].width = 90;
    try {
      if (typeof tree._writeColumnPrefsToFile === "function") tree._writeColumnPrefsToFile();
    } catch (e) { rcLog("reveal write failed: " + e); }
    try {
      if (typeof tree._storeColumnPrefs === "function") tree._storeColumnPrefs();
    } catch (e) {}
    try {
      if (typeof tree.refresh === "function") tree.refresh();
    } catch (e) {}
    rcLog("reveal: column shown");
  } catch (e) {
    rcLog("reveal failed: " + e);
  }
}

/**
 * Diagnostic hook: if <dataDir>/paper-suite/selftest.flag exists, score one
 * library item at startup and log the outcome, then delete the flag. Lets the
 * API path (endpoint, key, model, prompt, response parsing) be exercised
 * without clicking through the UI, and leaves the request body on disk when a
 * mock endpoint is used. Harmless when the flag is absent.
 */
async function psMaybeSelfTest() {
  var flag;
  try {
    flag = psFileIn("selftest.flag");
    if (!flag || !flag.exists()) return;
  } catch (e) { return; }
  try { flag.remove(false); } catch (e) {}

  rcLog("SELFTEST start");
  try {
    // Offline checks first: these exercise the APIs that are easy to get wrong
    // (current-view enumeration, store bookkeeping) without spending tokens.
    var viewItems = psCurrentViewItems();
    var scored = PS_STORE ? Object.keys(PS_STORE.scores).length : 0;
    var hash = psHash(readConfig().baseline);
    var done = 0;
    for (var vi = 0; vi < viewItems.length; vi++) {
      if (psIsDone(PS_STORE.scores[viewItems[vi].key], hash)) done++;
    }
    rcLog("SELFTEST view items=" + viewItems.length + " scoredRows=" + scored +
          " alreadyDone=" + done);

    var cfg = readConfig();
    if (!cfg.key) { rcLog("SELFTEST skipped live call: no API key"); return; }

    var s = new Zotero.Search();
    s.libraryID = Zotero.Libraries.userLibraryID;
    s.addCondition("itemType", "isNot", "attachment");
    var ids = await s.search();
    if (!ids || !ids.length) { rcLog("SELFTEST no items in library"); return; }
    var item = Zotero.Items.get(ids[0]);
    rcLog("SELFTEST cfg base=" + cfg.baseURL + " model=" + cfg.model +
          " keyLen=" + cfg.key.length + " baselineLen=" + cfg.baseline.length);
    var t0 = Date.now();
    var r = await requestScore(cfg, item);
    rcLog("SELFTEST ok in " + (Date.now() - t0) + "ms score=" + r.score +
          " reason=" + r.reason);
  } catch (e) {
    rcLog("SELFTEST FAILED: " + (e && e.message ? e.message : e));
  }
}

async function startup({ id, version }, reason) {
  rcLog("startup v" + version);
  await loadStore();

  var ticks = 0;
  try {
    psPollTimer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
    psPollTimer.initWithCallback({
      notify: function () {
        ticks++;
        try {
          var win = Zotero.getMainWindow();
          var tree = win && win.ZoteroPane ? win.ZoteroPane.itemsView : null;
          if (!tree) {
            if (ticks > 200) { psPollTimer.cancel(); rcLog("gave up waiting for tree"); }
            return;
          }
          if (!psRegistered) { psEnsureColumn(); return; }
          if (!psMenuState.installed) psInstallMenu(win);
          psPollTimer.cancel();
          rcLog("ready after " + ticks + " ticks");
          // Give the tree one more beat to build its column prefs, then show
          // the column. Too early and there is no pref entry to flip yet.
          try { win.setTimeout(psRevealColumn, 2500); } catch (e) {}
          try { win.setTimeout(function () { psMaybeSelfTest(); }, 4000); } catch (e) {}
        } catch (e) {
          rcLog("tick error: " + e);
        }
      }
    }, 300, Ci.nsITimer.TYPE_REPEATING_SLACK);
  } catch (e) {
    rcLog("timer failed: " + e);
  }
}

async function shutdown({ id, version }, reason) {
  rcLog("shutdown " + reason);
  try { if (psPollTimer) psPollTimer.cancel(); } catch (e) {}
  psPollTimer = null;
  psUninstallMenu();
  if (reason === APP_SHUTDOWN) return;
  try {
    if (PS_COL_KEY) Zotero.ItemTreeManager.unregisterColumn(PS_COL_KEY);
  } catch (e) {}
  psRegistered = false;
  PS_STORE = null;
}
