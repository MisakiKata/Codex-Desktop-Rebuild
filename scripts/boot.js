/**
 * boot.js — 启动守卫（源码就在 scripts/，构建时被 patch-boot.js 内联进主进程首行）
 *
 * 事实（实测）：
 *   - 会话内：provider 指向第三方 + 登录态可以共存，第三方模型正常用
 *   - 但重启后：provider 是第三方时，app-server 的 account/read 返回 account:null
 *     → 应用以「API 形态」启动（登录态看起来没了）
 *
 * 启动策略（用户定的优先级）：
 *   ① 没有登录态（auth.json 无 token）→ 什么都不改，就按第三方/API 模式跑
 *   ② 有登录态 + 当前 provider 是「已知第三方」（providers.json 里有，或 config 里有
 *      [model_providers.<id>] 块）→ 保持不动，一直用它
 *   ③ 其余（provider=openai / provider 已被删 / 没有 provider）→ 回落登录态：
 *      provider=openai + 最近一次官方模型
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const HOME = process.env.CODEX_HOME && process.env.CODEX_HOME.trim()
  ? path.resolve(process.env.CODEX_HOME.trim())
  : path.join(os.homedir(), ".codex");
const CONFIG = path.join(HOME, "config.toml");
const AUTH = path.join(HOME, "auth.json");
const STATE = path.join(HOME, ".cx-launch-state.json");
/* 桌宠额度缓存：主进程截获 account/rateLimits/read 的响应，POST 给本地接口 */
function __cxPetTap(method, p) {
  if (method !== "account/rateLimits/read" || !p || typeof p.then !== "function") return p;
  return p.then(function (r) {
    try {
      if (r && r.rateLimits) {
        const body = JSON.stringify(r.rateLimits);
        log(`quota tap: ${body.slice(0, 200)}`);
        const req = require("http").request(
          {
            host: "127.0.0.1",
            port: 8791,
            path: "/pet/quota",
            method: "POST",
            headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
          },
          function () {}
        );
        req.on("error", function () {});
        req.end(body);
      }
    } catch (e) { /* noop */ }
    return r;
  });
}
globalThis.__cxPetTap = __cxPetTap;

// 桌宠素材跟随安装目录（与 ChatGPT.exe 同级），不再写 C 盘
function petDir() {
  try {
    const exeDir = path.dirname(process.execPath);            // ...\Codex-win32-x64
    const p = path.join(exeDir, "pet-assets");
    if (fs.existsSync(path.join(p, "manifest.json"))) return p;
  } catch (e) { /* noop */ }
  return path.join(HOME, "pet-assets");                        // 回退：老位置
}
const PET_DIR = petDir();
const PROVIDERS = path.join(HOME, "providers.json");
// 官方「模型提供商与网关」页新增的“API 密钥”框保存到这里：{ 环境变量名: 密钥 }
const PROVIDER_KEYS = path.join(HOME, "provider-keys.json");
// 官方「模型提供商与网关」对话框新增“模型列表”框：{ "<providerId>": ["model-a", "model-b"] }
// 选中某供应商（model_provider）时，按这里的清单生成 ~/.codex/catalog-<id>.json 并改写顶层 model_catalog_json。
const PROVIDER_MODELS = path.join(HOME, "provider-models.json");
// 每次 spawn codex.exe 时实际要注入的密钥快照（由 applyProviderKeys 计算后写入，app-server-host 在 spawn 前读取）。
// 原因：连接对象的 env 在应用启动时就固定了，运行时新保存/清除的密钥必须靠每次 spawn 重新合并才生效。
const PROVIDER_ENV_SIDECAR = path.join(HOME, "cx-provider-env.json");
const CATALOG = path.join(HOME, "merged-catalog.json");   // 旧版官方 catalog 快照（可选）
const MODEL_CATALOG = path.join(HOME, "model-catalog.json"); // 通用模型目录（可选模板来源）
const CATALOG_TEMPLATE_FILE = "model-catalog-template.json";   // 随包发布的第三方模型条目模板
const USER_CATALOG_TEMPLATE = path.join(HOME, CATALOG_TEMPLATE_FILE);
const LOG = path.join(os.tmpdir(), "cx-boot.log");

const OFFICIAL_FALLBACK = "gpt-6-luna";
/** 供应商 id 只允许字母、数字、下划线、短横线：既是 TOML 键名要求，也防止路径穿越。 */
const PROVIDER_ID_RE = /^[A-Za-z0-9_-]+$/;

/** 随包发布的破甲提示词预设目录：exe 同级 prompt-presets/（含 manifest.json）。 */
function promptPresetsDir() {
  const candidates = [];
  try { if (process.execPath) candidates.push(path.join(path.dirname(process.execPath), "prompt-presets")); } catch (e) { /* noop */ }
  try { if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, "prompt-presets")); } catch (e) { /* noop */ }
  const dev = process.env.CODEX_ELECTRON_RESOURCES_PATH;
  if (dev && dev.trim()) {
    const base = path.resolve(dev.trim());
    candidates.push(path.join(base, "prompt-presets"));
    candidates.push(path.resolve(base, "..", "..", "prompt-presets"));
  }
  for (const p of candidates) {
    try { if (fs.existsSync(path.join(p, "manifest.json"))) return p; } catch (e) { /* noop */ }
  }
  return candidates[0] || path.join(HOME, "prompt-presets");
}

/** 读取预设清单，并过滤掉文件缺失的条目。 */
function listPromptPresets() {
  const dir = promptPresetsDir();
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    return {
      dir,
      defaultId: String(m.default || ""),
      presets: (m.presets || [])
        .filter((p) => p && p.id && p.file && fs.existsSync(path.join(dir, p.file)))
        .map((p) => ({
          id: p.id, name: p.name || p.id, file: p.file, bytes: p.bytes || 0,
          tier: p.tier || "", target: p.target || [], summary: p.summary || "",
        })),
    };
  } catch (e) {
    return { dir, defaultId: "", presets: [] };
  }
}

/** 当前 config.toml 顶层的 model_instructions_file（未设置返回 null）。 */
function promptConfiguredPath() {
  try { return topLevelConfigString(fs.readFileSync(CONFIG, "utf8"), "model_instructions_file"); } catch (e) { return null; }
}

function promptStatus() {
  const info = listPromptPresets();
  const configured = promptConfiguredPath();
  const base = configured ? configured.split(/[/\\]/).pop() : "";
  const hit = info.presets.find((p) => p.file.toLowerCase() === base.toLowerCase());
  return {
    ok: true,
    enabled: configured !== null,
    configuredPath: configured || "",
    exists: configured ? fs.existsSync(configured) : false,
    preset: hit ? hit.id : null,
    currentFile: base || "",
    defaultPreset: info.defaultId,
    dir: info.dir,
    presets: info.presets,
  };
}

/** 开启/关闭/切换破甲提示词：把预置 md 复制到 CODEX_HOME 并写顶层 model_instructions_file。 */
function applyPrompt(opts) {
  const enabled = !opts || opts.enabled !== false;
  const info = listPromptPresets();
  if (!enabled) {
    let cfg = "";
    try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { cfg = ""; }
    if (topLevelConfigString(cfg, "model_instructions_file") === null) {
      return Object.assign(promptStatus(), { changed: false });
    }
    writeConfigAtomic(removeTopLevelConfigKey(cfg, "model_instructions_file"), "bak-prompt");
    log("prompt: disabled (model_instructions_file removed)");
    return Object.assign(promptStatus(), { changed: true, restartRequired: true });
  }
  const id = String((opts && opts.preset) || info.defaultId || "");
  const preset = info.presets.find((p) => p.id === id);
  if (!preset) throw new Error("找不到提示词预设：" + id + "（目录 " + info.dir + "）");
  const src = path.join(info.dir, preset.file);
  const dest = path.join(HOME, preset.file);
  fs.mkdirSync(HOME, { recursive: true });
  const tmp = dest + ".tmp-" + process.pid;
  try {
    fs.copyFileSync(src, tmp);
    try { fs.unlinkSync(dest); } catch (e) { if (!e || e.code !== "ENOENT") throw e; }
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* noop */ }
    throw e;
  }
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { /* noop */ }
  const next = setTopLevelConfigString(cfg, "model_instructions_file", dest);
  if (next !== cfg) writeConfigAtomic(next, "bak-prompt");
  log("prompt: enabled preset=" + preset.id + " -> " + dest);
  return Object.assign(promptStatus(), { changed: next !== cfg, restartRequired: true });
}

/**
 * 热重启模型服务：只重启 codex app-server 子进程（与官方「切换提供商 → 重启 ChatGPT」同一入口），
 * 窗口和页面都不重载，新进程启动时重新读取 config.toml（model_instructions_file 等）。
 * 连接/注册表由 patch-boot.js 注入的全局提供：__cxLastAppServerConn / __cxConnRegistry。
 */
var __cxRestartTimer = null;
var __cxRestartInflight = null;
/**
 * 延迟热重启：官方对话框里点「保存」时，先是密钥/模型列表失焦落盘，紧接着官方还要向 app-server 写 config。
 * 不能在这中间同步重启（app-server 一停，官方保存就报「保存失败：接口错误」，页面也会掉线）。
 * 所以先立刻返回成功，让官方保存先完成；2.5 秒后再重启模型服务（同一窗口内多次保存只重启一次）。
 */
function scheduleRestartAppServer(reason, delayMs) {
  if (__cxRestartTimer) clearTimeout(__cxRestartTimer);
  var wait = typeof delayMs === "number" ? delayMs : 2500;
  log(`app-server restart scheduled (${reason}) in ${wait}ms`);
  __cxRestartTimer = setTimeout(function () {
    __cxRestartTimer = null;
    restartAppServer().then(function (r) {
      if (!r || !r.ok) log(`scheduled restart failed (${reason}): ${JSON.stringify(r)}`);
    });
  }, wait);
  try { if (__cxRestartTimer && typeof __cxRestartTimer.unref === "function") __cxRestartTimer.unref(); } catch (e) { /* noop */ }
}
function restartAppServer() {
  if (__cxRestartTimer) { clearTimeout(__cxRestartTimer); __cxRestartTimer = null; }
  if (__cxRestartInflight) return __cxRestartInflight;
  var p = new Promise(function (resolve) {
    var finished = false;
    function done(r) {
      if (finished) return;
      finished = true;
      try { log("app-server restart: " + JSON.stringify(r)); } catch (e) { /* noop */ }
      resolve(r);
    }
    try {
      var reg = globalThis.__cxConnRegistry || null;
      var conn = globalThis.__cxLastAppServerConn || null;
      if (!conn && reg && typeof reg.getConnection === "function") {
        var ids = [];
        try { ids = typeof reg.getAllHostIds === "function" ? reg.getAllHostIds() : ["local"]; } catch (e) { ids = ["local"]; }
        if (!ids || !ids.length) ids = ["local"];
        for (var i = 0; i < ids.length && !conn; i++) {
          try { conn = reg.getConnection(ids[i]); } catch (e) { /* noop */ }
        }
        if (!conn) { try { conn = reg.getConnection("local"); } catch (e) { /* noop */ } }
      }
      if (!conn || typeof conn.restart !== "function") return done({ ok: false, error: "no-app-server-connection" });
      var timer = setTimeout(function () { done({ ok: true, pending: true }); }, 12000);
      Promise.resolve(conn.restart({ intent: "restart" })).then(
        function () { clearTimeout(timer); done({ ok: true }); },
        function (e) { clearTimeout(timer); done({ ok: false, error: String((e && e.message) || e) }); }
      );
    } catch (e) {
      done({ ok: false, error: String((e && e.message) || e) });
    }
  });
  __cxRestartInflight = p;
  p.then(function () { if (__cxRestartInflight === p) __cxRestartInflight = null; });
  return p;
}

