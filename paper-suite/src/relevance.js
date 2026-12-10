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
var PS_DEFAULT_JEV_BASE = "https://api.302ai.cn/typesafeai/v1";
var PS_DEFAULT_JEV_MODEL = "jev-latest";
var PS_DEFAULT_JEV_GATE = 0.5;

/*
 * Ordered rubric for the Jev Score primitive. Position IS the value: level 0
 * scores 0, level 4 scores 4, and the normalised score is 100 * raw / (n-1).
 *
 * Two rules kept from the original paper-relevance skill:
 *   - the criteria text is frozen here and hashed into every stored row, so a
 *     score can always be traced back to the exact rubric that produced it;
 *   - confidence is a GATE derived from the same probability distribution, not
 *     a multiplier. score * confidence is double-counting and is not done.
 *
 * Deliberately domain-neutral: the old rubric hard-coded "美国 CONUS 臭氧", which
 * makes it meaningless for anyone else installing this plugin. The domain comes
 * from the user's own baseline text instead.
 */
var PS_RUBRIC = {
  id: "rel-5lvl-generic-v1",
  version: 1,
  criteria: [
    "0-无关:与基准论文的研究对象、区域或方法无交集",
    "1-边缘:同学科大领域但问题或对象不同,最多作一句背景",
    "2-一般:主题相关但区域、指标或数据不同,可作背景引用",
    "3-重要:同一研究问题或同类方法,结论被基准论文明确比较或对照,应引用",
    "4-核心:同问题同区域同指标,基准论文必须直接比较或引用"
  ]
};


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
    // "jev" = TypeSafe System One decision model (default), "direct" = ask a
    // chat model for a bare integer. Only jev yields confidence + a gate.
    backend: String(prefGet("backend", "jev")).trim(),
    baseURL: String(prefGet("api.baseURL", PS_DEFAULT_BASE)).trim(),
    key: String(prefGet("api.key", "")).trim(),
    model: String(prefGet("api.model", PS_DEFAULT_MODEL)).trim(),
    timeout: Number(prefGet("api.timeout", PS_DEFAULT_TIMEOUT)) || PS_DEFAULT_TIMEOUT,
    baseline: String(prefGet("baseline", "")).trim(),
    jevBaseURL: String(prefGet("jev.baseURL", PS_DEFAULT_JEV_BASE)).trim(),
    jevKey: String(prefGet("jev.key", "")).trim(),
    jevModel: String(prefGet("jev.model", PS_DEFAULT_JEV_MODEL)).trim(),
    jevGate: Number(prefGet("jev.gate", PS_DEFAULT_JEV_GATE))
  };
}

/** True when the active backend has the credentials it needs. */
function psBackendReady(cfg) {
  if (cfg.backend === "direct") return !!cfg.key;
  return !!cfg.jevKey;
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
  var path = storePath();
  try {
    var text = await Zotero.File.getContentsAsync(path);
    rcLog("store file read: " + (text ? text.length : 0) + " chars from " + path);
    var j = JSON.parse(text);
    if (j && typeof j === "object" && j.scores) PS_STORE = j;
    else rcLog("store JSON has no .scores key");
  } catch (e) {
    // On first run the file simply does not exist. Anything else is a real
    // problem that would otherwise show up as "the column is empty".
    rcLog("store load FAILED: " + e + " (path=" + path + ")");
  }
  rcLog("store ready: " + Object.keys(PS_STORE.scores).length + " rows");
  return PS_STORE;
}

