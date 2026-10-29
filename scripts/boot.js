/**
 * boot.js — 启动守卫（源码就在 scripts/，构建时被 patch-model-provider-pair.js 内联进主进程首行）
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
const INSTRUCTIONS_FILE = "system-patch-prompt.md";
const USER_INSTRUCTIONS_FILE = path.join(HOME, INSTRUCTIONS_FILE);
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
const CATALOG = path.join(HOME, "merged-catalog.json");   // 旧版官方 catalog 快照（可选）
const MODEL_CATALOG = path.join(HOME, "model-catalog.json"); // 通用模型目录（可选模板来源）
const CATALOG_TEMPLATE_FILE = "model-catalog-template.json";   // 随包发布的第三方模型条目模板
const USER_CATALOG_TEMPLATE = path.join(HOME, CATALOG_TEMPLATE_FILE);
const LOG = path.join(os.tmpdir(), "cx-boot.log");

const OFFICIAL_FALLBACK = "gpt-6-luna";
/** 供应商 id 只允许字母、数字、下划线、短横线：既是 TOML 键名要求，也防止路径穿越。 */
const PROVIDER_ID_RE = /^[A-Za-z0-9_-]+$/;

/** 应用安装目录里的提示词发布副本；开发模式回退到仓库根目录。 */
function modelInstructionsSourcePath() {
  const candidates = [];
  try { if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, INSTRUCTIONS_FILE)); } catch (e) { /* noop */ }
  try { if (process.execPath) candidates.push(path.join(path.dirname(process.execPath), INSTRUCTIONS_FILE)); } catch (e) { /* noop */ }
  const devResources = process.env.CODEX_ELECTRON_RESOURCES_PATH;
  if (devResources && devResources.trim()) {
    const base = path.resolve(devResources.trim());
    candidates.push(path.join(base, INSTRUCTIONS_FILE));
    candidates.push(path.resolve(base, "..", "..", INSTRUCTIONS_FILE));
  }
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) { /* noop */ }
  }
  return candidates[0] || path.join(HOME, INSTRUCTIONS_FILE);
}

/** 读取用户 config.toml 中顶层 model_instructions_file 的值。 */
function modelInstructionsConfiguredPath() {
  try {
    return topLevelConfigString(fs.readFileSync(CONFIG, "utf8"), "model_instructions_file");
  } catch (e) { return null; }
}

function modelInstructionsConfigured() {
  return modelInstructionsConfiguredPath() !== null;
}

function modelInstructionsStatus() {
  const sourcePath = modelInstructionsSourcePath();
  const configuredPath = modelInstructionsConfiguredPath();
  return {
    enabled: configuredPath !== null,
    configuredPath: configuredPath || "",
    targetPath: USER_INSTRUCTIONS_FILE,
    targetExists: fs.existsSync(USER_INSTRUCTIONS_FILE),
    sourcePath,
    sourceExists: fs.existsSync(sourcePath),
  };
}

/** 开启时把安装目录中的发布副本复制到用户目录，配置路径因此不依赖应用安装位置。 */
function copyModelInstructionsToHome() {
  const sourcePath = modelInstructionsSourcePath();
  if (!fs.existsSync(sourcePath)) throw new Error("应用安装目录中缺少 system-patch-prompt.md");
  fs.mkdirSync(HOME, { recursive: true });
  const tmp = USER_INSTRUCTIONS_FILE + ".tmp";
  try {
    fs.copyFileSync(sourcePath, tmp);
    try { fs.unlinkSync(USER_INSTRUCTIONS_FILE); } catch (e) {
      if (!e || e.code !== "ENOENT") throw e;
    }
    fs.renameSync(tmp, USER_INSTRUCTIONS_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* noop */ }
    throw e;
  }
  return modelInstructionsStatus();
}
/**
 * 启动前修复失效的 model_instructions_file：
 *   - 发布副本存在：重新复制到当前 CODEX_HOME，并改写为固定目标路径
 *   - 发布副本也不存在：移除该键，避免 app-server 因 ENOENT 无法启动
 */
function isManagedModelInstructionsPath(file) {
  return /[/\\]system-patch-prompt\.md$/i.test(String(file || ""));
}