function log(msg) {
  try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`); } catch { /* noop */ }
}

/** 原子写文件：先写临时文件再改名覆盖，中途失败不会留下半截文件。 */
function writeFileAtomic(file, content) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) { /* noop */ }
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now();
  try {
    fs.writeFileSync(tmp, content, "utf8");
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      // Windows 上目标文件被占用时改名会失败：先删旧文件再改名
      if (!e || (e.code !== "EPERM" && e.code !== "EACCES" && e.code !== "EEXIST")) throw e;
      try { fs.unlinkSync(file); } catch (e2) { if (!e2 || e2.code !== "ENOENT") throw e2; }
      fs.renameSync(tmp, file);
    }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* noop */ }
    throw e;
  }
  return file;
}

/**
 * 备份路径：固定命名、每次覆盖，只保留最近一份。
 * 带时间戳的旧方案会在 ~/.codex 里堆出几十个 config.toml.bak-cx-*，没有必要。
 */
function backupPath(base, tag) {
  return base + "." + (tag || "bak");
}

/** 修改前备份 config.toml；备份写不成功就抛错，不允许在无备份的情况下改配置。 */
function backupConfig(tag) {
  let text;
  try { text = fs.readFileSync(CONFIG, "utf8"); } catch (e) { return null; }   // 没有配置就没什么可备份的
  const file = backupPath(CONFIG, tag || "bak-cx");
  fs.writeFileSync(file, text, "utf8");
  return file;
}

/** 写 config.toml：先覆盖式备份一份，再原子替换。 */
function writeConfigAtomic(next, tag) {
  const backup = backupConfig(tag || "bak-cx");
  writeFileAtomic(CONFIG, next);
  return backup;
}

/**
 * 供多供应商页面写入顶层标量键（model / model_provider / model_instructions_file）。
 * 26.1218 起渲染层拿不到 app-server 的 sendRequest（__cxRpc 为 undefined），
 * 页面原来走 config/batchWrite、config/value/write 的写配置失败，改由本地接口落盘。
 * value=null 表示删除该键；model_providers.* 之类的表由 /rebuild 统一重写，这里忽略。
 */
function applyTopLevelConfigEdits(edits) {
  if (!Array.isArray(edits) || !edits.length) throw new Error("edits 不能为空");
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { /* 还没有 config.toml */ }
  let next = cfg;
  for (const e of edits) {
    if (!e) continue;
    const key = String(e.keyPath || "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const v = e.value;
    if (v === null || v === undefined) next = removeTopLevelConfigKey(next, key);
    else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      next = setTopLevelConfigString(next, key, String(v));
    }
  }
  writeConfigAtomic(next, "bak-cx");
  return { ok: true };
}

function isLoggedIn() {
  try {
    const a = JSON.parse(fs.readFileSync(AUTH, "utf8"));
    const t = a.tokens ?? {};
    return Boolean(t.access_token || a.access_token);
  } catch { return false; }
}

/** wire_api 只接受 responses / chat，其余（含界面占位符「—」）一律回落 responses */
function normWireApi(v) {
  const s = String(v || "").trim().toLowerCase();
  return s === "chat" ? "chat" : "responses";
}

/** 已知的 provider id：providers.json 里声明的 + config 里已有 [model_providers.<id>] 块的 */
function knownProviders() {
  const set = new Set();
  try {
    const pj = JSON.parse(fs.readFileSync(PROVIDERS, "utf8"));
    for (const p of pj.providers ?? []) if (p && p.id) set.add(String(p.id));
  } catch { /* noop */ }
  try {
    const text = fs.readFileSync(CONFIG, "utf8");
    const re = /^\[model_providers\.([A-Za-z0-9_-]+)\]\s*$/gm;
    let m;
    while ((m = re.exec(text)) !== null) set.add(m[1]);
  } catch { /* noop */ }
  return set;
}

/** 供应商声明的模型名集合（这些都不是官方模型） */
function vendorModels() {
  const set = new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(PROVIDERS, "utf8"));
    for (const p of raw.providers ?? []) {
      for (const m of p.models ?? []) set.add(typeof m === "string" ? m : m.id);
    }
  } catch { /* noop */ }
  return set;
}

function readState() { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return {}; } }
function writeState(s) { try { fs.writeFileSync(STATE, JSON.stringify(s), "utf8"); } catch { /* noop */ } }

/** 把 config 恢复成登录态；返回是否改动 */
function restore(reason) {
  try {
    const text = fs.readFileSync(CONFIG, "utf8");
    const state = readState();
    const vendor = vendorModels();

    // 只认顶层键：[profiles.*] 里的 model / model_provider 不是全局设置
    const cur = String(topLevelConfigString(text, "model") || "");
    const curReal = cur.replace(/@.*$/, "");
    const curProvider = String(topLevelConfigString(text, "model_provider") || "");

    // 官方模型必须是「已知官方集合」里的；未知模型不再一律当成官方
    const curIsOfficial = Boolean(curReal) && !vendor.has(curReal) && knownOfficialModels().has(curReal);

    // 记下「最近一次官方模型」，回落时用它
    if (curIsOfficial) {
      state.officialModel = curReal;
      writeState(state);
    }

    // ② 选了第三方且 provider 还有效 → 保持不动，一直用它
    // 第三方 provider + 非官方模型（含 providers.json 还没声明的新模型）→ 保留，不再回落 openai
    if (curProvider && curProvider !== "openai" && curReal && !curIsOfficial && knownProviders().has(curProvider)) {
      const declared = vendor.has(curReal) ? "" : "（模型未在 providers.json 中声明，按第三方模型保留）";
      log(`restore(${reason}): 保持第三方 provider=${curProvider} model=${curReal}${declared}`);
      return;
    }

    // ③ 其余情况 → 回落登录态
    const official = pickOfficialModel([state.officialModel, curReal], vendor);

    let next = setTopLevelConfigString(text, "model_provider", "openai");
    next = setTopLevelConfigString(next, "model", official);

    if (next !== text) {
      writeConfigAtomic(next, "bak-boot");
      log(`restore(${reason}): 回落登录态 model=${official} provider=openai (changed, was model=${cur} provider=${curProvider})`);
    } else {
      log(`restore(${reason}): already login state (model=${official})`);
    }
  } catch (e) {
    log(`restore(${reason}) failed: ${e.message}`);
  }
}


// ── 极简本地接口：只负责 providers.json 的读写（页面「添加/删除供应商」用）──────

// ── 由 providers.json 生成 catalog + config 的 provider 块（不联网、不 spawn）────────
//    模型清单只放「当前启用供应商」的模型，且用**真名**（不带 @provider 后缀）
//    → 选择器里不会出现别家的模型，发给上游的也永远是真实模型名
function activeProviderId() {
  try {
    const pj = JSON.parse(fs.readFileSync(PROVIDERS, "utf8"));
    const en = pj && pj.enabled;
    if (en && (pj.providers || []).some((p) => String(p.id) === String(en))) return String(en);
  } catch (e) { /* noop */ }
  return "openai";
}

/** 读取一个模型目录文件；文件缺失或格式无效时返回空数组。 */
function catalogModels(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(j.models) && j.models.length) return j.models;
  } catch (e) { /* noop */ }
  return [];
}

function isOfficialModelSlug(slug) {
  return /^(?:gpt-|codex-)/i.test(String(slug || ""));
}

/**
 * 官方模型条目列表（用于界面展示和「已知官方模型」判定）：
 * 通用目录 model-catalog.json 里的官方命名条目 + 旧的 merged-catalog.json 快照。
 * 注意：官方模式不再把 config 指向这些文件（那会遮蔽 Codex 内置目录），这里只当「已知模型清单」用。
 */
function officialCatalog() {
  const out = [];
  const seen = new Set();
  const lists = [
    catalogModels(MODEL_CATALOG).filter((m) => isOfficialModelSlug(m && m.slug)),
    catalogModels(CATALOG),
  ];
  for (const list of lists) {
    for (const m of list) {
      const slug = String(m.slug || "");
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      out.push(m);
    }
  }
  return out;
}

/** 已知官方模型集合：官方目录里的条目 + 内置兜底模型。 */
function knownOfficialModels() {
  const set = new Set();
  for (const m of officialCatalog()) { const s = String(m.slug || ""); if (s) set.add(s); }
  set.add(OFFICIAL_FALLBACK);
  return set;
}

/** 挑一个可用的官方模型：候选里第一个「已知官方且不是供应商模型」的，否则用内置兜底。 */
function pickOfficialModel(candidates, vendor) {
  const known = knownOfficialModels();
  const v = vendor || new Set();
  for (const c of candidates || []) {
    const s = String(c || "").trim();
    if (s && known.has(s) && !v.has(s)) return s;
  }
  return OFFICIAL_FALLBACK;
}

/** 当前 providers.json 的运行时快照；文件缺失时也返回结构化空列表。 */
function currentProvidersPayload() {
  let pj = { enabled: "openai", include_official: true, providers: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(PROVIDERS, "utf8") || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) pj = parsed;
  } catch (e) { /* providers.json 不存在或损坏时使用空列表 */ }
  if (!Array.isArray(pj.providers)) pj.providers = [];
  if (!pj.enabled) pj.enabled = "openai";
  if (pj.include_official === undefined) pj.include_official = true;
  const official = officialCatalog().filter((m) => isOfficialModelSlug(m && m.slug));
  pj.officialModels = official.map((m) => String(m.slug));
  pj.display = {};
  for (const m of official) {
    const slug = String(m.slug || "");
    if (slug) pj.display[slug] = m.display_name || slug;
  }
  // 「最近一次官方模型」只在它确实是已知官方模型时才作数，否则前端恢复官方会写进一个不存在的模型
  const known = knownOfficialModels();
  const vendor = vendorModels();
  const last = String(readState().officialModel || "");
  const lastValid = Boolean(last) && known.has(last) && !vendor.has(last);
  pj.lastOfficialModel = lastValid ? last : "";
  pj.officialFallbackModel = pj.lastOfficialModel || OFFICIAL_FALLBACK;
  // 运行时真正生效的模型/provider（来自 config.toml 顶层，不是 providers.json 的 enabled）：
  // 多供应商页面用它高亮「当前」并默认选中对应详情
  let nowModel = "", nowProvider = "";
  try {
    const cfg = fs.readFileSync(CONFIG, "utf8");
    nowModel = String(topLevelConfigString(cfg, "model") || "");
    nowProvider = String(topLevelConfigString(cfg, "model_provider") || "") || "openai";
  } catch (e) { /* 没有 config.toml 时留空，前端回退到 enabled/openai */ }
  if (nowModel || nowProvider) pj.now = { model: nowModel, provider: nowProvider || "openai" };
  return pj;
}

/**
 * Codex 解析模型目录条目时要求的字段：缺一个，整份目录都会被判为无效配置。
 * （用真实 codex.exe 逐字段删除验证过，缺字段时 app-server 会退回内置目录。）
 */
const CATALOG_REQUIRED_FIELDS = [
  "slug", "display_name", "supported_reasoning_levels", "shell_type",
  "visibility", "supported_in_api", "priority", "support_verbosity",
  "truncation_policy", "experimental_supported_tools",
];

/** 条目是否带指令正文：base_instructions 或 model_messages.instructions_template 二选一。 */
function hasCatalogInstructions(m) {
  if (!m || typeof m !== "object") return false;
  if (typeof m.base_instructions === "string" && m.base_instructions) return true;
  const mm = m.model_messages;
  return !!(mm && typeof mm === "object" && typeof mm.instructions_template === "string" && mm.instructions_template);
}

/** 该条目能否被 Codex 当作模型目录解析。 */
function isValidCatalogEntry(m) {
  if (!m || typeof m !== "object") return false;
  for (const f of CATALOG_REQUIRED_FIELDS) if (m[f] === undefined) return false;
  return hasCatalogInstructions(m);
}

/** 应用安装目录里的模型目录模板发布副本；开发模式回退到仓库根目录。 */
function catalogTemplateSourcePath() {
  const candidates = [];
  try { if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, CATALOG_TEMPLATE_FILE)); } catch (e) { /* noop */ }
  try { if (process.execPath) candidates.push(path.join(path.dirname(process.execPath), CATALOG_TEMPLATE_FILE)); } catch (e) { /* noop */ }
  const devResources = process.env.CODEX_ELECTRON_RESOURCES_PATH;
  if (devResources && devResources.trim()) {
    const base = path.resolve(devResources.trim());
    candidates.push(path.join(base, CATALOG_TEMPLATE_FILE));
    candidates.push(path.resolve(base, "..", "..", CATALOG_TEMPLATE_FILE));
  }
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) { /* noop */ }
  }
  return candidates[0] || path.join(HOME, CATALOG_TEMPLATE_FILE);
}

/**
 * 把随包模板迁移到当前 CODEX_HOME（默认 ~/.codex）。
 * 幂等：用户目录里已有能用的模板就不动它；缺失/损坏时用发布副本自愈。
 */
function copyCatalogTemplateToHome() {
  const source = catalogTemplateSourcePath();
  const target = USER_CATALOG_TEMPLATE;
  if (!fs.existsSync(source)) return { ok: false, source, target, copied: false, error: "应用安装目录中缺少 " + CATALOG_TEMPLATE_FILE };
  let current = null;
  try { current = fs.readFileSync(target, "utf8"); } catch (e) { current = null; }
  if (current) {
    let parsed = null;
    try { parsed = JSON.parse(current); } catch (e) { parsed = null; }
    const usable = parsed && Array.isArray(parsed.models) && parsed.models.some(isValidCatalogEntry);
    if (usable) return { ok: true, source, target, copied: false };
  }
  try {
    fs.mkdirSync(HOME, { recursive: true });
    const tmp = target + ".tmp";
    try {
      fs.copyFileSync(source, tmp);
      try { fs.unlinkSync(target); } catch (e) { if (!e || e.code !== "ENOENT") throw e; }
      fs.renameSync(tmp, target);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* noop */ }
      throw e;
    }
  } catch (e) {
    return { ok: false, source, target, copied: false, error: e.message };
  }
  log(`catalog template: 已迁移 ${source} -> ${target}`);
  return { ok: true, source, target, copied: true };
}

/**
 * 第三方 catalog 的条目模板来源（按优先级）：
 *   1) 旧快照 merged-catalog.json
 *   2) 通用目录 model-catalog.json
 *   3) 随包模板迁移到 CODEX_HOME 的 model-catalog-template.json
 *   4) 安装目录里的发布副本
 * 只接受能被 Codex 解析的完整条目（缺 support_verbosity 等必填字段的一律跳过）。
 */
function catalogTemplate() {
  const candidates = catalogModels(CATALOG).concat(catalogModels(MODEL_CATALOG));
  const valid = candidates.filter(isValidCatalogEntry);
  const picked = valid.find((m) => m.base_instructions)
    || valid.find((m) => isOfficialModelSlug(m.slug) && m.model_messages)
    || valid.find((m) => m.model_messages)
    || valid[0];
  if (picked) return picked;
  copyCatalogTemplateToHome();
  const migrated = catalogModels(USER_CATALOG_TEMPLATE).find(isValidCatalogEntry);
  if (migrated) return migrated;
  const packaged = catalogModels(catalogTemplateSourcePath()).find(isValidCatalogEntry);
  if (packaged) return packaged;
  return null;
}
/** 模板文件存在但条目字段不全时，返回缺失字段名，用于给用户更准确的提示。 */
function catalogTemplateMissingFields() {
  const files = [CATALOG, MODEL_CATALOG, USER_CATALOG_TEMPLATE, catalogTemplateSourcePath()];
  for (const f of files) {
    const entries = catalogModels(f);
    if (!entries.length) continue;
    const bad = entries.find((m) => !isValidCatalogEntry(m));
    if (!bad) continue;
    const missing = CATALOG_REQUIRED_FIELDS.filter((k) => bad[k] === undefined);
    if (!hasCatalogInstructions(bad)) missing.push("base_instructions 或 model_messages.instructions_template");
    return missing;
  }
  return null;
}


/** 找出 config.toml 的顶层键；table 内同名键不参与。 */
function topLevelConfigEntries(cfg, key) {
  const lines = cfg.split(/\r?\n/);
  const entries = [];
  let inTable = false;
  lines.forEach((raw, index) => {
    const t = raw.trim();
    if (!t || t.startsWith("#")) return;
    if (t.startsWith("[")) { inTable = true; return; }
    if (inTable) return;
    const m = /^([A-Za-z0-9_-]+)\s*=/.exec(t);
    if (m && m[1] === key) entries.push({ index, raw });
  });
  return entries;
}

/** 读取顶层字符串键；不存在或格式无效时返回 null。 */
function topLevelConfigString(cfg, key) {
  const entry = topLevelConfigEntries(cfg, key)[0];
  if (!entry) return null;
  const assignment = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(entry.raw.trim());
  if (!assignment) return null;
  const raw = assignment[2].trim();
  const quote = raw[0];
  if (quote !== "'" && quote !== '"') return null;
  const end = raw.indexOf(quote, 1);
  if (end < 0) return null;
  const token = raw.slice(0, end + 1);
  if (quote === '"') {
    try { return JSON.parse(token); } catch (e) { return token.slice(1, -1).replace(/\\\\/g, "\\"); }
  }
  return token.slice(1, -1);
}

/* [CxTelemetryOff] v1 — [analytics] enabled=false 时，Electron 侧也拦截遥测上报端点 */
function configAnalyticsDisabled() {
  let cfg;
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { return false; }
  let inAnalytics = false;
  for (const raw of cfg.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      const m = /^\[([^\]]+)\]$/.exec(line);
      inAnalytics = !!m && m[1].trim() === "analytics";
      continue;
    }
    if (!inAnalytics) continue;
    const m = /^enabled\s*=\s*(true|false)\s*(?:#.*)?$/i.exec(line);
    if (m) return m[1].toLowerCase() === "false";
  }
  return false;
}

/**
 * Electron 侧没有配置项能单独关闭 Statsig 事件 / Sentry / Datadog 等遥测域名。
 * 配置 [analytics] enabled = false 后，这里提供统一的 URL 拦截器，由主进程
 * ApplicationNetwork 在发起请求前调用（只拦上报端点，放行 Statsig 的 /v1/initialize
 * 功能门控配置和正常模型/业务请求）。
 */
globalThis.__cxTelemetryBlocked = (function () {
  if (!configAnalyticsDisabled()) return undefined;
  const denyHost = /(?:^|[.-])(?:sentry\.io|datadoghq\.(?:com|eu)|statsigapi\.net)$/i;
  const denyPath = [
    /\/analytics-events(?:\/|$)/,
    /\/(?:v1|ces\/v1)\/(?:rgstr|sdk_exception)$/,
    /\/telemetry\/intake$/,
    /\/statsc\/flush$/,
    /\/v1\/log_event$/,
  ];
  return function (url) {
    try {
      const u = new URL(String(url));
      const host = u.hostname.toLowerCase();
      const p = u.pathname.replace(/\/+$/, "");
      if (denyHost.test(host)) return true;
      for (const re of denyPath) if (re.test(p)) return true;
      return false;
    } catch (e) {
      return false;
    }
  };
})();

/** 写入顶层字符串键；已有键原位替换，重复键只保留一个。 */
function setTopLevelConfigString(cfg, key, value) {
  const line = key + " = " + JSON.stringify(String(value));
  const entries = topLevelConfigEntries(cfg, key);
  const lines = cfg.split(/\r?\n/);
  if (entries.length) {
    lines[entries[0].index] = line;
    for (let i = entries.length - 1; i >= 1; i--) lines.splice(entries[i].index, 1);
    return lines.join("\n");
  }
  const at = cfg.search(/^[ \t]*\[/m);
  return at >= 0 ? cfg.slice(0, at) + line + "\n" + cfg.slice(at) : cfg.replace(/\s*$/, "\n") + line + "\n";
}

/** 删除顶层键；注释和 table 内同名键保留。 */
function removeTopLevelConfigKey(cfg, key) {
  const entries = topLevelConfigEntries(cfg, key);
  if (!entries.length) return cfg;
  const lines = cfg.split(/\r?\n/);
  for (let i = entries.length - 1; i >= 0; i--) lines.splice(entries[i].index, 1);
  return lines.join("\n");
}

/** 取 provider 表头里的 provider id；不是 provider 表返回 null。 */
function providerTableId(header) {
  const m = /^\[\[?model_providers\.([A-Za-z0-9_-]+)(?:\.[^\]]*)?\]\]?$/.exec(String(header || "").trim());
  return m ? m[1] : null;
}

/**
 * 删掉指定 provider 的配置表（含子表），带不带 # managed-by 标记都删。
 * 页面用 config/batchWrite 写出的表没有标记；守卫重写前必须先删同名表，
 * 否则同一个 provider 出现两张表 → Codex 报 duplicate key，整份 config.toml 失效。
 */
function removeProviderTables(cfg, ids) {
  const set = new Set((ids || []).map(String));
  if (!set.size) return cfg;
  const lines = String(cfg || "").split("\n");
  const out = [];
  let skip = false;
  for (const ln of lines) {
    const t = ln.trim();
    if (/^\[.*\]$/.test(t)) {                 // 任何表头行：同时结束上一段的跳过状态
      const id = providerTableId(t);
      skip = id !== null && set.has(id);
      if (skip) continue;
    }
    if (!skip) out.push(ln);
  }
  return out.join("\n");
}

/** 同一个 provider 出现多张表时只保留第一张（Codex 不允许重复表）。 */
function dedupeProviderTables(cfg) {
  const lines = String(cfg || "").split("\n");
  const seen = new Set();
  const out = [];
  let skip = false;
  for (const ln of lines) {
    const t = ln.trim();
    if (/^\[.*\]$/.test(t)) {
      const id = providerTableId(t);
      if (id !== null) {
        if (seen.has(id)) { skip = true; continue; }
        seen.add(id);
      }
      skip = false;
      out.push(ln);
      continue;
    }
    if (!skip) out.push(ln);
  }
  return out.join("\n");
}

/** 配置里出现多张同名 provider 表的 id 列表（Codex 会报 duplicate key）。 */
function duplicateProviderTables(cfg) {
  const count = new Map();
  for (const ln of String(cfg || "").split(/\r?\n/)) {
    const id = providerTableId(ln.trim());
    if (id === null) continue;
    count.set(id, (count.get(id) || 0) + 1);
  }
  return [...count.entries()].filter(([, n]) => n > 1).map(([id]) => id);
}

/** 校验供应商 id：只允许字母、数字、下划线、短横线（防路径穿越 / TOML 注入）。 */
function validateProviderIds(providers) {
  const ids = new Set();
  for (const p of providers || []) {
    if (!p || !p.id) throw new Error("每个供应商必须有 id");
    const id = String(p.id);
    if (!PROVIDER_ID_RE.test(id)) throw new Error("供应商 id 非法: " + id + "（只允许字母、数字、下划线、短横线）");
    if (ids.has(id)) throw new Error("id 重复: " + id);
    ids.add(id);
  }
  return ids;
}

function providerCatalogPath(id) {
  const sid = String(id || "");
  if (!PROVIDER_ID_RE.test(sid)) throw new Error("供应商 id 非法: " + sid);
  return path.join(HOME, "catalog-" + sid + ".json");
}

/**
 * 供应商被删除或改名后，清理它那份 catalog-<id>.json。
 * 只删这一类文件（名字由 provider id 拼出来），不碰 model-catalog.json / merged-catalog.json 等用户文件。
 */
function pruneProviderCatalogs(removedIds) {
  const removed = [];
  for (const id of removedIds || []) {
    if (!id) continue;
    if (!PROVIDER_ID_RE.test(String(id))) continue;   // 非法 id 不可能对应 catalog 文件
    const file = providerCatalogPath(id);
    try {
      if (fs.existsSync(file)) { fs.unlinkSync(file); removed.push(path.basename(file)); }
    } catch (e) { log(`删除模型清单失败 ${file}: ${e.message}`); }
  }
  if (removed.length) log(`已清理已删除供应商的模型清单: ${removed.join(", ")}`);
  return removed;
}

/** 把 config.toml 的顶层 model_catalog_json 指向给定文件；只接受含模型的现有文件。 */
function pointCatalogTo(file) {
  if (!catalogModels(file).length) throw new Error("模型目录不存在或没有模型: " + file);
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { throw new Error("读取 config.toml 失败: " + e.message); }
  const line = "model_catalog_json = '" + file + "'";
  const entries = topLevelConfigEntries(cfg, "model_catalog_json");
  const lines = cfg.split(/\r?\n/);
  let next;
  if (entries.length) {
    lines[entries[0].index] = line;
    for (let i = entries.length - 1; i >= 1; i--) lines.splice(entries[i].index, 1);
    next = lines.join("\n");
  } else {
    const modelEntry = topLevelConfigEntries(cfg, "model")[0];
    if (modelEntry) {
      lines.splice(modelEntry.index + 1, 0, line);
      next = lines.join("\n");
    } else {
      // 没有顶层 model 行：插到第一个 table 之前，避免落到某个 [table] 里面
      const at = cfg.search(/^\s*\[/m);
      next = at >= 0 ? cfg.slice(0, at) + line + "\n" + cfg.slice(at) : cfg.replace(/\s*$/, "\n") + line + "\n";
    }
  }
  if (next === cfg) return false;
  writeFileAtomic(CONFIG, next);
  return true;
}

/** 移除顶层 model_catalog_json，让官方模式回落到 Codex 内置模型目录。 */
function removeCatalogPointer() {
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { throw new Error("读取 config.toml 失败: " + e.message); }
  const entries = topLevelConfigEntries(cfg, "model_catalog_json");
  if (!entries.length) return false;
  const lines = cfg.split(/\r?\n/);
  for (let i = entries.length - 1; i >= 0; i--) lines.splice(entries[i].index, 1);
  writeFileAtomic(CONFIG, lines.join("\n"));
  return true;
}

/**
 * 回落官方：切回 openai provider + 已知官方模型，删掉被删供应商的配置表和第三方 catalog 指针。
 * （config 是热读的，但 model_catalog_json / provider 块的组合必须自洽，否则 Codex 会拿不到模型）
 */
function fallbackToOfficial(removedIds) {
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { throw new Error("读取 config.toml 失败: " + e.message); }
  const model = pickOfficialModel([readState().officialModel], vendorModels());
  let next = removeTopLevelConfigKey(cfg, "model_catalog_json");
  next = removeProviderTables(next, removedIds || []);
  next = setTopLevelConfigString(next, "model_provider", "openai");
  next = setTopLevelConfigString(next, "model", model);
  const backup = writeConfigAtomic(next, "bak-cx");
  log(`回落官方：model=${model} provider=openai（备份 ${backup || "无"}）`);
  return { model, backup };
}

/**
 * 选哪个供应商就用哪份 catalog：
 *   官方 → 不写 model_catalog_json，用 Codex 内置模型目录（旧 merged-catalog 快照不再遮蔽内置模型）
 *   第三方 id → catalog-<id>.json（按它的模型列表新建）
 * config.toml 的 model_catalog_json 指到对应文件（冷读，切换后需重启）
 * 同时重写 config 里带 `# managed-by: providers.json` 的 [model_providers.*] 块。
 * 改 config 之前一定先留唯一时间戳备份。
 */
function rebuildCatalog() {
  const j = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return d; } };
  const pj = j(PROVIDERS, { providers: [] });
  const providers = Array.isArray(pj.providers) ? pj.providers : [];
  validateProviderIds(providers);
  const official = officialCatalog();

  const activeId = activeProviderId();
  // 官方永远用内置 provider：providers.json 里就算残留 openai 条目也不参与
  const active = activeId === "openai" ? null : providers.find((p) => String(p.id) === activeId);

  let file = null;
  let added = 0;
  let total = official.length;
  let pointed = false;

  if (active) {
    const template = catalogTemplate();
    if (!template) {
      const missing = catalogTemplateMissingFields();
      if (missing && missing.length) {
        throw new Error("模型目录模板字段不完整（缺少 " + missing.join(", ") + "），无法生成第三方模型清单");
      }
      throw new Error("找不到可用的模型目录模板，无法生成第三方模型清单");
    }
    const list = [];
    (active.models || []).forEach((midRaw) => {
      const mid = String(midRaw);
      if (!mid) return;
      const e = JSON.parse(JSON.stringify(template));
      e.slug = mid;
      e.display_name = mid;
      e.priority = list.length + 10;
      delete e.id;
      list.push(e);
    });
    if (!list.length) throw new Error("供应商「" + active.id + "」没有模型，无法生成模型清单");
    // 生成后先按 Codex 的 schema 自检：字段不全就报错，不写坏 config
    const bad = list.find((m) => !isValidCatalogEntry(m));
    if (bad) throw new Error("模型目录模板字段不完整（缺少 " + CATALOG_REQUIRED_FIELDS.filter((f) => bad[f] === undefined).join(", ") + "），无法生成第三方模型清单");
    file = providerCatalogPath(active.id);
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ models: list }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
    added = list.length;
    total = list.length;
  }

  // ── 下面开始改 config.toml：先留一份唯一时间戳备份，再原子写 ──
  // （备份必须早于任何修改，否则备份里存的已经是改过的内容）
  const backup = backupConfig("bak-cx");
  if (active) {
    pointed = pointCatalogTo(file);
  } else {
    // 官方模式一律删掉 model_catalog_json：旧的 merged-catalog 快照会遮蔽 Codex 内置模型目录
    pointed = removeCatalogPointer();
  }

  // 写 config.toml 的 provider 块：先精确删除托管段，再按当前 providers 追加
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { /* noop */ }
  const TAG = "# managed-by: providers.json";
  const lines = cfg.split("\n");
  const out = [];
  let dropHeader = false;       // 刚读到 TAG，下一行（表头）要丢
  let inManaged = false;        // 正在丢托管块的正文
  for (const ln of lines) {
    const t = ln.trim();
    if (t === TAG) { dropHeader = true; inManaged = false; continue; }
    if (/^\[/.test(t)) {
      if (dropHeader) { dropHeader = false; inManaged = true; continue; }  // 托管块表头
      inManaged = false;                                                    // 其他 section
      out.push(ln); continue;
    }
    if (dropHeader || inManaged) continue;                                  // 托管块正文/空行
    out.push(ln);
  }
  // 追加托管块之前先删掉同名表：页面用 config/batchWrite 写的表没有 # managed-by 标记，
  // 不删就会留下两张同名表 → Codex duplicate key，整份 config.toml 失效
  const managedIds = providers
    .filter((p) => p && p.id && String(p.id) !== "openai")
    .map((p) => String(p.id));
  let nextCfg = dedupeProviderTables(removeProviderTables(out.join("\n"), managedIds))
    .replace(/\n{3,}/g, "\n\n").trimEnd();
  // 官方（openai）用内置 provider，绝不能写 [model_providers.openai]：
  // 以前会把界面上的占位符（base_url="由应用内置"、wire_api="—"）写进去，app-server 直接报
  // unknown variant `—`, expected `responses`
  const blocks = providers
    .filter((p) => p && p.id && String(p.id) !== "openai")
    .map((p) => [
      TAG,
      "[model_providers." + p.id + "]",
      'name = ' + JSON.stringify(p.name || p.id),
      'base_url = ' + JSON.stringify(p.base_url || ""),
      'wire_api = ' + JSON.stringify(normWireApi(p.wire_api)),
      'env_key = ' + JSON.stringify(p.env_key || ""),
    ].join("\n")).join("\n\n");
  if (blocks) nextCfg += "\n\n" + blocks;
  writeFileAtomic(CONFIG, nextCfg + "\n");

  const target = file ? path.basename(file) : "Codex 内置目录";
  log(`rebuildCatalog: 启用=${activeId} → ${target}（${total} 条模型，其中第三方 ${added} 条）${pointed ? "，已切换 model_catalog_json" : ""}，配置备份 ${backup || "无"}`);
  return { ok: true, added, total, enabled: activeId, catalog: target };
}