/** Force a re-read from disk (used by the menu item after a manual edit). */
async function psReloadStore() {
  PS_STORE = null;
  await loadStore();
  try {
    var tree = Zotero.getActiveZoteroPane().itemsView;
    if (tree && typeof tree.refresh === "function") tree.refresh();
  } catch (e) {}
  psAlert("Paper Suite", "已重新读取分数文件。\n\n" +
    Object.keys(PS_STORE.scores).length + " 条\n" + storePath());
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

/* ------------------------------------------------ Jev Score primitive ---- */

/** Level label list, position = value. */
function jevCriteria() {
  return PS_RUBRIC.criteria;
}

/**
 * Validate the Score answer the way the official field guide demands, and fail
 * loudly rather than silently accepting a malformed distribution:
 *   - type must be "score"
 *   - score must be a number inside [0, n-1]
 *   - probabilities must be keyed "0".."n-1", each in [0,1], summing to ~1
 *   - the returned score must agree with the expectation of that distribution
 *     (the service has some jaggedness, so a 0.15 tolerance)
 */
function jevCheckScore(ans, criteria) {
  var n = criteria.length;
  if (!ans || typeof ans !== "object") throw new Error("Jev 返回里没有 relevance 答案");

  if (ans.type !== "score") {
    throw new Error("期望 type=score，实际 " + ans.type);
  }
  var score = Number(ans.score);
  if (typeof ans.score === "boolean" || !isFinite(score)) {
    throw new Error("score 不是数值：" + ans.score);
  }
  if (score < 0 || score > n - 1) {
    throw new Error("score=" + score + " 超出 [0," + (n - 1) + "]");
  }

  var probs = ans.probabilities;
  if (!probs || typeof probs !== "object") {
    throw new Error("Score 答案里没有 probabilities");
  }
  var expected = [];
  for (var i = 0; i < n; i++) expected.push(String(i));
  var keys = Object.keys(probs);
  var missing = expected.filter(function (k) { return keys.indexOf(k) < 0; });
  var extra = keys.filter(function (k) { return expected.indexOf(k) < 0; });
  if (missing.length || extra.length) {
    throw new Error("probabilities 键不匹配（缺 " + JSON.stringify(missing) +
      "，多 " + JSON.stringify(extra) + "）");
  }
  var sum = 0, expect = 0;
  for (var k = 0; k < expected.length; k++) {
    var key = expected[k];
    var v = probs[key];
    if (typeof v === "boolean" || typeof v !== "number" || v < 0 || v > 1) {
      throw new Error("概率 " + key + "=" + v + " 不在 [0,1]");
    }
    sum += v;
    expect += Number(key) * v;
  }
  if (Math.abs(sum - 1) > 0.05) {
    throw new Error("概率和异常：" + sum.toFixed(4));
  }
  if (Math.abs(expect - score) > 0.15) {
    throw new Error("score=" + score + " 与概率期望 " + expect.toFixed(3) + " 不一致");
  }
  return { score: score, expect: expect, probabilities: probs, confidence: Number(ans.confidence) || 0 };
}

function buildJevState(baseline, item) {
  var title = "", abs = "";
  try { title = item.getField("title") || ""; } catch (e) {}
  try { abs = item.getField("abstractNote") || ""; } catch (e) {}
  return [
    "基准论文（本文）：",
    clip(baseline, 4000),
    "",
    "候选文献《" + (title || "未命名") + "》：",
    abs ? clip(abs, 2000) : "(无摘要，仅凭标题判断，请在理由中说明)"
  ].join("\n");
}

/**
 * Call the Jev System One endpoint. Contract:
 *   POST {host}/systemone
 *   {"model","state","questions":{"relevance":{"type":"score","criteria":[...]}}}
 *   -> {"model","answers":{"relevance":{...}},"usage"}
 */
async function requestScoreJev(cfg, item) {
  var url = cfg.jevBaseURL.replace(/\/+$/, "") + "/systemone";
  var payload = {
    model: cfg.jevModel,
    state: buildJevState(cfg.baseline, item),
    questions: {
      relevance: { type: "score", criteria: jevCriteria() }
    }
  };

  var res;
  try {
    res = await Zotero.HTTP.request("POST", url, {
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cfg.jevKey
      },
      body: JSON.stringify(payload),
      timeout: Math.max(cfg.timeout, 180) * 1000,
      responseType: "text"
    });
  } catch (e) {
    throw new Error("Jev 调用失败：" + httpErrorHint(e) +
      "\n（地址要指到 /v1，例如 https://api.302ai.cn/typesafeai/v1）");
  }

  var body;
  try { body = JSON.parse(res.responseText); } catch (e) {
    throw new Error("Jev 返回的不是 JSON：" + clip(res.responseText, 200));
  }
  var answers = body.answers || {};
  var ans = answers.relevance;
  var checked = jevCheckScore(ans, jevCriteria());

  var maxLevel = jevCriteria().length - 1;
  // Normalise in code, never ask the model to do the arithmetic.
  var normalized = 100 * checked.score / maxLevel;
  var gate = isFinite(cfg.jevGate) ? cfg.jevGate : PS_DEFAULT_JEV_GATE;
  var gated = checked.confidence < gate;   // gate, not a multiplier

  var dist = [];
  for (var i = 0; i <= maxLevel; i++) {
    dist.push(i + ":" + Number(checked.probabilities[String(i)] || 0).toFixed(2));
  }

  return {
    score: Math.round(normalized * 10) / 10,
    scoreRaw: Math.round(checked.score * 1000) / 1000,
    confidence: Math.round(checked.confidence * 100) / 100,
    decision: gated ? "待定" : "采信",
    reason: "概率分布 " + dist.join(" ") + "；期望 " + checked.score.toFixed(2) +
      "/" + maxLevel + " → " + normalized.toFixed(1) + "/100",
    model: body.model || cfg.jevModel,
    backend: "jev",
    rubricId: PS_RUBRIC.id,
    rubricVersion: PS_RUBRIC.version,
    rubricSha: psHash(jevCriteria().join("\u0001"))
  };
}

/* --------------------------------------------------- direct chat backend ---- */

async function requestScoreDirect(cfg, item) {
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
  var parsed = parseScoreResponse(msg);
  return {
    score: parsed.score,
    scoreRaw: parsed.score,
    confidence: null,          // a bare integer carries no distribution
    decision: "",
    reason: parsed.reason,
    model: cfg.model,
    backend: "direct",
    rubricId: "",
    rubricVersion: 0,
    rubricSha: ""
  };
}