function repairModelInstructionsFile() {
  const configuredPath = modelInstructionsConfiguredPath();
  if (!configuredPath || !isManagedModelInstructionsPath(configuredPath) || fs.existsSync(configuredPath)) return false;
  let cfg = "";
  try { cfg = fs.readFileSync(CONFIG, "utf8"); } catch (e) { return false; }
  try {
    if (fs.existsSync(modelInstructionsSourcePath())) {
      copyModelInstructionsToHome();
      const next = setTopLevelConfigString(cfg, "model_instructions_file", USER_INSTRUCTIONS_FILE);
      writeConfigAtomic(next, "bak-boot");
      log(`model instructions: 修复失效路径 ${configuredPath} -> ${USER_INSTRUCTIONS_FILE}`);
    } else {
      const next = removeTopLevelConfigKey(cfg, "model_instructions_file");
      writeConfigAtomic(next, "bak-boot");
      log(`model instructions: 发布副本缺失，已移除失效路径 ${configuredPath}`);
    }
    return true;
  } catch (e) {
    log(`repairModelInstructionsFile failed: ${e.message}`);
    return false;
  }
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

/**
 * 把供应商的密钥写进环境变量：页面保存的 api_key → process.env[env_key]
 * 必须在 spawn app-server 之前执行（run() 里排在 startProviderApi 之前）
 */
function applyProviderKeys() {
  try {
    const pj = JSON.parse(fs.readFileSync(PROVIDERS, "utf8"));
    let n = 0;
    for (const p of pj.providers ?? []) {
      const name = String(p.env_key || "").trim();
      const key = String(p.api_key || "").trim();
      if (!name || !key) continue;
      if (process.env[name] !== key) {
        process.env[name] = key;
        n++;
      }
    }
    if (n) log(`applyProviderKeys: 写入 ${n} 个环境变量`);
    else {
      const waiting = (pj.providers ?? []).filter((p) => p.env_key && !p.api_key).map((p) => p.env_key);
      if (waiting.length) log(`applyProviderKeys: 未配置密钥，沿用系统环境变量 ${waiting.join(", ")}`);
    }
  } catch (e) {
    log(`applyProviderKeys failed: ${e.message}`);
  }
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
let petSaveTimer = null;  // 拖动结束后延迟保存窗口位置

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
    if (req.url.startsWith("/model-instructions/copy") && req.method === "POST") {
      try {
        const status = copyModelInstructionsToHome();
        log(`model instructions: copied ${status.sourcePath} -> ${status.targetPath}`);
        res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, ...status }));
      } catch (e) {
        res.writeHead(500, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }
    if (req.url.startsWith("/model-instructions") && req.method === "GET") {
      try {
        res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, ...modelInstructionsStatus() }));
      } catch (e) {
        res.writeHead(500, { ...cors, "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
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
          try { petQuota = JSON.parse(body || "{}"); petQuota.at = Date.now(); } catch (e) { /* noop */ }
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, quota: petQuota }));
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
            } catch (e) { /* noop */ }
          }
          res.writeHead(200, { ...cors, "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
    }
    if (req.url.startsWith("/pet/window/move")) {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          let dx = 0, dy = 0;
          try { const j = JSON.parse(body || "{}"); dx = Math.round(j.dx || 0); dy = Math.round(j.dy || 0); } catch (e) { /* noop */ }
          if (petWin && (dx || dy)) {
            try {
              const { screen } = require("electron");
              const b = petWin.getBounds();
              const wa = screen.getDisplayNearestPoint({ x: b.x + Math.round(b.width / 2), y: b.y + Math.round(b.height / 2) }).workArea;
              // 至少留 48px 在屏幕里，避免拖出可视区后找不回来
              const KEEP = 48;
              const nx = Math.min(wa.x + wa.width - KEEP, Math.max(wa.x - b.width + KEEP, b.x + dx));
              const ny = Math.min(wa.y + wa.height - KEEP, Math.max(wa.y - b.height + KEEP, b.y + dy));
              petWin.setPosition(Math.round(nx), Math.round(ny));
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

function run() {
  try {
    if (globalThis.__cxBootRan) { log("boot already ran in this process, skip"); return; }
    globalThis.__cxBootRan = 1;
    migrateThreadModels();
    repairOpenaiBlock();
    repairModelInstructionsFile();
    copyCatalogTemplateToHome();     // 随包模型目录模板迁到当前 CODEX_HOME
    if (!isLoggedIn()) log("无登录态：保持当前配置（第三方/API 模式）");
    else restore("boot");
    syncEnabledFromConfig();
    applyProviderKeys();
    autoRebuildIfNeeded();
    startProviderApi();
    setTimeout(restorePetWindow, 2500);
  } catch (e) {
    log(`boot failed: ${e.message}`);
  }
}

module.exports = {
  run, restore, isLoggedIn, rebuildCatalog, autoRebuildIfNeeded, officialCatalog, activeProviderId,
  modelInstructionsSourcePath, modelInstructionsConfigured, modelInstructionsStatus,
  copyModelInstructionsToHome, repairModelInstructionsFile,
  providerCatalogPath, pruneProviderCatalogs, currentProvidersPayload,
  catalogTemplate, catalogTemplateSourcePath, copyCatalogTemplateToHome, isValidCatalogEntry,
  catalogTemplateMissingFields,
  removeProviderTables, dedupeProviderTables, duplicateProviderTables, validateProviderIds, PROVIDER_ID_RE,
  writeFileAtomic, backupConfig, writeConfigAtomic, backupPath,
  knownOfficialModels, pickOfficialModel, fallbackToOfficial,
  topLevelConfigString, setTopLevelConfigString, removeTopLevelConfigKey,
  syncEnabledFromConfig, repairOpenaiBlock, migrateThreadModels, providerModelMap, threadModelRowsToMigrate,
};