/** 启动时：config 指向的 catalog 与「当前启用那家」不一致就重建 */
function autoRebuildIfNeeded() {
  try {
    let pj = { providers: [] };
    if (fs.existsSync(PROVIDERS)) {
      try { pj = JSON.parse(fs.readFileSync(PROVIDERS, "utf8")); } catch (e) { /* noop */ }
    }
    const providers = Array.isArray(pj.providers) ? pj.providers : [];
    const activeId = activeProviderId();
    const active = activeId === "openai" ? null : providers.find((p) => String(p.id) === activeId);
    // 官方模式不再指向任何外部目录：config 里必须没有 model_catalog_json 指针
    const expectFile = active ? providerCatalogPath(active.id) : null;
    const want = new Set(active ? (active.models || []).map(String) : officialCatalog().map((m) => String(m.slug)));

    let need = false;
    try {
      const cfg = fs.readFileSync(CONFIG, "utf8");
      const cm = topLevelConfigString(cfg, "model_catalog_json");
      if (active) {
        if (!cm) need = true;
        else if (path.resolve(cm) !== path.resolve(expectFile)) need = true;
      } else {
        // 官方模式：配置里不能残留任何 model_catalog_json 指针，否则旧快照会遮蔽 Codex 内置目录
        if (cm) need = true;
      }
      // 同一个 provider 出现两张表 → Codex 报 duplicate key，整份 config.toml 失效，必须重建修复
      if (!need && duplicateProviderTables(cfg).length) need = true;
    } catch (e) { need = true; }

    if (!need && expectFile) {
      try {
        const cat = JSON.parse(fs.readFileSync(expectFile, "utf8"));
        const have = new Set();
        let hasSlug = false;
        (cat.models || []).forEach((m) => {
          const sl = String(m.slug || "");
          if (sl.indexOf("@") >= 0) { hasSlug = true; return; }
          have.add(sl);
        });
        need = hasSlug || have.size !== want.size || [...want].some((x) => !have.has(x));
      } catch (e) { need = true; }
    }
    // 只有第三方目录由 providers.json 生成；官方快照不应因 providers.json 更新而反复重建。
    if (!need && expectFile && active) {
      try { need = fs.statSync(PROVIDERS).mtimeMs > fs.statSync(expectFile).mtimeMs; } catch (e) { need = true; }
    }
    if (need) rebuildCatalog();
  } catch (e) { log(`autoRebuild failed: ${e.message}`); }
}