async function requestScore(cfg, item) {
  if (cfg.backend === "direct") return await requestScoreDirect(cfg, item);
  return await requestScoreJev(cfg, item);
}

/* ------------------------------------------- manuscript import (Cite) ---- */

/*
 * "Is this item cited by my paper?" is a FACT, not a judgement call: either the
 * manuscript's reference list contains it or it does not. So this is done with
 * string matching, not by asking a model:
 *   - DOIs are extracted and normalised, then matched exactly;
 *   - titles are normalised (lowercase, punctuation to spaces) and matched by
 *     a 40-character prefix appearing in the reference text.
 * Running it twice on the same manuscript gives the same answer, costs nothing,
 * and the report says exactly what was matched and what was not.
 */

function psNormDoi(s) {
  return String(s || "").toLowerCase()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, "")
    .replace(/^doi:\s*/, "")
    .replace(/[.,;:)\]]+$/, "")
    .trim();
}

function psNormTitle(s) {
  return String(s || "").toLowerCase()
    .replace(/[^0-9a-z\u4e00-\u9fff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

var PS_DOI_RE = /10\.\d{4,9}\/[-._;()/:a-z0-9]+/gi;

function psExtractDois(text) {
  var out = {};
  var m;
  PS_DOI_RE.lastIndex = 0;
  while ((m = PS_DOI_RE.exec(text)) !== null) {
    var d = psNormDoi(m[0]);
    if (d) out[d] = true;
  }
  return out;
}

/** Everything after a References / 参考文献 heading, else the whole tail. */
function psReferenceBlock(text) {
  var lines = String(text || "").split(/\r?\n/);
  var start = -1;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].trim();
    if (/^(#{1,4}\s*)?(references|reference list|bibliography|参考文献|引用文献|文献列表)\s*[:：]?$/i.test(l)) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) {
    // No heading: use the last 40% of the document. Reference lists live at the
    // end, and this keeps a long body from inflating false positives.
    start = Math.floor(lines.length * 0.6);
  }
  return lines.slice(start).join("\n");
}

/** Title + abstract, for the baseline box. */
function psExtractBaseline(text) {
  var src = String(text || "");
  var lines = src.split(/\r?\n/);

  var title = "";
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].trim();
    var mt = l.match(/^#\s+(.+)$/) || l.match(/\\title\{([^}]+)\}/);
    if (mt) { title = mt[1].trim(); break; }
  }

  var abs = "";
  var absStart = -1;
  for (var j = 0; j < lines.length; j++) {
    var t = lines[j].trim();
    if (/^(#{1,4}\s*)?(摘要|abstract)\s*[:：]?$/i.test(t)) { absStart = j + 1; break; }
  }
  if (absStart >= 0) {
    var buf = [];
    for (var k = absStart; k < lines.length && k < absStart + 40; k++) {
      var line = lines[k].trim();
      if (/^#{1,4}\s/.test(line)) break;
      if (line) buf.push(line);
      else if (buf.length) break;
    }
    abs = buf.join(" ");
  }
  if (!abs) {
    // Fall back to the first substantial paragraph after the title.
    for (var q = 0; q < lines.length; q++) {
      var s = lines[q].trim();
      if (s && !/^#/.test(s) && s.length > 120 && !/^(关键词|keywords?)/i.test(s)) {
        abs = s;
        break;
      }
    }
  }
  return { title: title, abstract: abs };
}

/** doi -> key, normalisedTitlePrefix -> key, for every regular item. */
async function psBuildLibraryIndex() {
  // Zotero.Items.getAll() returned nothing here, so go through a search: it
  // hits the database, returns ids, and those load reliably.
  var items = [];
  try {
    var s = new Zotero.Search();
    s.libraryID = Zotero.Libraries.userLibraryID;
    s.addCondition("itemType", "isNot", "attachment");
    var ids = await s.search();
    if (ids && ids.length) items = Zotero.Items.get(ids);
    rcLog("index: libraryID=" + Zotero.Libraries.userLibraryID +
          " ids=" + (ids ? ids.length : 0) + " items=" + items.length);
  } catch (e) {
    rcLog("index: search failed: " + e);
    try { items = Zotero.Items.getAll(Zotero.Libraries.userLibraryID); } catch (e2) {}
  }
  var byDoi = {}, byTitle = {}, all = [];
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    try {
      if (!it.isRegularItem()) continue;
    } catch (e) { continue; }
    all.push(it);
    var doi = "";
    try { doi = psNormDoi(it.getField("DOI") || ""); } catch (e) {}
    if (doi) byDoi[doi] = it.key;
    var title = "";
    try { title = psNormTitle(it.getField("title") || ""); } catch (e) {}
    // Longest usable prefix, capped at 60. 40 was too short in practice: a paper
    // titled "Statistical and machine learning methods for evaluating trends in
    // air quality…" matched a *different* reference whose title starts "A
    // comparison of statistical and machine learning methods for creating…".
    // 60 characters separate them; shorter titles are matched in full.
    var prefixLen = Math.min(60, title.length);
    if (prefixLen >= 12) {
      var pre = title.slice(0, prefixLen);
      if (!byTitle[pre]) byTitle[pre] = it.key;
    }
  }
  return { byDoi: byDoi, byTitle: byTitle, items: all, count: all.length };
}

/**
 * Match the manuscript against the library.
 * Returns {cited:[key], byDoi:[], byTitle:[], matched:{}}
 */
async function psMatchManuscript(text) {
  var refs = psReferenceBlock(text);
  var normRefs = psNormTitle(refs);
  var dois = psExtractDois(refs);
  var index = await psBuildLibraryIndex();

  var matched = {};
  var viaDoi = [];
  var viaTitle = [];

  var dk = Object.keys(dois);
  for (var i = 0; i < dk.length; i++) {
    var key = index.byDoi[dk[i]];
    if (key && !matched[key]) { matched[key] = "doi"; viaDoi.push(key); }
  }

  var tk = Object.keys(index.byTitle);
  for (var j = 0; j < tk.length; j++) {
    var pre = tk[j];
    if (pre.length < 12) continue;
    if (normRefs.indexOf(pre) < 0) continue;
    var k2 = index.byTitle[pre];
    if (k2 && !matched[k2]) { matched[k2] = "title"; viaTitle.push(k2); }
  }

  return {
    cited: Object.keys(matched),
    matched: matched,
    viaDoi: viaDoi,
    viaTitle: viaTitle,
    doiCount: dk.length,
    libraryCount: index.count
  };
}

/** Pick a manuscript file, read it, and apply the result. */
async function psImportManuscript(win, forcedPath) {
  var path = forcedPath;

  if (!path) {
    try {
      var fp = new Zotero.FilePicker();
      fp.init(win, "选择你的论文稿件（.md / .txt / .tex / .bib）", Ci.nsIFilePicker.modeOpen);
      try { fp.appendFilters(Ci.nsIFilePicker.filterText); } catch (e) {}
      try { fp.appendFilters(Ci.nsIFilePicker.filterAll); } catch (e) {}
      var shown = fp.show();
      if (shown && typeof shown.then === "function") shown = await shown;
      if (!shown) return;
      var f = fp.file || fp.getFile();
      path = f ? f.path : "";
    } catch (e) {
      // The picker API has changed across Zotero versions; rather than dead-end
      // the feature, fall back to typing the path.
      rcLog("file picker failed: " + e);
      var typed = psPrompt(win, "Paper Suite · 导入稿件",
        "文件选择器不可用（" + e + "）。\n\n请直接粘贴稿件文件的完整路径（.md / .txt / .tex / .bib）：",
        "", false);
      if (!typed.ok) return;
      path = String(typed.value).trim();
    }
  }
  if (!path) return;

  var text;
  try {
    text = await Zotero.File.getContentsAsync(path);
  } catch (e) {
    psAlert("Paper Suite", "读不了这个文件：" + path + "\n" + e);
    return;
  }
  if (!text || text.length < 200) {
    psAlert("Paper Suite", "文件内容太少（" + (text ? text.length : 0) + " 字符），不像一份稿件。");
    return;
  }

  await loadStore();
  var res = await psMatchManuscript(text);
  rcLog("manuscript: " + path + " chars=" + text.length +
        " refsDoi=" + res.doiCount + " library=" + res.libraryCount +
        " matched=" + res.cited.length +
        " (doi=" + res.viaDoi.length + " title=" + res.viaTitle.length + ")");

  // Apply: mark cited, keep every other field untouched.
  var marked = 0, notScored = 0;
  for (var i = 0; i < res.cited.length; i++) {
    var key = res.cited[i];
    var row = PS_STORE.scores[key];
    if (!row) {
      // Keep the flag even when the item has no score yet: the user may import
      // the manuscript before scoring, and the Cite badge should still appear.
      PS_STORE.scores[key] = { cited: true, ts: Date.now() };
      notScored++;
      marked++;
      continue;
    }
    if (!row.cited) { row.cited = true; marked++; }
  }
  await saveStore();
  try {
    var tree = Zotero.getActiveZoteroPane().itemsView;
    if (tree && typeof tree.refresh === "function") tree.refresh();
  } catch (e) {}

  // Baseline: only offer to replace when it is empty, or the user agrees.
  var cfg = readConfig();
  var extracted = psExtractBaseline(text);
  var baseMsg = "";
  if (extracted.title || extracted.abstract) {
    var candidate = ("标题：" + (extracted.title || "（未识别）") + "\n\n" +
      "摘要：" + (extracted.abstract || "（未识别）")).trim();
    var replace = !cfg.baseline;
    if (cfg.baseline) {
      replace = Services.prompt.confirm(win, "Paper Suite · 基准论文",
        "检测到你已经有基准论文（" + cfg.baseline.length + " 字）。\n\n" +
        "是否用这份稿件里识别出的标题 + 摘要（" + candidate.length + " 字）替换？\n" +
        "选「取消」则保留原来的。");
    }
    if (replace) {
      prefSet("baseline", candidate);
      baseMsg = "\n\n已更新基准论文：" + candidate.length + " 字";
    } else {
      baseMsg = "\n\n基准论文保持原样（" + cfg.baseline.length + " 字）";
    }
  }

  var msg = "稿件：" + path + "\n\n" +
    "识别到 DOI：" + res.doiCount + " 个\n" +
    "库里条目：" + res.libraryCount + " 条\n" +
    "匹配到：" + res.cited.length + " 条（DOI " + res.viaDoi.length +
    " / 标题 " + res.viaTitle.length + "）\n" +
    "本次新标记 Cite：" + marked + " 条";
  if (notScored) {
    msg += "\n\n其中 " + notScored + " 条还没有相关度分数，暂不显示。\n" +
      "给它们打分后，Cite 会自动出现（标记已经存好了）。";
  }
  msg += baseMsg;
  psAlert("Paper Suite · 导入稿件", msg);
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

  // 1) backend -------------------------------------------------------------
  var choice = step("打分方式",
    "1 = 决策模型（TypeSafe Jev Score 原语）\n" +
    "    模型只给 5 个档位的概率，分数由代码算概率加权期望，同时得到 confidence；\n" +
    "    confidence 没过门槛的分数标「待定」。这是可复现、可追溯的做法。\n\n" +
    "2 = 直接问模型（OpenAI 兼容接口）\n" +
    "    模型直接给一个 0-100 的整数，没有概率分布、没有 confidence。\n" +
    "    任何中转站都能用，但分数之间不可严格比较。\n\n" +
    "当前：" + (cfg.backend === "direct" ? "2 直接问模型" : "1 决策模型") + "　输入 1 或 2，留空保持不变",
    cfg.backend === "direct" ? "2" : "1");
  if (choice === null) return;
  if (choice === "1") cfg.backend = "jev";
  else if (choice === "2") cfg.backend = "direct";
  else if (choice && choice !== "1" && choice !== "2") {
    psAlert("Paper Suite", "只能填 1 或 2。");
    return;
  }

  if (cfg.backend === "jev") {
    var jBase = step("Jev 地址",
      "TypeSafe System One 的 host（不含 /systemone）。\n" +
      "官方 api.typesafe.ai 在国内容易连不上，通常走中转，例如：\n" +
      "https://api.302ai.cn/typesafeai/v1",
      cfg.jevBaseURL);
    if (jBase === null) return;
    if (!jBase) { psAlert("Paper Suite", "Jev 地址不能为空。"); return; }

    var jKey = step("Jev Key",
      "只存本机。留空则不修改（当前" + (cfg.jevKey ? "已设置" : "未设置") + "）。",
      "", true);
    if (jKey === null) return;

    var jModel = step("Jev 模型名", "通常就是 jev-latest。", cfg.jevModel);
    if (jModel === null) return;

    var jGate = step("confidence 门槛",
      "低于这个值的分数标「待定」。官方说法：confidence 是 gate，不是乘数，\n" +
      "所以它只用来决定这个分数可不可采信，不参与分数本身的计算。\n默认 0.5。",
      String(cfg.jevGate));
    if (jGate === null) return;
    var gateNum = parseFloat(jGate);
    if (!isFinite(gateNum) || gateNum < 0 || gateNum > 1) {
      psAlert("Paper Suite", "门槛要在 0–1 之间。");
      return;
    }
    prefSet("jev.baseURL", jBase);
    if (jKey) prefSet("jev.key", jKey);
    prefSet("jev.model", jModel);
    prefSet("jev.gate", gateNum);
  } else {
    var base = step("API 地址",
      "OpenAI 兼容接口的 base URL（通常以 /v1 结尾）。\n例如 https://api.openai.com/v1 或 https://api.deepseek.com/v1",
      cfg.baseURL);
    if (base === null) return;
    if (!base) { psAlert("Paper Suite", "base URL 不能为空。"); return; }

    var key = step("API Key",
      "只保存在本机 Zotero 偏好设置里，不会写进插件包，也不会上传到别处。\n留空则不修改（当前" + (cfg.key ? "已设置" : "未设置") + "）。",
      "", true);
    if (key === null) return;

    var model = step("模型名", "要调用的模型，例如 gpt-4o-mini、deepseek-chat、qwen2.5-72b-instruct。",
      cfg.model);
    if (model === null) return;

    prefSet("api.baseURL", base);
    if (key) prefSet("api.key", key);
    prefSet("api.model", model);
  }

  // 2) baseline ------------------------------------------------------------
  var baseline = step("我的论文（基准）",
    "把你自己论文的标题 + 摘要 + 核心贡献粘进来（可长）。\n每条文献都会跟这段文字比较。",
    cfg.baseline);
  if (baseline === null) return;

  prefSet("backend", cfg.backend);
  prefSet("baseline", baseline);
  rcLog("config updated: backend=" + cfg.backend + " baselineLen=" + baseline.length);
  showStatus();
}

function showStatus() {
  var cfg = readConfig();
  var n = PS_STORE ? Object.keys(PS_STORE.scores).length : 0;
  var backendLine;
  if (cfg.backend === "direct") {
    backendLine = "打分方式：2 直接问模型（无 confidence，分数间不可严格比较）\n" +
      "  API 地址：" + (cfg.baseURL || "（未设置）") + "\n" +
      "  模型：" + (cfg.model || "（未设置）") + "\n" +
      "  Key：" + (cfg.key ? "已设置（" + cfg.key.length + " 字符）" : "（未设置）");
  } else {
    backendLine = "打分方式：1 决策模型 Jev Score 原语\n" +
      "  Jev 地址：" + (cfg.jevBaseURL || "（未设置）") + "\n" +
      "  模型：" + (cfg.jevModel || "（未设置）") + "\n" +
      "  Key：" + (cfg.jevKey ? "已设置（" + cfg.jevKey.length + " 字符）" : "（未设置）") + "\n" +
      "  confidence 门槛：" + cfg.jevGate;
  }

  // Count how the stored rows were produced, so a mixed library is obvious.
  var byJev = 0, byDirect = 0, unknown = 0, gatedN = 0;
  if (PS_STORE) {
    var keys = Object.keys(PS_STORE.scores);
    for (var i = 0; i < keys.length; i++) {
      var r = PS_STORE.scores[keys[i]];
      if (r.backend === "jev") byJev++;
      else if (r.backend === "direct") byDirect++;
      else unknown++;
      if ((r.decision || "").indexOf("待定") >= 0) gatedN++;
    }
  }

  psAlert("Paper Suite 状态",
    backendLine +
    "\n\n基准论文：" + (cfg.baseline ? cfg.baseline.length + " 字" : "（未设置）") +
    "\n\n已评分：" + n + " 条" +
    "\n  其中 Jev： " + byJev +
    "\n  其中直问：" + byDirect +
    "\n  来源未标注（旧导入）：" + unknown +
    "\n  判定为「待定」：" + gatedN +
    "\n\nrubric：" + PS_RUBRIC.id + "（" + PS_RUBRIC.criteria.length + " 级，已冻结）" +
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
  if (!psBackendReady(cfg)) {
    psAlert("Paper Suite", "还没有配置打分后端。\n\n先右键任意条目 → Paper Suite → 设置 API。");
    await configureAPI();
    cfg = readConfig();
    if (!psBackendReady(cfg)) return;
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
        scoreRaw: r.scoreRaw,
        confidence: r.confidence,
        decision: r.decision,
        reason: r.reason,
        model: r.model,
        backend: r.backend,
        rubricId: r.rubricId,
        rubricVersion: r.rubricVersion,
        rubricSha: r.rubricSha,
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
      var miManuscript = psMakeMenuItem(doc,
        "导入我的论文（标记 Cite）", "paper-suite-item",
        function () { return psImportManuscript(win); });
      var miClear = psMakeMenuItem(doc, "清除相关度分数", "paper-suite-item", clearScores);
      var miReload = psMakeMenuItem(doc, "重新读取分数文件", "paper-suite-item", psReloadStore);
      var miConfig = psMakeMenuItem(doc, "设置 API…", "paper-suite-item", configureAPI);
      var miStatus = psMakeMenuItem(doc, "状态…", "paper-suite-item", showStatus);

      var anchor = popup.querySelector(
        "menuitem[id^='zotero-menuitem-add-note'], menuitem.zotero-menuitem-attach-note");
      var ref = anchor && anchor.parentNode === popup ? anchor.nextSibling : null;
      var nodes = [sep, miScore, miBatch, miManuscript, miClear, miReload, miConfig, miStatus];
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
  // Zotero hands renderCell the FULL provider string, including the sort key as
  // segment 0 — it does not strip it. Parsing from index 0 shifted every field
  // by one: conf picked up the score (rendering "c89"), decision picked up the
  // confidence, and cited picked up the backend (so "Cite" never appeared).
  //   [0] sortKey  [1] score  [2] conf  [3] decision  [4] backend  [5] cited  [6..] reason
  var p = String(data || "").split("|");
  return {
    sortKey: p[0] || "",
    score: p[1] || "",
    conf: p[2] || "",
    decision: p[3] || "",
    backend: p[4] || "",
    cited: p[5] || "",
    reason: p.length > 6 ? p.slice(6).join("|") : ""
  };
}

function psDataProvider(item) {
  try {
    if (!item || !item.key || !PS_STORE) return "";
    var row = PS_STORE.scores[item.key];
    if (!row) return "";
    // A row may carry only `cited` (manuscript imported before scoring). Show
    // the Cite badge in that case instead of hiding the row: being cited is a
    // fact that does not depend on having a relevance score yet.
    var hasScore = row.score !== null && row.score !== undefined && isFinite(Number(row.score));
    if (!hasScore && !row.cited) return "";
    var conf = (row.confidence === null || row.confidence === undefined)
      ? "" : Number(row.confidence).toFixed(2);
    var decision = row.decision || "";
    var backend = row.backend || "";
    var cited = row.cited ? "1" : "0";
    var reason = encodeURIComponent(String(row.reason || ""));
    var sortKey = hasScore ? String(Math.round(Number(row.score))).padStart(3, "0") : "999";
    var display = hasScore ? String(Math.round(Number(row.score))) : "";
    return sortKey + "|" + display + "|" + conf + "|" + decision + "|" + backend +
      "|" + cited + "|" + reason;
  } catch (e) {
    return "";
  }
}

function psRenderCell(index, data, column, isFirstColumn, doc) {
  var document = doc || Zotero.getMainWindow().document;
  var cell = document.createElement("span");
  cell.className = "cell";
  // display:flex (not inline-flex) + explicit flex:0 0 auto on every child, so
  // Zotero stretching the cell to the column width cannot push the badge away
  // from the score. With inline-flex the leftover space ended up between "c0.64"
  // and the star, i.e. the star floated at the far right of a wide column.
  cell.style.cssText = "display:flex;align-items:center;justify-content:flex-start;gap:4px;" +
    "white-space:nowrap;overflow:hidden;position:relative;";
  if (!data) return cell;

  var parts = psCellParts(data);
  var reasonText = "";
  try { reasonText = decodeURIComponent(parts.reason || ""); } catch (e) { reasonText = ""; }

  var hasScore = String(parts.score || "").trim() !== "" && isFinite(parseFloat(parts.score));
  var n = hasScore ? parseFloat(parts.score) : 0;

  // 待定 = the Jev confidence gate did not pass, so the number is not
  // trustworthy. Dashed border says that without hiding the value.
  var gated = (parts.decision || "").indexOf("待定") >= 0;
  var isCited = parts.cited === "1";

  var bg = "#EEF2F6", ink = "#334155", edge = "#CBD5E1";
  if (n >= 60) { bg = "#E7F5EC"; ink = "#166534"; edge = "#86EFAC"; }
  else if (n >= 40) { bg = "#FFF4DC"; ink = "#92400E"; edge = "#FCD34D"; }

  var pill = document.createElement("span");
  pill.textContent = hasScore ? String(Math.round(n)) : "";
  pill.style.cssText = [
    "display:inline-block", "padding:1px 6px", "border-radius:9px",
    "font-size:0.82em", "line-height:15px", "font-weight:600",
    "color:" + ink, "background:" + bg,
    "flex:0 0 auto", "border:1px " + (gated ? "dashed" : "solid") + " " + edge, "white-space:nowrap"
  ].join(";");

  var lines = ["与本文的相关度 " + Math.round(n) + "/100"];
  if (parts.conf) lines.push("confidence " + parts.conf + "（gate，不乘进分数）");
  if (gated) lines.push("待定：置信度没过门槛，此分数不可采信");
  if (isCited) lines.push("已引用：该文献出现在本文参考文献中");
  if (parts.backend === "jev") lines.push("来源：Jev Score 原语（概率加权期望）");
  else if (parts.backend === "direct") lines.push("来源：直接问模型（无概率分布，不可与 Jev 分数直接比较）");
  if (reasonText) lines.push(reasonText);
  pill.title = lines.join("\n");
  if (hasScore) cell.appendChild(pill);

  if (parts.conf) {
    var c = document.createElement("span");
    c.textContent = "c" + parts.conf;
    c.style.cssText = "font-size:0.72em;color:#94A3B8;flex:0 0 auto;";
    c.title = "confidence（只作门槛，不乘进分数）";
    cell.appendChild(c);
  }

  // 紧跟分数的徽标：`Cite` 只在已引用时出现，右侧常驻一颗小红星。
  // 红星是图例——这列的数字是「相对我那篇论文」的相关度，不是文献间的互相关；
  // 只要这一行有分数就画。用 align-self:flex-end 贴到底部，窝在分数右下角。
  var badge = document.createElement("span");
  badge.style.cssText = "display:inline-flex;align-items:baseline;gap:1px;line-height:1;" +
    "align-self:flex-end;flex:0 0 auto;margin-left:-1px;margin-bottom:0;pointer-events:none;";
  if (isCited) {
    var ct = document.createElement("span");
    ct.textContent = "Cite";
    ct.style.cssText = "font-size:0.58em;font-weight:700;letter-spacing:0.02em;color:#DC2626;";
    badge.appendChild(ct);
  }
  var star = document.createElement("span");
  star.textContent = "\u2605";
  star.style.cssText = "font-size:0.58em;color:#DC2626;";
  badge.appendChild(star);
  cell.appendChild(badge);

  // `d` corner mark: a direct-chat score has no distribution behind it and must
  // not be read as comparable to a Jev score.
  if (parts.backend === "direct") {
    var d = document.createElement("span");
    d.textContent = "d";
    d.style.cssText = "position:absolute;right:0;top:0;font-size:0.55em;line-height:1;" +
      "color:#94A3B8;pointer-events:none;";
    cell.appendChild(d);
  }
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
    if (!prefs) { rcLog("reveal: no _columnPrefs"); return; }

    // Find OUR column definition first. A freshly registered column has no
    // entry in _columnPrefs at all — the pref is only created when the user
    // ticks it in the header picker — so looking up prefs alone finds nothing
    // and the column stays hidden forever. The definition in _columns is the
    // reliable source of the internal key.
    var cols = tree._columns || [];
    var ours = [];
    for (var i = 0; i < cols.length; i++) {
      var dk = String(cols[i] && cols[i].dataKey || "");
      if (dk.indexOf("paper-suite") >= 0 && dk.indexOf("relevanceScore") >= 0) {
        ours.push(cols[i]);
      }
    }
    rcLog("reveal: columns total=" + cols.length + " ours=" +
          JSON.stringify(ours.map(function (c) { return c.dataKey; })));
    if (!ours.length) { rcLog("reveal: column not in tree yet"); return; }

    var key = ours[0].dataKey;
    var pref = prefs[key];
    if (pref && !pref.hidden) { rcLog("reveal: already visible (" + key + ")"); return; }

    // Create or un-hide the pref, then persist it the way Zotero itself would.
    if (!pref) {
      pref = { dataKey: key, width: 90, hidden: false, ordinal: cols.length };
      prefs[key] = pref;
    } else {
      pref.hidden = false;
      if (!pref.width) pref.width = 90;
    }
    try {
      if (typeof tree._writeColumnPrefsToFile === "function") tree._writeColumnPrefsToFile();
    } catch (e) { rcLog("reveal write failed: " + e); }
    try {
      if (typeof tree._storeColumnPrefs === "function") tree._storeColumnPrefs();
    } catch (e) {}
    try {
      if (typeof tree.refresh === "function") tree.refresh();
    } catch (e) {}
    rcLog("reveal: column shown (" + key + ")");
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

    // Exercise the exact cell pipeline for one real item: dataProvider output,
    // then renderCell on the part Zotero would hand it (leading sort key
    // stripped). A blank column with 404 rows loaded is only diagnosable here.
    if (viewItems.length) {
      try {
        // Prefer an already-cited row so the Cite badge is exercised too.
        var sample = viewItems[0];
        for (var si = 0; si < viewItems.length; si++) {
          var r0 = PS_STORE.scores[viewItems[si].key];
          if (r0 && r0.cited) { sample = viewItems[si]; break; }
        }
        var dv = psDataProvider(sample);
        rcLog("SELFTEST dataProvider(" + sample.key + ")=[" + dv + "]");
        // Pass the provider string verbatim. Earlier this test stripped the
        // sort key, which is NOT what Zotero does — the harness agreed with my
        // wrong assumption and hid a one-field offset in every cell.
        var cell = psRenderCell(0, dv, {}, false, Zotero.getMainWindow().document);
        rcLog("SELFTEST renderCell children=" + cell.childNodes.length +
              " text=" + JSON.stringify(cell.textContent));
      } catch (e) {
        rcLog("SELFTEST cell pipeline FAILED: " + e + "\n" + (e && e.stack));
      }
    }

    // Manuscript matching can be checked offline: put a path in manuscript.flag
    // and the parse+match result is logged without touching the store.
    try {
      var mf = psFileIn("manuscript.flag");
      if (mf && mf.exists()) {
        var mp = String(Zotero.File.getContents(mf) || "").trim();
        try { mf.remove(false); } catch (e0) {}
        if (mp) {
          var mtext = await Zotero.File.getContentsAsync(mp);
          var mres = await psMatchManuscript(mtext);
          rcLog("SELFTEST manuscript=" + mp + " chars=" + mtext.length +
                " refsDoi=" + mres.doiCount + " library=" + mres.libraryCount +
                " matched=" + mres.cited.length +
                " doi=" + mres.viaDoi.length + " title=" + mres.viaTitle.length);
          rcLog("SELFTEST manuscript keys=" + JSON.stringify(mres.cited.slice(0, 60)));
          var existing = 0;
          for (var mi = 0; mi < mres.cited.length; mi++) {
            var mr = PS_STORE.scores[mres.cited[mi]];
            if (mr && mr.cited) existing++;
          }
          rcLog("SELFTEST manuscript already-flagged=" + existing);
        }
      }
    } catch (me) {
      rcLog("SELFTEST manuscript FAILED: " + me + "\n" + (me && me.stack));
    }

    var cfg = readConfig();
    if (!psBackendReady(cfg)) { rcLog("SELFTEST skipped live call: backend not configured"); return; }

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