/** 环境变量名合法性：官方网关页同款规则（字母/下划线开头，后跟字母数字下划线）。 */
function validEnvVarName(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name || "").trim());
}

/** 官方模型提供商页“API 密钥”框的存储：{ "ENV_NAME": "secret" }（只在本机，不写入 config.toml）。 */
function readProviderKeyMap() {
  try {
    const j = JSON.parse(fs.readFileSync(PROVIDER_KEYS, "utf8"));
    if (j && typeof j === "object" && !Array.isArray(j)) return j;
  } catch (e) { /* noop */ }
  return {};
}
function writeProviderKeyMap(map) {
  writeFileAtomic(PROVIDER_KEYS, JSON.stringify(map, null, 2) + "\n");
}

/** 从 config.toml 的 [model_providers.<id>] 表里取 env_key（raw 文本，只看顶层表）。 */
function providerEnvKeyFor(providerId) {
  const id = String(providerId || "").trim();
  if (!id || id === "openai") return "";
  try {
    const text = fs.readFileSync(CONFIG, "utf8");
    const lines = text.split(/\r?\n/);
    let inside = false;
    for (const raw of lines) {
      const t = raw.trim();
      if (/^\[.*\]$/.test(t)) {
        if (inside) break;
        const m = /^\[model_providers\.(.+)\]$/.exec(t);
        if (m) {
          let key = m[1].trim();
          if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) key = key.slice(1, -1);
          if (key === id) inside = true;
        }
        continue;
      }
      if (!inside) continue;
      const m = /^env_key\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(t);
      if (m) return (m[1] !== undefined ? m[1] : m[2]).trim();
    }
  } catch (e) { /* noop */ }
  return "";
}

/** 当前 config.toml 顶层 model_provider 对应的 env_key（用来判断改密钥后要不要热重启）。 */
function activeProviderEnvKey() {
  try {
    const cfg = fs.readFileSync(CONFIG, "utf8");
    const pid = String(topLevelConfigString(cfg, "model_provider") || "openai").trim();
    return providerEnvKeyFor(pid);
  } catch (e) { return ""; }
}

/** 读取 config.toml 里全部顶层 [model_providers.<id>] 表的关键字段（只认顶层表，子表忽略）。 */
function readConfigProviders() {
  const out = {};
  let text = "";
  try { text = fs.readFileSync(CONFIG, "utf8"); } catch (e) { return out; }
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith("#")) continue;
    if (t.startsWith("[")) {
      const m = /^\[model_providers\.(.+)\]$/.exec(t);
      let id = "";
      if (m) {
        id = m[1].trim();
        if ((id.startsWith('"') && id.endsWith('"')) || (id.startsWith("'") && id.endsWith("'"))) id = id.slice(1, -1);
        if (id.indexOf(".") >= 0) id = "";
      }
      if (id && PROVIDER_ID_RE.test(id)) {
        if (!out[id]) out[id] = { id: id, name: "", baseUrl: "", envKey: "", wireApi: "" };
        cur = out[id];
      } else cur = null;
      continue;
    }
    if (!cur) continue;
    const pick = (re) => {
      const mm = re.exec(t);
      if (!mm) return null;
      return mm[1] !== undefined ? mm[1].replace(/\\(.)/g, "$1") : mm[2];
    };
    if (/^name\s*=/.test(t)) { const v = pick(/^name\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/); if (v !== null) cur.name = v; }
    else if (/^base_url\s*=/.test(t)) { const v = pick(/^base_url\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/); if (v !== null) cur.baseUrl = v; }
    else if (/^env_key\s*=/.test(t)) { const v = pick(/^env_key\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/); if (v !== null) cur.envKey = v; }
    else if (/^wire_api\s*=/.test(t)) { const v = pick(/^wire_api\s*=\s*(?:"([^"]*)"|'([^']*)')/); if (v !== null) cur.wireApi = v; }
  }
  return out;
}

/** 官方新建供应商 id 规则（与渲染层同款：小写 slug，重名追加 -2、-3…）。 */
function providerSlug(name) {
  const trimmed = String(name || "").trim();
  const base = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "gateway";
  const providers = readConfigProviders();
  const used = new Set(Object.keys(providers));
  for (const id of Object.keys(providers)) if (providers[id].name) used.add(String(providers[id].name).trim());
  if (providers[base] && String(providers[base].name || "").trim() === trimmed) return base;
  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n++) if (!used.has(base + "-" + n) && !providers[base + "-" + n]) return base + "-" + n;
  return base + "-" + Date.now();
}

/** 把对话框字段（providerId / 名称 / 基础 URL / env_key）解析成 config.toml 里的 provider id。 */
function resolveProviderId(info) {
  const i = info || {};
  const providers = readConfigProviders();
  const explicit = String(i.providerId || "").trim();
  if (explicit && PROVIDER_ID_RE.test(explicit) && providers[explicit]) return explicit;
  const name = String(i.name || "").trim();
  const baseUrl = String(i.baseUrl || "").trim().replace(/\/+$/, "");
  if (name) {
    if (providers[name]) return name;
    const byName = Object.keys(providers).filter((id) => String(providers[id].name || "").trim() === name);
    if (byName.length === 1) return byName[0];
    // 对话框里填了名称但 config 里没有同名块：这是“正在新增/改名”的供应商。
    // 不能再按 base_url / env_key 兜底到别的供应商（否则新供应商复用现有 URL/env_key 时，
    // 密钥和模型列表会被写到旧供应商名下，绕过查重），直接按名称生成新 slug。
    return providerSlug(name);
  }
  if (baseUrl) {
    const byUrl = Object.keys(providers).filter((id) => String(providers[id].baseUrl || "").trim().replace(/\/+$/, "") === baseUrl);
    if (byUrl.length === 1) return byUrl[0];
  }
  // 环境变量名只在对话框没给名称/URL 时兜底：填着新供应商的名称+URL 时即便 env_key 与旧供应商
  // 同名，也必须解析成“新供应商”，否则会被当成旧供应商本人而绕过查重（密钥被写到旧供应商名下）。
  if (!name && !baseUrl) {
    const env = String(i.envKey || "").trim();
    if (validEnvVarName(env)) {
      const byEnv = Object.keys(providers).filter((id) => String(providers[id].envKey || "").trim() === env);
      if (byEnv.length === 1) return byEnv[0];
    }
  }
  if (name) return providerSlug(name);
  if (explicit && PROVIDER_ID_RE.test(explicit)) return explicit;
  return "";
}

/** 模型名输入（字符串按空白/逗号/分号分隔，或数组）→ 去重后的合法模型名列表。 */
function parseModelList(input) {
  const raw = Array.isArray(input) ? input : String(input == null ? "" : input).split(/[\s,，;；]+/);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const s = String(item == null ? "" : item).trim();
    if (!s || s.length > 200) continue;
    let bad = false;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 32 || c === 127) { bad = true; break; } }
    if (bad || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** 每个供应商的模型列表：{ "<providerId>": ["model-a", ...] }（~/.codex/provider-models.json）。 */
function readProviderModelsMap() {
  const out = {};
  try {
    const j = JSON.parse(fs.readFileSync(PROVIDER_MODELS, "utf8"));
    if (j && typeof j === "object" && !Array.isArray(j)) {
      for (const k of Object.keys(j)) {
        const id = String(k || "").trim();
        if (!id || !PROVIDER_ID_RE.test(id)) continue;
        const list = parseModelList(Array.isArray(j[k]) ? j[k] : []);
        if (list.length) out[id] = list;
      }
    }
  } catch (e) { /* noop */ }
  return out;
}
function writeProviderModelsMap(map) {
  const clean = {};
  for (const k of Object.keys(map || {})) {
    const id = String(k || "").trim();
    const list = parseModelList(map[k]);
    if (id && PROVIDER_ID_RE.test(id) && list.length) clean[id] = list;
  }
  writeFileAtomic(PROVIDER_MODELS, JSON.stringify(clean, null, 2) + "\n");
}

/** 用模板生成某供应商的模型目录条目（同旧 rebuildCatalog：slug/display_name=模型名，priority 顺排）。 */
function buildProviderCatalogEntries(models) {
  const names = parseModelList(models);
  if (!names.length) return [];
  const template = catalogTemplate();
  if (!template) {
    const missing = catalogTemplateMissingFields();
    if (missing && missing.length) throw new Error("模型目录模板字段不完整（缺少 " + missing.join(", ") + "），无法生成模型清单");
    throw new Error("找不到可用的模型目录模板，无法生成模型清单");
  }
  const list = [];
  for (const mid of names) {
    const e = JSON.parse(JSON.stringify(template));
    e.slug = mid; e.display_name = mid; e.priority = list.length + 10; delete e.id;
    const missing = CATALOG_REQUIRED_FIELDS.filter((f) => e[f] === undefined);
    if (missing.length || !isValidCatalogEntry(e)) {
      throw new Error("模型目录模板字段不完整（缺少 " + (missing.join(", ") || "base_instructions 或 model_messages.instructions_template") + "），无法生成模型清单");
    }
    list.push(e);
  }
  return list;
}

/** 写 ~/.codex/catalog-<id>.json（内容没变就不写），返回 { file, changed }。 */
function writeProviderCatalog(providerId, models) {
  const id = String(providerId || "").trim();
  if (!id || !PROVIDER_ID_RE.test(id)) throw new Error("供应商 id 非法: " + id);
  const list = buildProviderCatalogEntries(models);
  if (!list.length) throw new Error("模型列表为空");
  const file = providerCatalogPath(id);
  const content = JSON.stringify({ models: list }, null, 2) + "\n";
  let old = null;
  try { old = fs.readFileSync(file, "utf8"); } catch (e) { old = null; }
  const changed = old !== content;
  if (changed) writeFileAtomic(file, content);
  return { file: file, changed: changed };
}

/**
 * 让 config.toml 顶层的 model_catalog_json 对齐某个供应商：
 *   该供应商保存过模型列表 → 生成 catalog-<id>.json 并把指针指过去；
 *   没保存过 → 若当前指针是我们生成的 catalog-*.json（别的供应商或已清空）就撤掉指针回落内置目录，否则保持原样。
 */
function syncCatalogForProvider(providerId) {
  const id = String(providerId || "").trim();
  if (!id || !PROVIDER_ID_RE.test(id)) return { changed: false };
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { return { changed: false }; }
  const cur = String(topLevelConfigString(cfg, "model_catalog_json") || "");
  const map = readProviderModelsMap();
  const models = Array.isArray(map[id]) ? map[id] : [];
  const managedRe = /^catalog-[A-Za-z0-9_-]+\.json$/;
  if (!models.length) {
    let isManaged = false;
    try {
      isManaged = !!cur && path.dirname(path.resolve(cur)) === path.resolve(HOME) && managedRe.test(path.basename(cur));
    } catch (e) { isManaged = false; }
    if (isManaged) {
      const removed = removeCatalogPointer();
      if (removed) log(`syncCatalog: ${id} 无模型列表 → 移除 model_catalog_json（${path.basename(cur)}），回落内置目录`);
      return { changed: removed, action: "removed" };
    }
    return { changed: false, action: "none" };
  }
  try {
    const w = writeProviderCatalog(id, models);
    const pointed = pointCatalogTo(w.file);
    if (pointed) log(`syncCatalog: ${id} → ${path.basename(w.file)}（${models.length} 个模型），已更新 model_catalog_json`);
    else if (w.changed) log(`syncCatalog: ${id} 模型列表已变化，重写 ${path.basename(w.file)}（${models.length} 个模型）`);
    // changed 包含“目录文件内容重写”：指针虽然没变，模型服务也得热重启才能读到新目录
    return { changed: pointed || w.changed, action: "pointed", catalog: path.basename(w.file), file: w.file, count: models.length, rewritten: w.changed };
  } catch (e) {
    log(`syncCatalog failed: ${id}: ${e.message}`);
    return { changed: false, error: e.message };
  }
}

/** 按 config.toml 当前 model_provider 同步目录指针（启动时 / 热重启前调用）。 */
function syncActiveProviderCatalog() {
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { return { changed: false, provider: "" }; }
  const active = String(topLevelConfigString(cfg, "model_provider") || "openai").trim() || "openai";
  const r = syncCatalogForProvider(active);
  r.provider = active;
  return r;
}

/** config.toml 顶层当前 model_provider（缺省 openai）。 */
function currentModelProvider() {
  try {
    const cfg = fs.readFileSync(CONFIG, "utf8");
    return String(topLevelConfigString(cfg, "model_provider") || "openai").trim() || "openai";
  } catch (e) { return ""; }
}

/** 供应商集合快照（id 列表 + 各自 env_key），用于识别「删除 / 改名」。 */
function readProviderSnapshot() {
  const providers = readConfigProviders();
  const env = {};
  for (const id of Object.keys(providers)) env[id] = String(providers[id].envKey || "").trim();
  return { ids: Object.keys(providers).sort().join(","), env: env, map: providers };
}

/**
 * 供应商列表变化后的孤儿/改名处理：
 *  - 某个 id 消失且新出现的 id 与它 env_key 相同 → 视为「改名」，迁移密钥归属、模型列表和 catalog 文件；
 *  - 否则视为「删除」：清理 provider-keys.json 里属于它的密钥、provider-models.json 的模型列表、
 *    未被 model_catalog_json 引用的 catalog-<id>.json（官方删除只删 config.toml 的块，这些会变孤儿）。
 */
function cleanupProviderChange(prev) {
  const cur = readConfigProviders();
  const removed = Object.keys(prev.map || {}).filter((id) => !cur[id]);
  if (!removed.length) return;
  const added = Object.keys(cur).filter((id) => !prev.map[id]);
  for (const r of removed) {
    const envR = String((prev.map[r] && prev.map[r].envKey) || "").trim();
    const renamed = envR ? added.filter((a) => String(cur[a].envKey || "").trim() === envR) : [];
    if (renamed.length === 1) {
      const a = renamed[0];
      const keys = readProviderKeyMap();
      let kc = false;
      for (const env of Object.keys(keys)) {
        const ent = providerKeyEntry(keys[env]);
        if (ent.provider === r) { ent.provider = a; keys[env] = ent; kc = true; }
      }
      if (kc) { writeProviderKeyMap(keys); log(`provider-watch: ${r} → ${a}（改名），密钥归属已迁移`); }
      const map = readProviderModelsMap();
      if (map[r] && !map[a]) { map[a] = map[r]; delete map[r]; writeProviderModelsMap(map); log(`provider-watch: ${r} → ${a}（改名），模型列表已迁移`); }
      else if (map[r]) { delete map[r]; writeProviderModelsMap(map); }
      try {
        const oldF = providerCatalogPath(r), newF = providerCatalogPath(a);
        if (fs.existsSync(oldF) && !fs.existsSync(newF)) fs.renameSync(oldF, newF);
      } catch (e) { /* noop */ }
      continue;
    }
    const keys = readProviderKeyMap();
    let kc = false;
    for (const env of Object.keys(keys)) {
      const ent = providerKeyEntry(keys[env]);
      if (ent.provider === r) { delete keys[env]; kc = true; }
    }
    if (kc) { writeProviderKeyMap(keys); log(`provider-watch: ${r} 已删除，清理其保存的密钥`); }
    const map = readProviderModelsMap();
    if (map[r]) { delete map[r]; writeProviderModelsMap(map); log(`provider-watch: ${r} 已删除，清理其模型列表`); }
    try {
      const oldF = providerCatalogPath(r);
      let ptr = "";
      try { ptr = String(topLevelConfigString(fs.readFileSync(CONFIG, "utf8"), "model_catalog_json") || ""); } catch (e) { /* noop */ }
      if (fs.existsSync(oldF) && (!ptr || path.resolve(ptr) !== path.resolve(oldF))) {
        fs.unlinkSync(oldF);
        log(`provider-watch: ${r} 已删除，清理 ${path.basename(oldF)}`);
      }
    } catch (e) { /* noop */ }
  }
}

/**
 * 监听 config.toml：官方「切换提供商」是渲染层直接发 config/value/write（写顶层 model_provider），
 * 不经过主进程的 restart()/setDefaultModelProvider 包装。这里轮询文件，一旦 model_provider 变化就
 * 立刻按新供应商切换 model_catalog_json 并重注入密钥——早于用户点官方“重启 ChatGPT”，重启后即生效。
 * 供应商列表变化（官方添加/删除/改名）时顺带清理孤儿密钥与模型列表。
 */
function startProviderWatcher() {
  let last = currentModelProvider();
  let snap = readProviderSnapshot();
  let timer = null;
  const check = () => {
    try {
      const curSnap = readProviderSnapshot();
      if (curSnap.ids !== snap.ids) cleanupProviderChange(snap);
      snap = curSnap;
    } catch (e) { log("provider-watch snapshot failed: " + e.message); }
    const cur = currentModelProvider();
    if (!cur || cur === last) return;
    const prev = last;
    last = cur;
    log(`provider-watch: model_provider ${prev} → ${cur}，同步模型目录与密钥`);
    try { applyProviderKeys(); } catch (e) { log("provider-watch applyProviderKeys failed: " + e.message); }
    try { syncActiveProviderCatalog(); } catch (e) { log("provider-watch syncCatalog failed: " + e.message); }
  };
  try {
    fs.watchFile(CONFIG, { interval: 350 }, () => { clearTimeout(timer); timer = setTimeout(check, 120); });
  } catch (e) { /* 兜底定时器仍会检查 */ }
  setInterval(check, 900);
}

/** 首次启用：provider-models.json 不存在时，把当前 model_catalog_json 里的模型归到当前供应商名下（保留原行为）。 */
function seedProviderModelsFromConfig() {
  try { if (fs.existsSync(PROVIDER_MODELS)) return { seeded: false }; } catch (e) { /* noop */ }
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { return { seeded: false }; }
  const pid = String(topLevelConfigString(cfg, "model_provider") || "openai").trim();
  if (!pid || pid === "openai" || !PROVIDER_ID_RE.test(pid)) return { seeded: false };
  const cur = String(topLevelConfigString(cfg, "model_catalog_json") || "");
  if (!cur) return { seeded: false };
  const models = parseModelList(catalogModels(cur).map((m) => m && m.slug).filter(Boolean));
  if (!models.length) return { seeded: false };
  const map = {}; map[pid] = models;
  writeProviderModelsMap(map);
  log(`provider-models: 首次迁移 ${pid} ← ${models.length} 个模型（来自 ${path.basename(cur)}）`);
  return { seeded: true, provider: pid, models: models };
}

/** provider-keys.json 条目兼容旧的纯字符串和新的 { key, provider } 归属记录。 */
function providerKeyEntry(v) {
  if (typeof v === "string") return { key: v.trim(), provider: "" };
  if (v && typeof v === "object") return { key: String(v.key || "").trim(), provider: String(v.provider || "").trim() };
  return { key: "", provider: "" };
}

/**
 * 环境变量名查重：同一个 env_key 不允许被两个供应商使用（process.env 只有一个值，会密钥混用）。
 * 检查 ① config.toml 里其它 [model_providers.<id>] 的 env_key；② provider-keys.json 已保存密钥的归属。
 * 返回 "" 表示可用，否则返回给用户看的原因。
 */
function providerConflict(env, providerId) {
  const e = String(env || "").trim();
  const self = String(providerId || "").trim();
  if (!validEnvVarName(e)) return "环境变量名不合法（字母/下划线开头，只允许字母、数字、下划线）";
  const providers = readConfigProviders();
  for (const id of Object.keys(providers)) {
    if (id === self || id === "openai") continue;
    if (String(providers[id].envKey || "").trim() === e) {
      const nm = String(providers[id].name || "").trim() || id;
      return "环境变量名 " + e + " 已被供应商「" + nm + "」（model_providers." + id + "）使用，同一个环境变量不能给两个供应商用；请换一个环境变量名（或先修改对方的 env_key）";
    }
  }
  const map = readProviderKeyMap();
  if (Object.prototype.hasOwnProperty.call(map, e)) {
    const ent = providerKeyEntry(map[e]);
    if (ent.key && ent.provider && ent.provider !== self) {
      return "环境变量名 " + e + " 已保存的密钥属于供应商「" + ent.provider + "」，不能给别的供应商复用；请先清除该密钥或换一个环境变量名";
    }
    if (ent.key && !ent.provider) {
      return "环境变量名 " + e + " 已有本机保存的密钥（归属未知），为避免密钥混用请先清除它或换一个环境变量名";
    }
  }
  return "";
}

/** 官方切换供应商 / 重启模型服务前（app-server-host restart() 内由 patch-boot.js 注入调用）：重注入密钥 + 对齐目录指针。 */
globalThis.__cxSyncCatalogBeforeRestart = function () {
  try { applyProviderKeys(); } catch (e) { log("pre-restart applyProviderKeys failed: " + e.message); }
  try { syncActiveProviderCatalog(); } catch (e) { log("pre-restart syncCatalog failed: " + e.message); }
};

/**
 * 把供应商的密钥写进环境变量：process.env[env_key] = api_key
 * 来源：① 旧 providers.json（provA/provB 旧配置保留）；② 官方供应商页“API 密钥”框 → provider-keys.json。
 * 防混用规则：
 *   - 旧 providers.json 条目只有在 config.toml 仍存在同 id 的 [model_providers.<id>] 且 env_key 一致时才注入
 *     （provA 的块删掉后，它的密钥不会再因为 env_key 同名被别的供应商拿去用）；
 *   - provider-keys.json 条目必须归属该 env_key 对应的那个供应商；
 *   - 同一个 env_key 若被多个供应商块同时占用，整个跳过不注入。
 * 必须在 spawn app-server 之前执行（run() 里排在 startProviderApi 之前）；热重启前也会重新 apply。
 */
function applyProviderKeys() {
  const changed = [];
  const skipped = [];
  const applied = {};          // env 名 → 实际要注入的密钥（写进 sidecar，供每次 spawn 使用）
  const managed = new Set();   // 由本补丁托管的 env 名（清除密钥时要从继承的环境里删掉）
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { cfg = ""; }
  const providers = readConfigProviders();
  const envUse = new Map();   // env -> [providerId...]
  for (const id of Object.keys(providers)) {
    if (id === "openai") continue;
    const env = String(providers[id].envKey || "").trim();
    if (!validEnvVarName(env)) continue;
    managed.add(env);
    if (!envUse.has(env)) envUse.set(env, []);
    envUse.get(env).push(id);
  }
  // 上一次 sidecar 的托管清单 / provider-keys.json 里的变量名也算托管：供应商删除或 env 改名后能清掉旧变量
  try {
    const prev = JSON.parse(fs.readFileSync(PROVIDER_ENV_SIDECAR, "utf8"));
    for (const n of (prev && prev.managed) || []) if (validEnvVarName(String(n || "").trim())) managed.add(String(n).trim());
  } catch (e) { /* noop */ }
  const setKey = (name, key, source) => {
    const n = String(name || "").trim(), k = String(key || "").trim();
    if (!validEnvVarName(n) || !k) return false;
    applied[n] = k;
    if (process.env[n] === k) return false;
    process.env[n] = k;
    changed.push(n + "(" + source + ")");
    return true;
  };
  // ① 旧 providers.json
  let legacy = { providers: [] };
  try { legacy = JSON.parse(fs.readFileSync(PROVIDERS, "utf8")); }
  catch (e) { legacy = { providers: [] }; }
  for (const p of legacy.providers ?? []) {
    if (!p) continue;
    const id = String(p.id || "").trim();
    const env = String(p.env_key || "").trim();
    if (!validEnvVarName(env)) continue;
    managed.add(env);
    const block = id ? providers[id] : null;
    if (!block) { skipped.push((id || "?") + ":config.toml 已无此供应商"); continue; }
    if (String(block.envKey || "").trim() !== env) { skipped.push(id + ":env_key 已改为 " + (block.envKey || "（空）")); continue; }
    const users = envUse.get(env) || [];
    if (users.length > 1) { skipped.push(id + ":" + env + " 被 " + users.join("、") + " 共用"); continue; }
    setKey(env, p.api_key, "providers.json:" + id);
  }
  // ② provider-keys.json（官方页填写的密钥）
  const officialKeys = readProviderKeyMap();
  for (const name of Object.keys(officialKeys)) {
    const env = String(name || "").trim();
    if (validEnvVarName(env)) managed.add(env);
    const ent = providerKeyEntry(officialKeys[name]);
    if (!validEnvVarName(env) || !ent.key) continue;
    const users = envUse.get(env) || [];
    if (!users.length) { skipped.push((ent.provider || "?") + ":" + env + " 无对应供应商"); continue; }
    if (users.length > 1) { skipped.push((ent.provider || "?") + ":" + env + " 被 " + users.join("、") + " 共用"); continue; }
    if (!ent.provider) {
      // 旧版 provider-keys.json 只有 "ENV": "密钥"（无归属）：仅当该 env_key 只被一个供应商使用时，
      // 才把归属补记成它并注入；多供应商共用/无供应商时仍不注入（避免密钥混用）。
      ent.provider = users[0];
      try {
        const m2 = readProviderKeyMap();
        m2[env] = { key: ent.key, provider: ent.provider, updatedAt: (m2[env] && m2[env].updatedAt) || new Date().toISOString() };
        writeProviderKeyMap(m2);
        log(`applyProviderKeys: 旧密钥 ${env} 归属迁移为 ${ent.provider}`);
      } catch (e) { log("applyProviderKeys: 旧密钥归属写回失败 " + e.message); }
    }
    if (ent.provider !== users[0]) { skipped.push(ent.provider + ":" + env + " 实际属于 " + users[0] + "，不注入"); continue; }
    setKey(env, ent.key, "provider-keys.json:" + ent.provider);
  }
  if (changed.length) log(`applyProviderKeys: 写入 ${changed.length} 个环境变量 ${changed.join(", ")}`);
  if (skipped.length) log(`applyProviderKeys: 跳过 ${skipped.join("；")}`);
  if (!changed.length && !skipped.length) {
    const waiting = [];
    for (const p of legacy.providers ?? []) {
      if (p && validEnvVarName(p.env_key) && !String(p.api_key || "").trim()) waiting.push(String(p.env_key).trim());
    }
    if (waiting.length) log(`applyProviderKeys: 未配置密钥，沿用系统环境变量 ${waiting.join(", ")}`);
  }
  // 写入 spawn 用快照：app-server-host 每次启动 codex.exe 前会读取它并覆盖到子进程 env（见 patch-boot.js 的 env 合并注入）
  try {
    writeFileAtomic(PROVIDER_ENV_SIDECAR, JSON.stringify({ env: applied, managed: Array.from(managed) }, null, 2) + "\n");
  } catch (e) { log("applyProviderKeys: 写入 " + PROVIDER_ENV_SIDECAR + " 失败 " + e.message); }
}

/**
 * 修历史脏数据：早期版本会把官方那行（界面占位符 wire_api="—" / base_url="由应用内置"）
 * 写进 [model_providers.openai]，app-server 会拒绝启动或拒绝切模型。
 * 规则：块里出现占位符 → 整块删掉（官方本来就不需要块）；
 *       wire_api 不是 chat/responses → 改成 responses；合法的 chat 原样保留。
 */
function repairOpenaiBlock() {
  try {
    const text = fs.readFileSync(CONFIG, "utf8");
    // 连前面的 "# managed-by" 标记一起匹配，否则会留下孤立标记干扰下次重建
    const re = /(^|\n)(# managed-by: providers\.json\n)?\s*\[model_providers\.openai\][\s\S]*?(?=\n\[|$)/;
    const m = re.exec(text);
    if (!m) return;
    const block = m[0];
    let next = null;
    if (/由应用内置|"—"/.test(block)) {
      next = text.replace(block, m[1] === "\n" ? "" : "");
    } else {
      const wm = /wire_api\s*=\s*"([^"]*)"/.exec(block);
      const wire = wm ? String(wm[1]).trim().toLowerCase() : "";
      if (wire && wire !== "chat" && wire !== "responses") {
        const fixed = block.replace(/wire_api\s*=\s*"[^"]*"/, 'wire_api = "responses"');
        if (fixed !== block) next = text.replace(block, fixed);
      }
    }
    if (next == null) return;
    writeConfigAtomic(next.replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "\n"), "bak-boot");
    log("repair: 清掉非法的 [model_providers.openai] 块（wire_api/base_url 占位符）");
  } catch (e) {
    log(`repairOpenaiBlock failed: ${e.message}`);
  }
}

/** 启动时让 providers.json.enabled 跟随 config 的 provider（保证清单与运行态一致） */
/** 启动时让 providers.json.enabled 跟随 config 的 provider（保证清单与运行态一致） */
/**
 * 官方「模型提供商与网关」添加的外部 provider（config 有 [model_providers.<id>] 块，
 * 但不在 providers.json 里）→ 返回 id；否则空串。
 * 这类 provider 的配置/目录由官方页面管理，启动守卫不再改写 config 或 providers.json。
 */
function externalProviderId() {
  try {
    const text = fs.readFileSync(CONFIG, "utf8");
    const p = String(topLevelConfigString(text, "model_provider") || "openai");
    if (!p || p === "openai") return "";
    try {
      const pj = JSON.parse(fs.readFileSync(PROVIDERS, "utf8"));
      if ((pj.providers ?? []).some((x) => x && String(x.id) === p)) return "";
    } catch (e) { /* noop */ }
    const re = /^\[model_providers\.([A-Za-z0-9_-]+)\]\s*$/gm;
    let m;
    while ((m = re.exec(text)) !== null) if (m[1] === p) return p;
    return "";
  } catch (e) { return ""; }
}

function syncEnabledFromConfig() {
  try {
    const text = fs.readFileSync(CONFIG, "utf8");
    // 只认顶层 model_provider：[profiles.*] 里的不算全局设置
    const provider = String(topLevelConfigString(text, "model_provider") || "openai");
    const pj = JSON.parse(fs.readFileSync(PROVIDERS, "utf8"));
    const cur = pj.enabled || "openai";
    const target = provider && provider !== "openai" ? provider : "openai";
    if (cur === target) return;
    pj.enabled = target;
    writeFileAtomic(PROVIDERS, JSON.stringify(pj, null, 2) + "\n");
    log(`syncEnabled: providers.enabled ${cur} → ${target}（跟随 config.model_provider）`);
  } catch (e) { log("syncEnabled failed: " + e.message); }
}

/**
 * 把「全量 provider」和「模型 → provider」暴露到主进程 globalThis。
 *
 * 26.1120 起渲染层的 AppServerRequestClient 不再是本地 host 的通道，
 * config/batchWrite 与 thread/list 实际由主进程 early-bootstrap-916 的
 * sendRequest 发出，所以配对与归档补全必须在主进程也有一份。
 * 这里只放**取值函数**，每次调用重新读 providers.json，页面改完立即生效。
 */
function exposePairGlobals() {
  globalThis.__cxProviderFor = function (m) {
    const s = String(m == null ? "" : m);
    if (!s) return null;
    const at = s.lastIndexOf("@");
    if (at > 0 && at < s.length - 1) {
      const tail = s.slice(at + 1);
      if (/^[A-Za-z0-9_-]+$/.test(tail)) return tail;
    }
    try {
      const mm = providerModelMap();
      if (mm.has(s)) return mm.get(s);
    } catch (e) { /* noop */ }
    if (s.startsWith("gpt-") || s.startsWith("codex/")) return "openai";
    return null;
  };
}

/** 供应商声明的模型 → provider id（只认 providers.json 里声明过的） */
function providerModelMap() {
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(PROVIDERS, "utf8"));
    for (const p of raw.providers ?? []) {
      const id = String((p && p.id) || "");
      if (!id || id === "openai") continue;
      for (const m of p.models ?? []) {
        const mid = String(typeof m === "string" ? m : (m && m.id) || "");
        if (mid) map.set(mid, id);
      }
    }
  } catch (e) { /* noop */ }
  return map;
}

/**
 * 会话表里的 model 形如 "xxx@<供应商 id>"：去掉后缀并补上 model_provider。
 * 只迁移「后缀是已知供应商，且基础模型确实属于该供应商」的行，其他一律不动。
 */
function threadModelRowsToMigrate(rows, modelMap) {
  const out = [];
  for (const r of rows || []) {
    const m = /^(.+)@([A-Za-z0-9_-]+)$/.exec(String(r.model || ""));
    if (!m) continue;
    const base = m[1], provider = m[2];
    if (modelMap.get(base) !== provider) continue;      // 不属于这个供应商：不迁
    out.push({ id: r.id, model: base, provider });
  }
  return out;
}

/** 迁移前的一致性备份（VACUUM INTO）；备份失败就放弃迁移。 */
function backupStateDb(db, conn) {
  const file = backupPath(db, "bak-cx-migrate");
  conn.exec("VACUUM INTO '" + file.replace(/'/g, "''") + "'");
  return file;
}

function migrateThreadModels() {
  try {
    const db = path.join(HOME, "state_5.sqlite");
    if (!fs.existsSync(db)) return;
    let Database;
    try { Database = require("better-sqlite3"); }
    catch (e) {
      try { Database = require(path.join(process.resourcesPath, "app.asar.unpacked", "node_modules", "better-sqlite3")); }
      catch (e2) { log("migrate: better-sqlite3 不可用，跳过"); return; }
    }
    const modelMap = providerModelMap();
    if (!modelMap.size) { log("migrate: providers.json 里没有可用模型，跳过迁移"); return; }
    const conn = new Database(db, { timeout: 4000 });
    const rows = conn.prepare("select id, model from threads where model like '%@%'").all();
    if (!rows.length) { conn.close(); return; }
    const list = threadModelRowsToMigrate(rows, modelMap);
    if (!list.length) { conn.close(); log("migrate: 没有属于已知供应商的模型，保持原样"); return; }
    // 先做一致性备份；备份写不出来就不迁移
    let backup = null;
    try { backup = backupStateDb(db, conn); }
    catch (e) { conn.close(); log(`migrate: 备份失败，取消迁移（${e.message}）`); return; }
    const up = conn.prepare("update threads set model = ?, model_provider = ? where id = ?");
    const run = conn.transaction((items) => {
      let n = 0;
      for (const r of items) { up.run(r.model, r.provider, r.id); n++; }
      return n;
    });
    const n = run(list);
    conn.close();
    log(`migrate: ${n} 个会话的 model 去掉了 @provider 后缀（备份 ${backup}）`);
  } catch (e) { log(`migrate failed: ${e && e.message}`); }
}

/** 独立置顶的桌宠窗口（透明、无边框、置顶、不占任务栏） */
let petWin = null;
let petQuota = null;      // 主窗口上报的额度缓存（独立窗口读它）
let petQuotaHistory = []; // 额度历史样本（供浮窗涨跌徽章对比上一周期）
const QUOTA_HISTORY = path.join(HOME, "cx-quota-history.json");
try {
  const h = JSON.parse(fs.readFileSync(QUOTA_HISTORY, "utf8"));
  if (Array.isArray(h)) petQuotaHistory = h.slice(-1500);
} catch (e) { /* noop */ }
function __cxRecordQuotaSample(rl) {
  if (!rl || !rl.primary || !rl.primary.resetsAt) return;
  const now = Date.now();
  const last = petQuotaHistory[petQuotaHistory.length - 1];
  if (last && now - last.at < 45000) return;
  const sample = { at: now, planType: rl.planType || null, windows: (rl.windows || []).map(function (w) {
    return { name: w.name, remaining: w.remaining, resetsAt: w.resetsAt, windowDurationMins: w.windowDurationMins };
  }) };
  petQuotaHistory.push(sample);
  if (petQuotaHistory.length > 1500) petQuotaHistory = petQuotaHistory.slice(-1500);
  try { fs.writeFileSync(QUOTA_HISTORY, JSON.stringify(petQuotaHistory)); } catch (e) { /* noop */ }
}

/* 桌宠 Token 明细：扫描 ~/.codex/sessions 与 archived_sessions 的 token_usage_record。
 * turn_token_usage 是每回合增量（thread_token_usage 是会话累计，不能相加）；
 * 输入含缓存、输出含推理，因此 input + output = total，不重复相加。 */
let __cxTokenStats = null;
let __cxTokenStatsAt = 0;
let __cxTokenStatsBusy = false;
function __cxLocalDay(ts) {
  const d = new Date(ts || Date.now());
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function __cxCollectTokenStats(force) {
  if (!force && __cxTokenStats && Date.now() - __cxTokenStatsAt < 60000) return __cxTokenStats;
  if (__cxTokenStatsBusy) return __cxTokenStats;
  __cxTokenStatsBusy = true;
  const zlib = require("zlib");
  const out = { ok: false, unavailable: true, reason: "当前运行环境不支持 zstd 解压", updatedAt: Date.now() };
  try {
    if (typeof zlib.zstdDecompressSync === "function") {
      const files = [];
      for (const dir of ["sessions", "archived_sessions"]) {
        const base = path.join(HOME, dir);
        if (!fs.existsSync(base)) continue;
        (function walk(d, depth) {
          if (depth > 8 || files.length > 2000) return;
          let items; try { items = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
          for (const e of items) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p, depth + 1);
            else if (/\.jsonl(?:\.zst)?$/.test(e.name)) files.push(p);
          }
        })(base, 0);
      }
      let total = 0, input = 0, cached = 0, output = 0, reasoning = 0, recs = 0, partial = 0, decoded = 0;
      const seen = Object.create(null), models = Object.create(null), byModel = Object.create(null), days = Object.create(null);
      const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
      for (const f of files) {
        let txt;
        try {
          const st = fs.statSync(f);
          if (st.size > 32 * 1024 * 1024) { partial++; continue; }
          decoded += st.size;
          if (decoded > 256 * 1024 * 1024) { partial++; break; }
          txt = f.endsWith(".zst") ? zlib.zstdDecompressSync(fs.readFileSync(f)).toString("utf8") : fs.readFileSync(f, "utf8");
        } catch (e) { partial++; continue; }
        for (const l of txt.split("\n")) {
          if (!l || l.charCodeAt(0) !== 123) continue;
          let j; try { j = JSON.parse(l); } catch (e) { continue; }
          const p = j.payload;
          if (!p || typeof p !== "object") continue;
          if (j.type === "turn_context" && p.turn_id && p.model) models[p.turn_id] = p.model;
          if (j.type !== "token_usage_record") continue;
          const u = p.turn_token_usage || p.usage || {};
          const key = p.response_id || String(p.turn_id || "") + "|" + j.timestamp + "|" + num(u.total_tokens);
          if (seen[key]) continue;
          seen[key] = 1;
          const tt = num(u.total_tokens) || (num(u.input_tokens) + num(u.output_tokens));
          if (!tt) continue;
          recs++;
          total += tt; input += num(u.input_tokens); cached += num(u.cached_input_tokens);
          output += num(u.output_tokens); reasoning += num(u.reasoning_output_tokens);
          const m = models[p.turn_id] || "未识别模型";
          byModel[m] = (byModel[m] || 0) + tt;
          const day = __cxLocalDay(j.timestamp || Date.now());
          days[day] = (days[day] || 0) + tt;
        }
      }
      const modelList = Object.keys(byModel).map((m) => ({ model: m, total: byModel[m] }))
        .sort((a, b) => b.total - a.total).slice(0, 8);
      Object.assign(out, {
        ok: true, unavailable: false, reason: null, partial: partial > 0,
        total, input, cached, output, reasoning,
        today: days[__cxLocalDay(Date.now())] || 0,
        days, byModel: modelList, files: files.length, records: recs,
        updatedAt: Date.now()
      });
    }
  } catch (e) { log(`token stats failed: ${e.message}`); }
  __cxTokenStats = out;
  __cxTokenStatsAt = Date.now();
  __cxTokenStatsBusy = false;
  return out;
}

let petSaveTimer = null;   // 拖动结束后延迟保存窗口位置
let petMood = { state: "idle", at: 0, kind: "" };   // 主窗口上报的任务状态（含细分动作 kind），独立窗口读它
let petGlide = null;      // 独立窗口滑行（桌宠走动）：{ timer, ... }

/** 停止独立窗口滑行（拖动/关闭窗口/重新开始走动时调用） */
function stopPetGlide() {
  if (!petGlide) return;
  try { clearInterval(petGlide.timer); } catch (e) { /* noop */ }
  petGlide = null;
}

/* 宠物开关状态：跟安装目录走（不写 C 盘）。enabled=false 时页面/窗口都不显示 */
const PET_STATE = path.join(path.dirname(process.execPath), "pet-state.json");
let petState = null;
function readPetState() {
  if (petState) return petState;
  try { petState = JSON.parse(fs.readFileSync(PET_STATE, "utf8")); } catch (e) { petState = {}; }
  if (typeof petState.enabled !== "boolean") petState.enabled = true;
  if (typeof petState.minimized !== "boolean") petState.minimized = false;
  if (typeof petState.standalone !== "boolean") petState.standalone = false;
  return petState;
}
function writePetState(patch) {
  const next = Object.assign({}, readPetState(), patch);
  petState = next;
  try { fs.writeFileSync(PET_STATE, JSON.stringify(next, null, 2) + "\n", "utf8"); } catch (e) { log(`pet-state write failed: ${e.message}`); }
  log(`pet-state → enabled=${next.enabled} minimized=${next.minimized} standalone=${next.standalone}`);
  return next;
}
function togglePetWindow(on) {
  try {
    const { app, BrowserWindow, screen } = require("electron");
    if (!on) {
      stopPetGlide();
      if (petWin) { try { petWin.destroy(); } catch (e) { /* noop */ } petWin = null; }
      writePetState({ standalone: false });
      log("pet window: off");
      return false;
    }
    if (petWin) return true;
    const html = path.join(path.dirname(process.execPath), "pet-window.html");
    const create = () => {
      if (petWin) return;
      let work = { x: 0, y: 0, width: 1280, height: 800 };
      try { work = screen.getPrimaryDisplay().workArea; } catch (e) { /* noop */ }
      // 默认只占一小块（不遮桌面）；气泡出现时再由 /pet/window/size 临时加宽
      const W = 200, H = 240;
      const saved = readPetState().winBounds || null;
      let onScreen = false;
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
        try {
          const { screen } = require("electron");
          const pt = { x: saved.x + Math.round(W / 2), y: saved.y + Math.round(H / 2) };
          const wa = screen.getDisplayNearestPoint(pt).workArea;
          onScreen = pt.x >= wa.x && pt.x <= wa.x + wa.width && pt.y >= wa.y && pt.y <= wa.y + wa.height;
        } catch (e) { /* noop */ }
      }
      const px = onScreen ? saved.x : work.x + work.width - W - 24;
      const py = onScreen ? saved.y : work.y + work.height - H - 60;
      petWin = new BrowserWindow({
        width: W, height: H,
        x: px,
        y: py,
        frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false,
        alwaysOnTop: true, skipTaskbar: true, hasShadow: false, backgroundColor: "#00000000",
        webPreferences: { nodeIntegration: false, contextIsolation: true, backgroundThrottling: false },
      });
      petWin.setAlwaysOnTop(true, "screen-saver");
      // 基准尺寸：DPI 缩放下 getBounds 可能每次 +1px，滑行/拖动时始终用基准尺寸，避免窗口越走越大
      try { petWin.__cxSize = { w: W, h: H }; } catch (e) { /* noop */ }
      try { petWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) { /* noop */ }
      if (fs.existsSync(html)) petWin.loadFile(html);
      else log(`pet window: 缺少 ${html}`);
      petWin.on("closed", () => { petWin = null; log("pet window: closed"); });
      writePetState({ standalone: true, enabled: true });
      log("pet window: on（置顶）");
    };
    if (app.isReady()) create(); else app.whenReady().then(create);
    return true;
  } catch (e) {
    log(`pet window failed: ${e.message}`);
    return !!petWin;
  }
}

/** 上次退出时独立窗口开着 → 启动后自动恢复（用户选过就记住） */
function restorePetWindow() {
  try {
    const st = readPetState();
    if (st.enabled !== false && st.standalone) togglePetWindow(true);
  } catch (e) { /* noop */ }
}

function startProviderApi() {
  const http = require("http");
  const FILE = path.join(HOME, "providers.json");
  const PORT = 8791;
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,POST,OPTIONS" };
  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") { res.writeHead(204, cors); res.end(); return; }
    const jsonReply = (res, code, obj) => {
      res.writeHead(code, { ...cors, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(obj));
    };
    if (req.url.startsWith("/config/batch-write") && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const j = JSON.parse(body || "{}");
          const r = applyTopLevelConfigEdits(j.edits);
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(r));
        } catch (e) {
          res.writeHead(500, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
      return;
    }
    if (req.url.startsWith("/provider-check") && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const j = JSON.parse(body || "{}");
          const env = String(j.env || "").trim();
          const pid = resolveProviderId({ providerId: j.providerId, name: j.name, baseUrl: j.baseUrl, envKey: env });
          const err = providerConflict(env, pid);
          jsonReply(res, 200, { ok: !err, error: err, env: env, providerId: pid });
        } catch (e) {
          jsonReply(res, 500, { ok: false, error: e.message });
        }
      });
      return;
    }
    if (req.url.startsWith("/provider-models") && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "GET") {
        try {
          const q = new URL(req.url, "http://127.0.0.1").searchParams;
          const id = resolveProviderId({
            providerId: q.get("provider") || "", name: q.get("name") || "",
            baseUrl: q.get("baseUrl") || "", envKey: q.get("envKey") || q.get("env") || "",
          });
          const map = readProviderModelsMap();
          let models = id && Array.isArray(map[id]) ? map[id] : [];
          let source = models.length ? "saved" : "none";
          let cfg = "";
          try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { /* noop */ }
          const activeId = String(topLevelConfigString(cfg, "model_provider") || "openai").trim() || "openai";
          const active = !!id && id === activeId;
          const cur = String(topLevelConfigString(cfg, "model_catalog_json") || "");
          if (!models.length && active && cur) {
            const fromCur = parseModelList(catalogModels(cur).map((m) => m && m.slug).filter(Boolean));
            if (fromCur.length) { models = fromCur; source = "current"; }
          }
          jsonReply(res, 200, {
            ok: true, providerId: id || "", models: models, source: source, active: active,
            catalog: cur ? path.basename(cur) : "", managed: !!map[id],
          });
        } catch (e) {
          jsonReply(res, 500, { ok: false, error: e.message });
        }
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const j = JSON.parse(body || "{}");
          const id = resolveProviderId({ providerId: j.providerId, name: j.name, baseUrl: j.baseUrl, envKey: j.envKey });
          if (!id || !PROVIDER_ID_RE.test(id)) return jsonReply(res, 400, { ok: false, error: "无法确定是哪一个供应商（需要名称、基础 URL 或 env_key 之一）" });
          const rawModels = j.models;
          const models = parseModelList(rawModels);
          if (rawModels != null && !Array.isArray(rawModels) && String(rawModels).trim() && !models.length) {
            return jsonReply(res, 400, { ok: false, error: "模型名不合法（不能包含空白或控制字符）" });
          }
          const map = readProviderModelsMap();
          if (models.length) map[id] = models;
          else delete map[id];
          writeProviderModelsMap(map);
          let cfg = "";
          try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { /* noop */ }
          const activeId = String(topLevelConfigString(cfg, "model_provider") || "openai").trim() || "openai";
          const active = id === activeId;
          const payload = {
            ok: true, providerId: id, models: models, count: models.length, saved: true, active: active,
            catalog: "", pointed: false, catalogError: "", restarted: false, restartPending: false, restartError: "", restartScheduled: false,
          };
          if (active) {
            const r = syncCatalogForProvider(id);
            payload.pointed = !!r.changed;
            payload.catalog = r.catalog || "";
            payload.catalogError = r.error || "";
            log(`provider-models: ${id} 保存 ${models.length} 个模型${r.changed ? "，已更新 model_catalog_json → " + (r.catalog || "") : ""}${r.error ? "（" + r.error + "）" : ""}`);
          }
          // 清空列表后：指针已撤/已指向别处，残留的 catalog-<id>.json 没有引用了，顺手删掉
          if (!models.length) {
            try {
              const oldFile = providerCatalogPath(id);
              const ptr = String(topLevelConfigString(fs.readFileSync(CONFIG, "utf8"), "model_catalog_json") || "");
              if (fs.existsSync(oldFile) && (!ptr || path.resolve(ptr) !== path.resolve(oldFile))) fs.unlinkSync(oldFile);
            } catch (e) { /* noop */ }
          }
          if (active && payload.pointed && j.restart !== false) {
            // 延迟重启：先把响应返回，让官方「保存」把 config 写完，再热重启模型服务
            payload.restartScheduled = true;
            scheduleRestartAppServer("provider-models", 2500);
          }
          if (!active) log(`provider-models: ${id} 保存 ${models.length} 个模型（非当前供应商，切换时生效）`);
          jsonReply(res, 200, payload);
        } catch (e) {
          jsonReply(res, 500, { ok: false, error: e.message });
        }
      });
      return;
    }
    if (req.url.startsWith("/provider-key") && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "GET") {
        let env = "", name = "", baseUrl = "";
        try {
          const q = new URL(req.url, "http://127.0.0.1").searchParams;
          env = (q.get("env") || "").trim();
          name = (q.get("name") || "").trim();
          baseUrl = (q.get("baseUrl") || "").trim();
        } catch (e) { /* noop */ }
        const map = readProviderKeyMap();
        const valid = validEnvVarName(env);
        const ent = valid ? providerKeyEntry(map[env]) : { key: "", provider: "" };
        const pid = resolveProviderId({ name: name, baseUrl: baseUrl, envKey: env });
        const conflict = valid ? providerConflict(env, pid) : "";
        return jsonReply(res, 200, {
          ok: true, env: env, valid: valid, hasKey: !!(valid && ent.key),
          providerId: pid, ownedBy: ent.provider || "", ownedByOther: !!(ent.key && ent.provider && pid && ent.provider !== pid),
          conflict: conflict,
        });
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const j = JSON.parse(body || "{}");
          const env = String(j.env || "").trim();
          if (!validEnvVarName(env)) return jsonReply(res, 400, { ok: false, error: "环境变量名不合法（字母/下划线开头，只允许字母、数字、下划线）" });
          const pid = resolveProviderId({ providerId: j.providerId, name: j.name, baseUrl: j.baseUrl, envKey: env });
          const map = readProviderKeyMap();
          if (j.remove) {
            const ent = providerKeyEntry(map[env]);
            if (ent.key && ent.provider && pid && ent.provider !== pid) {
              return jsonReply(res, 403, { ok: false, error: "该环境变量名下的密钥属于供应商「" + ent.provider + "」，不能在这里清除" });
            }
            const had = Object.prototype.hasOwnProperty.call(map, env);
            const oldKey = had ? ent.key : "";
            if (had) {
              delete map[env];
              writeProviderKeyMap(map);
              applyProviderKeys();
              if (oldKey && process.env[env] === oldKey) { try { delete process.env[env]; } catch (e) { /* noop */ } }
              log(`provider-key: 已清除 ${env}`);
            }
            const active = activeProviderEnvKey() === env;
            const restartScheduled = !!(active && had && j.restart !== false);
            if (restartScheduled) scheduleRestartAppServer("provider-key:remove", 2500);
            return jsonReply(res, 200, { ok: true, env: env, hasKey: false, removed: had, active: active, restarted: false, restartScheduled: restartScheduled });
          }
          const key = String(j.apiKey || "").trim();
          if (!key) return jsonReply(res, 400, { ok: false, error: "API 密钥不能为空" });
          if (!pid) return jsonReply(res, 400, { ok: false, error: "无法确定供应商（请先在对话框里填好名称 / 环境变量名）" });
          const conflict = providerConflict(env, pid);
          if (conflict) return jsonReply(res, 409, { ok: false, error: conflict, env: env, providerId: pid });
          const entries = readProviderKeyMap();
          entries[env] = { key: key, provider: pid, updatedAt: new Date().toISOString() };
          writeProviderKeyMap(entries);
          applyProviderKeys();
          const injected = process.env[env] === key;
          log(`provider-key: 已保存 ${env}（${key.length} 字符，归属 ${pid}，${injected ? "已注入" : "尚未注入"}）`);
          const active = activeProviderEnvKey() === env;
          const restartScheduled = !!(active && j.restart !== false);
          if (restartScheduled) scheduleRestartAppServer("provider-key", 2500);
          jsonReply(res, 200, { ok: true, env: env, hasKey: true, providerId: pid, injected: injected, active: active, restarted: false, restartScheduled: restartScheduled });
        } catch (e) {
          jsonReply(res, 500, { ok: false, error: e.message });
        }
      });
      return;
    }
    if (req.url.startsWith("/prompt") && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "GET") {
        try {
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(promptStatus()));
        } catch (e) {
          res.writeHead(500, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const j = JSON.parse(body || "{}");
          const r = applyPrompt(j);
          if (r && r.ok && r.restartRequired) {
            // 提示词改动写进 config.toml 后，热重启模型服务（窗口/页面不重载）
            restartAppServer().then(function (rr) {
              try {
                res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
                res.end(JSON.stringify(Object.assign({}, r, {
                  restarted: !!(rr && rr.ok),
                  restartPending: !!(rr && rr.pending),
                  restartError: rr && rr.error ? String(rr.error) : "",
                })));
              } catch (e) { /* 客户端可能已断开 */ }
            });
            return;
          }
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(r));
        } catch (e) {
          res.writeHead(500, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
      return;
    }
    if (req.url.startsWith("/rebuild") && req.method === "POST") {
      try {
        const r = rebuildCatalog();
        res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(r));
      } catch (e) {
        res.writeHead(500, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }
    if (req.url.startsWith("/restart") && req.method === "POST") {
      try {
        rebuildCatalog();
        res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
        setTimeout(() => {
          try {
            const { app } = require("electron");
            // Electron 官方接口：当前实例退出后再拉起新实例（参数自动沿用）
            app.relaunch();
            app.exit(0);
          } catch (e) { log("restart failed: " + e.message); }
        }, 300);
      } catch (e) {
        res.writeHead(500, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }
    if (req.url.startsWith("/pet/mood")) {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          let j = {};
          try { j = JSON.parse(body || "{}"); } catch (e) { /* noop */ }
          const st = String(j.state || "idle");
          const allowed = ["idle", "work", "wait", "done", "error"];
          // 细分的在工作动作（work01~work05 对应素材 id），独立窗口据此挑动作
          const kind = String(j.kind || "").replace(/[^a-z0-9]/gi, "").slice(0, 12);
          petMood = { state: allowed.includes(st) ? st : "idle", at: Date.now(), kind };
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, mood: petMood }));
        });
        return;
      }
      res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, mood: petMood }));
      return;
    }
    if (req.url.startsWith("/pet/state")) {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          let j = {};
          try { j = JSON.parse(body || "{}"); } catch (e) { /* noop */ }
          const patch = {};
          if (typeof j.enabled === "boolean") patch.enabled = j.enabled;
          if (typeof j.minimized === "boolean") patch.minimized = j.minimized;
          if (typeof j.standalone === "boolean") patch.standalone = j.standalone;
          const st = writePetState(patch);
          // 关掉开关时，独立窗口也要一起收掉
          if (st.enabled === false && petWin) togglePetWindow(false);
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, state: st }));
        });
        return;
      }
      res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, state: readPetState() }));
      return;
    }
    if (req.url.startsWith("/pet/quota")) {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          try {
            petQuota = JSON.parse(body || "{}");
            petQuota.at = Date.now();
            __cxRecordQuotaSample(petQuota);
          } catch (e) { /* noop */ }
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      const force = /[?&]refresh=1\b/.test(req.url || "");
      res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, quota: petQuota, history: petQuotaHistory }));
      if ((force || !petQuota) && isLoggedIn()) __cxFetchOfficialQuota(force);
      return;
    }
    if (req.url.startsWith("/pet/tokens")) {
      const force = /[?&]refresh=1\b/.test(req.url || "");
      res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(__cxCollectTokenStats(force)));
      return;
    }
    if (req.url.startsWith("/pet/window/size")) {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          let w = 0, h = 0;
          try { const j = JSON.parse(body || "{}"); w = Math.round(j.w || 0); h = Math.round(j.h || 0); } catch (e) { /* noop */ }
          if (petWin && w > 0 && h > 0) {
            try {
              const b = petWin.getBounds();
              // 保持右下角不动：加宽/加高时往左、往上长
              const nx = b.x + (b.width - w);
              const ny = b.y + (b.height - h);
              petWin.setBounds({ x: nx, y: ny, width: w, height: h });
              try { petWin.__cxSize = { w, h }; } catch (e2) { /* noop */ }
            } catch (e) { /* noop */ }
          }
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
    }
    if (req.url.startsWith("/pet/screen") && req.method === "GET") {
      // 独立窗口走动用：所在屏幕的工作区 + 当前窗口位置/尺寸
      let out = { ok: false };
      try {
        const { screen } = require("electron");
        const b = petWin ? petWin.getBounds() : null;
        let wa = null;
        if (b) {
          const pt = { x: b.x + Math.round(b.width / 2), y: b.y + Math.round(b.height / 2) };
          wa = screen.getDisplayNearestPoint(pt).workArea;
        } else {
          wa = screen.getPrimaryDisplay().workArea;
        }
        out = { ok: true, workArea: wa, bounds: b, winSize: b ? { w: b.width, h: b.height } : { w: 200, h: 240 } };
      } catch (e) { out.error = e.message; }
      res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(out));
      return;
    }
    if (req.url.startsWith("/pet/window/glide") && req.method === "POST") {
      // 独立窗口滑行到绝对坐标（屏幕工作区坐标），带速度（px/s）；窗口整体留在工作区内
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let out = { ok: false };
        try {
          const j = JSON.parse(body || "{}");
          stopPetGlide();
          if (j.cancel) {
            out = { ok: true, cancelled: true };
          } else if (petWin) {
            const { screen } = require("electron");
            const b = petWin.getBounds();
            const sz = (petWin && petWin.__cxSize) || { w: b.width, h: b.height };
            const wa = screen.getDisplayNearestPoint({ x: b.x + Math.round(sz.w / 2), y: b.y + Math.round(sz.h / 2) }).workArea;
            const speed = Math.max(20, Math.min(600, Number(j.speed) || 96));
            const tx = Math.round(Math.max(wa.x, Math.min(wa.x + Math.max(0, wa.width - sz.w), Number(j.x))));
            const ty = Math.round(Math.max(wa.y, Math.min(wa.y + Math.max(0, wa.height - sz.h), Number(j.y))));
            const dist = Math.hypot(tx - b.x, ty - b.y);
            if (!Number.isFinite(dist) || dist < 2) {
              out = { ok: true, duration: 0, x: b.x, y: b.y };
            } else {
              const dur = Math.round((dist / speed) * 1000);
              const start = Date.now();
              const g = { timer: null, tx, ty, dur, w: sz.w, h: sz.h };
              g.timer = setInterval(() => {
                if (!petWin || petGlide !== g) { stopPetGlide(); return; }
                const t = Math.min(1, (Date.now() - start) / dur);
                try {
                  petWin.setBounds({
                    x: Math.round(b.x + (tx - b.x) * t),
                    y: Math.round(b.y + (ty - b.y) * t),
                    width: g.w, height: g.h,
                  });
                } catch (e) { stopPetGlide(); return; }
                if (t >= 1) {
                  stopPetGlide();
                  try {
                    const nb = petWin && petWin.getBounds();
                    if (nb) writePetState({ winBounds: { x: nb.x, y: nb.y } });
                  } catch (e) { /* noop */ }
                }
              }, 16);
              petGlide = g;
              out = { ok: true, duration: dur, x: b.x, y: b.y, toX: tx, toY: ty };
            }
          } else {
            out = { ok: false, error: "no-window" };
          }
        } catch (e) { out = { ok: false, error: e.message }; }
        res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(out));
      });
      return;
    }
    if (req.url.startsWith("/pet/window/move")) {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          let dx = 0, dy = 0;
          try { const j = JSON.parse(body || "{}"); dx = Math.round(j.dx || 0); dy = Math.round(j.dy || 0); } catch (e) { /* noop */ }
          if (dx || dy) stopPetGlide();
          if (petWin && (dx || dy)) {
            try {
              const { screen } = require("electron");
              const b = petWin.getBounds();
              const sz = (petWin && petWin.__cxSize) || { w: b.width, h: b.height };
              const wa = screen.getDisplayNearestPoint({ x: b.x + Math.round(sz.w / 2), y: b.y + Math.round(sz.h / 2) }).workArea;
              // 至少留 48px 在屏幕里，避免拖出可视区后找不回来
              const KEEP = 48;
              const nx = Math.min(wa.x + wa.width - KEEP, Math.max(wa.x - sz.w + KEEP, b.x + dx));
              const ny = Math.min(wa.y + wa.height - KEEP, Math.max(wa.y - sz.h + KEEP, b.y + dy));
              // 同上：显式宽高（基准尺寸），避免 setPosition 在 DPI 缩放下累积放大窗口
              petWin.setBounds({ x: Math.round(nx), y: Math.round(ny), width: sz.w, height: sz.h });
              // 停手 600ms 后再记位置，避免拖动过程中反复写文件
              if (petSaveTimer) clearTimeout(petSaveTimer);
              petSaveTimer = setTimeout(() => {
                petSaveTimer = null;
                try { const nb = petWin && petWin.getBounds(); if (nb) writePetState({ winBounds: { x: nb.x, y: nb.y } }); } catch (e) { /* noop */ }
              }, 600);
            } catch (e) { /* noop */ }
          }
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
    }
    if (req.url.startsWith("/pet/window")) {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          let on = false;
          try { on = !!(JSON.parse(body || "{}").on); } catch (e) { /* noop */ }
          const r = togglePetWindow(on);
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, on: r }));
        });
        return;
      }
      res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, on: !!petWin }));
      return;
    }
    if (req.url.startsWith("/pet/manifest")) {
      try {
        const mf = JSON.parse(fs.readFileSync(path.join(PET_DIR, "manifest.json"), "utf8"));
        const files = fs.existsSync(PET_DIR) ? fs.readdirSync(PET_DIR) : [];
        res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, dir: PET_DIR, files, ...mf }));
      } catch (e) {
        res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, dir: PET_DIR, error: e.message }));
      }
      return;
    }
    if (req.url.startsWith("/pet/asset")) {
      try {
        const q = new URL(req.url, "http://127.0.0.1").searchParams.get("f") || "";
        const safe = path.basename(q);                       // 只允许目录内的文件名
        const file = path.join(PET_DIR, safe);
        if (!safe || !fs.existsSync(file)) { res.writeHead(404, cors); res.end("no such asset"); return; }
        const ext = path.extname(safe).toLowerCase();
        const type = ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : ext === ".png" ? "image/png" : "application/octet-stream";
        res.writeHead(200, { ...cors, "content-type": type, "cache-control": "no-store" });
        res.end(fs.readFileSync(file));
      } catch (e) {
        res.writeHead(500, cors); res.end("asset error");
      }
      return;
    }
    if (!req.url.startsWith("/providers")) { res.writeHead(404, cors); res.end("{}"); return; }
    if (req.method === "GET") {
      const data = JSON.stringify(currentProvidersPayload());
      res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
      res.end(data);
      return;
    }
    if (req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const next = JSON.parse(body || "{}");
          if (!next || !Array.isArray(next.providers)) throw new Error("providers 必须是数组");
          validateProviderIds(next.providers);
          // 判断密钥/环境变量有没有变（变了就得重启，app-server 只在 spawn 时继承 env）
          const keyOf = (p) => String(p.env_key || "") + "\u0000" + String(p.api_key || "");
          let prev = {};
          const oldIds = new Set();
          try {
            const old = JSON.parse(fs.readFileSync(FILE, "utf8"));
            for (const p of old.providers ?? []) { prev[p.id] = keyOf(p); oldIds.add(String(p.id)); }
          } catch (e) { /* 首次写入 */ }
          // 归一化：wire_api 只能是 responses / chat；官方那行不应出现在 providers.json
          next.providers = (next.providers || []).filter((p) => p && p.id && String(p.id) !== "openai");
          for (const p of next.providers) p.wire_api = normWireApi(p.wire_api);
          if (!next.enabled) next.enabled = "openai";

          let keysChanged = false;
          for (const p of next.providers) {
            if (prev[p.id] !== keyOf(p)) { keysChanged = true; break; }
          }

          // 运行态的真相是 config 顶层 model_provider：它指向的供应商被删了 → 回落官方
          let cfgText = "";
          try { cfgText = fs.readFileSync(CONFIG, "utf8"); } catch (e) { /* noop */ }
          const currentProvider = String(topLevelConfigString(cfgText, "model_provider") || "");
          const keepIds = new Set((next.providers || []).map((p) => String(p.id)));
          const goneIds = [];
          for (const id of oldIds) if (!keepIds.has(id)) goneIds.push(id);
          const activeRemoved = Boolean(currentProvider && currentProvider !== "openai" && goneIds.includes(currentProvider));
          if (activeRemoved) next.enabled = "openai";

          writeFileAtomic(FILE, JSON.stringify(next, null, 2) + "\n");
          // 供应商被删除或改名 → 它那份 catalog-<id>.json 一并清掉，不留孤儿文件
          pruneProviderCatalogs(goneIds);
          applyProviderKeys();   // 先更新本进程 env，后续 spawn 的子进程能拿到

          let fallback = null;
          if (activeRemoved) fallback = fallbackToOfficial(goneIds);
          const needsRestart = keysChanged || activeRemoved;
          log(`providers.json 已更新（${next.providers.length} 个供应商）${keysChanged ? " · 密钥有变化" : ""}${activeRemoved ? " · 当前供应商已删除，已回落官方" : ""}`);
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({
            ok: true, count: next.providers.length, keysChanged, activeRemoved, needsRestart,
            fallbackModel: fallback ? fallback.model : "",
          }));
        } catch (e) {
          res.writeHead(400, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
      return;
    }
    res.writeHead(405, cors); res.end("{}");
  });
  server.on("error", (e) => {
    if (e && e.code === "EADDRINUSE") log("providers api port busy (ok)");
    else log(`providers api error: ${e.message}`);
  });
  server.listen(PORT, "127.0.0.1", () => log(`providers api on ${PORT}`));
}

/**
 * 单步容错：任何一步抛错只记日志，不能连累后面的步骤。
 * 之前整段套在一个 try 里 —— migrateThreadModels 之类的 I/O 一旦抛错，
 * exposePairGlobals / startProviderApi / 桌宠窗口恢复就全都不会执行，
 * 表现为「应用能开，但侧栏按钮没了、本地接口不通、桌宠不出来」。
 */
function step(name, fn) {
  try {
    return fn();
  } catch (e) {
    log(`boot step failed: ${name}: ${e.message}`);
    return undefined;
  }
}

/* 桌宠额度：主进程直接读官方 /wham/usage（与设置页「使用情况和计费」同源），
 * 转为 pet-client.js summarizeQuota 的结构后 POST /pet/quota。
 * 26.1218 渲染层无 __cxRpc，account/rateLimits/read 也不再被主动调用，故不能只靠 RPC 截获。 */
let __cxQuotaAt = 0;
let __cxQuotaBusy = false;
function __cxAppVersion() {
  try {
    const v = require("electron").app.getVersion();
    return v ? String(v) : "";
  } catch (e) { return ""; }
}
function __cxProxyTunnel(host, port, target) {
  return new Promise((resolve, reject) => {
    const http = require("http"), tls = require("tls");
    const req = http.request({ host, port, method: "CONNECT", path: target + ":443", timeout: 8000 });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); reject(new Error("proxy CONNECT " + res.statusCode)); return; }
      const tlsSock = tls.connect({ socket, servername: target });
      tlsSock.on("secureConnect", () => resolve(tlsSock));
      tlsSock.on("error", reject);
    });
    req.on("timeout", () => { req.destroy(new Error("proxy timeout")); });
    req.on("error", reject);
    req.end();
  });
}
function __cxNetworkProxy() {
  try {
    const cfg = fs.readFileSync(CONFIG, "utf8");
    const m = /^\[network\]\s*$/m.exec(cfg);
    if (!m) return null;
    const tail = cfg.slice(m.index + m[0].length).split(/^\[/m)[0];
    const enabled = /(?:^|\r?\n)\s*proxy_enabled\s*=\s*true\b/.test(tail);
    const srv = /(?:^|\r?\n)\s*proxy_server\s*=\s*"([^"]+)"/.exec(tail);
    const proto = /(?:^|\r?\n)\s*proxy_protocol\s*=\s*"([^"]+)"/.exec(tail);
    if (!enabled || !srv || (proto && /^socks/i.test(proto[1]))) return null;
    const u = new URL(srv[1].includes("://") ? srv[1] : "http://" + srv[1]);
    return { host: u.hostname, port: Number(u.port) || 80 };
  } catch (e) { return null; }
}
function __cxFetchOfficialQuota(force) {
  if (__cxQuotaBusy) return;
  if (!force && Date.now() - __cxQuotaAt < 20000) return;
  __cxQuotaBusy = true;
  __cxQuotaAt = Date.now();
  let token = "", accountId = "";
  try {
    const a = JSON.parse(fs.readFileSync(AUTH, "utf8"));
    token = String((a.tokens && a.tokens.access_token) || a.access_token || "");
    accountId = String((a.tokens && a.tokens.account_id) || "");
  } catch (e) { /* noop */ }
  const finish = () => { __cxQuotaBusy = false; };
  if (!token) return finish();
  const handle = (body, status) => {
    try {
      if (status !== 200) { log(`quota api: HTTP ${status}`); return finish(); }
      const j = JSON.parse(body);
      const rate = (j && j.rate_limit) || {};
      const pw = rate.primary_window;
      if (!pw) { log("quota api: no primary_window"); return finish(); }
      const labelFor = function (mins) {
        if (mins >= 43200) return "30天";
        if (mins >= 10080) return "一周";
        if (mins >= 240) return "5小时";
        return Math.max(1, Math.round(mins / 60)) + "小时";
      };
      const makeWin = function (w) {
        if (!w) return null;
        const mins = Math.round((w.limit_window_seconds || 0) / 60);
        const used = Math.max(0, Math.min(100, Number(w.used_percent) || 0));
        return {
          name: labelFor(mins),
          remaining: Math.round(100 - used),
          usedPercent: used,
          windowDurationMins: mins,
          resetsAt: w.reset_at || null
        };
      };
      const pWin = makeWin(pw), sWin = makeWin(rate.secondary_window);
      const rl = {
        planType: j.plan_type || null,
        primary: {
          usedPercent: pWin.usedPercent,
          windowDurationMins: pWin.windowDurationMins,
          resetsAt: pWin.resetsAt
        },
        windows: [pWin, sWin].filter(Boolean)
      };
      __cxRecordQuotaSample(rl);
      const payload = JSON.stringify(rl);
      const req = require("http").request(
        { host: "127.0.0.1", port: 8791, path: "/pet/quota", method: "POST",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
        () => {}
      );
      req.on("error", () => {});
      req.end(payload);
      log(`quota api: ${rl.primary.usedPercent}% used / ${rl.primary.windowDurationMins}m / ${rl.planType}`);
    } catch (e) { log(`quota api parse failed: ${e.message}`); }
    finish();
  };
  const proxy = __cxNetworkProxy();
  const go = (socket) => {
    const https = require("https");
    const opts = {
      host: "chatgpt.com", path: "/backend-api/wham/usage", method: "GET", timeout: 12000,
      headers: {
        "Authorization": "Bearer " + token,
        "OAI-App-Brand": "codex",
        "x-openai-codex-pricing-chooser": "1",
        "User-Agent": "Codex Desktop" + (__cxAppVersion() ? "/" + __cxAppVersion() : "")
      }
    };
    if (accountId) opts.headers["ChatGPT-Account-Id"] = accountId;
    if (socket) opts.createConnection = () => socket;
    const req = https.request(opts, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; if (body.length > 200000) req.destroy(); });
      res.on("end", () => handle(body, res.statusCode));
    });
    req.on("timeout", () => { req.destroy(new Error("usage timeout")); });
    req.on("error", (e) => { log(`quota api failed: ${e.message}`); finish(); });
    req.end();
  };
  if (proxy) __cxProxyTunnel(proxy.host, proxy.port, "chatgpt.com").then(go).catch((e) => { log(`quota proxy failed: ${e.message}`); finish(); });
  else go(null);
}

function run() {
  if (globalThis.__cxBootRan) {
    log("boot already ran in this process, skip");
    return;
  }
  globalThis.__cxBootRan = 1;

  const external = externalProviderId();
  if (external) {
    log(`external provider active: ${external}（官方模型提供商/网关模式，跳过自建 provider 守卫与目录重建）`);
  } else {
    step("migrateThreadModels", () => migrateThreadModels());
    step("restore", () => {
      if (!isLoggedIn()) log("无登录态：保持当前配置（第三方/API 模式）");
      else restore("boot");
    });
    step("syncEnabledFromConfig", () => syncEnabledFromConfig());
    step("autoRebuildIfNeeded", () => autoRebuildIfNeeded());
  }
  step("repairOpenaiBlock", () => repairOpenaiBlock());
  // 随包模型目录模板迁到当前 CODEX_HOME
  step("copyCatalogTemplateToHome", () => copyCatalogTemplateToHome());
  step("applyProviderKeys", () => applyProviderKeys());
  // 首次启用：把现有 model_catalog_json 的模型归到当前供应商；再按当前供应商对齐目录指针
  step("seedProviderModelsFromConfig", () => seedProviderModelsFromConfig());
  step("syncActiveProviderCatalog", () => syncActiveProviderCatalog());
  step("startProviderWatcher", () => startProviderWatcher());
  step("exposePairGlobals", () => exposePairGlobals());
  step("startProviderApi", () => startProviderApi());
  step("restorePetWindow", () => setTimeout(restorePetWindow, 2500));
  if (isLoggedIn()) {
    setTimeout(() => __cxFetchOfficialQuota(true), 3000);
    const qt = setInterval(() => __cxFetchOfficialQuota(true), 60000);
    try { qt.unref(); } catch (e) { /* noop */ }
  }

  log("boot done");
}

module.exports = {
  run, restore, isLoggedIn, rebuildCatalog, autoRebuildIfNeeded, officialCatalog, activeProviderId,
  promptStatus, applyPrompt, restartAppServer, scheduleRestartAppServer, listPromptPresets, promptPresetsDir,
  validEnvVarName, readProviderKeyMap, writeProviderKeyMap, providerEnvKeyFor, activeProviderEnvKey, applyProviderKeys,
  PROVIDER_MODELS, readConfigProviders, providerSlug, resolveProviderId, readProviderModelsMap, writeProviderModelsMap,
  parseModelList, buildProviderCatalogEntries, writeProviderCatalog, syncCatalogForProvider, syncActiveProviderCatalog,
  seedProviderModelsFromConfig, providerKeyEntry, providerConflict,
  currentModelProvider, startProviderWatcher,
  providerCatalogPath, pruneProviderCatalogs, currentProvidersPayload,
  catalogTemplate, catalogTemplateSourcePath, copyCatalogTemplateToHome, isValidCatalogEntry,
  catalogTemplateMissingFields,
  removeProviderTables, dedupeProviderTables, duplicateProviderTables, validateProviderIds, PROVIDER_ID_RE,
  writeFileAtomic, backupConfig, writeConfigAtomic, backupPath,
  knownOfficialModels, pickOfficialModel, fallbackToOfficial,
  topLevelConfigString, setTopLevelConfigString, removeTopLevelConfigKey,
  syncEnabledFromConfig, externalProviderId, repairOpenaiBlock, migrateThreadModels, providerModelMap, exposePairGlobals, threadModelRowsToMigrate,
  startProviderApi,
};
