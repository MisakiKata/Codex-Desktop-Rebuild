/**
 * patch-rail-button.js — 左侧导航栏新增「多供应商」按钮 + 页面（可增删改）
 *
 *   node scripts/patch-rail-button.js [--check]     # 注入
 *   node scripts/patch-rail-button.js --revert      # 移除
 *
 * 设计
 *   - 纯 DOM 注入，不改 React 树。按钮**插进侧栏容器**（不是 body），
 *     侧栏没渲染好时先不显示，渲染好后自动就位（不会压在别的图标上）
 *   - 页面不是弹层：无关闭按钮；页面内左上角 `‹`、点页面外任意处、再点自己都能离开
 *   - 页面从顶部条下方开始，保留应用的返回/前进/侧边栏开关
 *   - 增删改：读写 `<CODEX_HOME>/providers.json`（主进程极简接口 GET/POST /providers）
 *     新增且未启用的供应商保存后无需重启；启用或修改当前运行中的供应商时按需提示
 *   - 安装包不携带任何用户供应商/模型/配置快照；页面数据全部在运行时读取
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const MARK = "/* [CxRail] v1 */";

const CHECK = process.argv.includes("--check");
const REVERT = process.argv.includes("--revert");

/** 上游升级会改 bundle 的哈希后缀，这里按模式找，而不是写死文件名 */
const { locateBundles } = require("./patch-util");
const PLATFORM = process.argv.slice(2).find((a) => ["mac-arm64", "mac-x64", "win"].includes(a));
const rendererHit = locateBundles({ dir: "assets", pattern: /^app-initial-.*\.js$/, platform: PLATFORM })[0];
if (!rendererHit) {
  console.error("[x] 找不到 renderer bundle（webview/assets/app-initial-*.js），请先 npm run sync");
  process.exit(1);
}
const RENDERER = rendererHit.path;

// 安装包只能包含与用户无关的默认结构；真实数据由页面运行时请求 /providers、config/read。
const DATA = JSON.stringify({
  now: { model: "", provider: "openai" },
  display: {},
  enabled: "openai",
  officialModels: [],
  officialFallbackModel: "gpt-6-luna",
  providers: [],
});

const RAIL_JS = MARK + `(function(){try{
if(window.__cxRailUI)return; window.__cxRailUI=1;
var DATA = ${DATA};
var TITLE = "多供应商";
var API = "http://127.0.0.1:8791";
var viewEl = null, apiOk = null, rerenderRef = null, navPending = false;
var state = {
  enabled: DATA.enabled || "openai",
  lastOfficial: DATA.lastOfficial || "",
  officialFallbackModel: DATA.officialFallbackModel || "gpt-6-luna",
  providers: JSON.parse(JSON.stringify(DATA.providers)),
  officialModels: DATA.officialModels,
  display: Object.assign({}, DATA.display || {}),
  currentId: null,
  now: { model: DATA.now.model, provider: DATA.now.provider },
  mode: "view",          // view | edit | add
  editTarget: null,      // 编辑中的原始 id
  notice: "",
  modelInstructions: { ready: false, enabled: false, busy: false, targetPath: "", sourceExists: false }
};

/* ── 侧栏按钮：插进侧栏容器，渲染好才算 ──────────────── */
/** 先在已知导航容器里按结构找，找不到再退回「全局按钮 + 尺寸」的老启发式 */
function railItems(force){
  var now = Date.now();
  if (!force && now - railCacheAt < 250) return railCache;   // 一轮里多处调用只量一次尺寸
  var roots = [];
  ['[data-testid="sidebar"]', '[data-testid="navigation"]', '[data-testid="sidebar-nav"]', "nav", "aside"].forEach(function(s){
    try { [].slice.call(document.querySelectorAll(s)).forEach(function(n){ if (roots.indexOf(n) < 0) roots.push(n); }); } catch(e){}
  });
  var list = [];
  roots.forEach(function(root){
    [].slice.call(root.querySelectorAll('button, a[role="button"]')).forEach(function(b){
      if (b.id !== "cx-rail-btn" && list.indexOf(b) < 0 && isRailSized(b)) list.push(b);
    });
  });
  if (list.length < 2) {
    list = [].slice.call(document.querySelectorAll("button")).filter(function(b){ return b.id !== "cx-rail-btn" && isRailSized(b); });
  }
  railCache = list;
  railCacheAt = now;
  return list;
}
var railCache = [], railCacheAt = 0;

/** 导航项是否还是侧栏那几个小方钮（宽高 36 左右、贴着左边缘、不在底部头像区） */
function isRailSized(b){
  var r = b.getBoundingClientRect();
  var vh = window.innerHeight || 800;
  return r.width > 28 && r.width < 48 && r.height > 28 && r.height < 48 &&
         r.left < 28 && r.top > 40 && r.top < vh * 0.78;
}
function navAnchor(){
  var items = railItems();
  if (!items.length) return null;
  var first = items[0];
  var node = first.parentElement;
  for (var i = 0; i < 6 && node; i++) {
    var inside = items.filter(function(x){ return x !== first && node.contains(x); });
    if (inside.length >= 2) {
      var kids = [].slice.call(node.children);
      var ref = null;
      for (var k = 0; k < kids.length; k++) {
        var kid = kids[k];
        if (kid.id === "cx-rail-btn") continue;
        for (var j = 0; j < items.length; j++) {
          if (kid.contains(items[j])) { ref = kid; break; }
        }
      }
      if (ref) return { host: node, ref: ref };
    }
    node = node.parentElement;
  }
  return { host: first.parentElement, ref: first };
}

var tipEl = null;
/** 跟应用原生侧栏一致的提示气泡：z-index 50 之上、13px、圆角 20、近黑底 */
function showTip(btn){
  hideTip();
  tipEl = el("div", "position:fixed;z-index:2147482100;background:rgb(26,28,31);color:#fff;" +
    "font-size:13px;line-height:18px;padding:5px 10px;border-radius:20px;white-space:nowrap;" +
    "pointer-events:none;box-shadow:0 4px 14px rgba(0,0,0,.18)", TITLE);
  document.body.appendChild(tipEl);
  var r = btn.getBoundingClientRect();
  var left = r.right + 6;
  var max = (window.innerWidth || 1000) - tipEl.offsetWidth - 8;   // 别把气泡顶出窗口
  if (left > max) left = Math.max(8, max);
  tipEl.style.left = Math.round(left) + "px";
  tipEl.style.top = Math.round(r.top + r.height / 2 - tipEl.offsetHeight / 2) + "px";
}
function hideTip(){ if (tipEl) { try { tipEl.remove(); } catch(e){} tipEl = null; } }

function makeButton(){
  var b = document.createElement("button");
  b.id = "cx-rail-btn";
  b.type = "button";
  b.setAttribute("aria-label", TITLE);
  b.style.cssText = "width:36px;height:36px;min-width:36px;box-sizing:border-box;display:flex;" +
    "align-items:center;justify-content:center;text-align:center;line-height:0;" +
    "border:0;background:transparent;border-radius:10px;cursor:pointer;color:inherit;opacity:.72;" +
    "padding:0;margin:0;flex:none;transition:background .12s,opacity .12s";
  b.innerHTML = '<svg style="display:block;margin:0 auto" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="5" width="7" height="6" rx="1.6"/><rect x="14" y="5" width="7" height="6" rx="1.6"/>' +
    '<rect x="3" y="14" width="7" height="6" rx="1.6"/><rect x="14" y="14" width="7" height="6" rx="1.6"/></svg>';
  b.addEventListener("mouseenter", function(){
    b.style.background = "rgba(127,127,127,.16)"; b.style.opacity = "1";
    showTip(b);
  });
  b.addEventListener("mouseleave", function(){
    if (!viewEl) { b.style.background = "transparent"; b.style.opacity = ".72"; }
    hideTip();
  });
  b.addEventListener("click", function(e){ e.preventDefault(); e.stopPropagation(); hideTip(); toggle(); });
  window.addEventListener("resize", hideTip);
  window.addEventListener("scroll", hideTip, true);
  return b;
}

/** 侧栏渲染好后再放按钮；侧栏收起时随之隐藏 */
function placeButton(){
  var b = document.getElementById("cx-rail-btn");
  var a = navAnchor();
  if (!a) { if (b) { b.remove(); railCacheAt = 0; } return; }   // 侧栏没出来：不显示，避免压住别的图标
  if (!a.host) return;
  if (!b) b = makeButton();
  // 只在按钮真的不在目标容器里时才插入：上游每次导航都会重建 ref 节点，
  // 若改用「兄弟节点是否同一个」来判定，按钮会被反复重插，看起来就是不停闪
  if (b.parentElement !== a.host) {
    a.host.insertBefore(b, a.ref.nextSibling);
    b.style.position = ""; b.style.left = ""; b.style.top = ""; b.style.zIndex = "";
  }
}

function railWidth(force){ var it = railItems(force); return it.length ? Math.round(it[0].getBoundingClientRect().right + 8) : 56; }
function topBarHeight(){
  var best = 0;
  try {
    [].slice.call(document.querySelectorAll("button")).forEach(function(b){
      var r = b.getBoundingClientRect(), l = b.getAttribute("aria-label") || "";
      if (r.top < 32 && r.height > 0 && r.height < 40 && /返回|前进|侧边栏|Back|Forward|Sidebar/i.test(l)) best = Math.max(best, Math.round(r.bottom));
    });
  } catch(e){}
  return best > 0 ? best + 6 : 44;
}

/* ── 小工具 ───────────────────────────────── */
function el(tag, css, txt){
  var n = document.createElement(tag);
  if (css) n.style.cssText = css;
  if (txt != null) n.textContent = txt;
  return n;
}
function hostOf(u){ try { var s=String(u); if(s.indexOf("://")>=0) s=s.split("://")[1]; return s.split("/")[0]; } catch(e){ return u; } }
function initial(s){ return String(s||"?").trim().charAt(0).toUpperCase() || "?"; }
function displayOf(slug){ return (state.display && state.display[slug]) || slug; }

/* ── 数据读写 ─────────────────────────────── */
function apiGet(){
  return fetch(API + "/providers", { cache: "no-store" })
    .then(function(r){ if(!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
    .then(function(j){
      apiOk = true;
      if (j && Array.isArray(j.providers)) {
        state.providers = j.providers.map(function(p){
          return { id:p.id, name:p.name||p.id, base_url:p.base_url||"", wire_api:p.wire_api||"responses",
            env_key:p.env_key||"", api_key:p.api_key||"", models:p.models||[] };
        });
        state.enabled = j.enabled || state.enabled || "openai";
        if (j.display && typeof j.display === "object") state.display = j.display;
        if (Array.isArray(j.officialModels)) state.officialModels = j.officialModels.map(String);
        state.lastOfficial = j.lastOfficialModel ? String(j.lastOfficialModel) : "";
        state.officialFallbackModel = j.officialFallbackModel || state.officialFallbackModel || "gpt-6-luna";
      }
    })
    .catch(function(){ apiOk = false; });
}

function apiModelInstructions(){
  return fetch(API + "/model-instructions", { cache: "no-store" })
    .then(function(r){ if(!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
    .then(function(j){
      if (!j || !j.ok) throw new Error((j && j.error) || "读取提示词状态失败");
      var mi = state.modelInstructions;
      mi.ready = true;
      mi.enabled = !!j.enabled;
      mi.targetPath = j.targetPath || "";
      mi.sourceExists = !!j.sourceExists;
    })
    .catch(function(){ state.modelInstructions.ready = false; });
}

function apiCopyModelInstructions(){
  return fetch(API + "/model-instructions/copy", { method: "POST" })
    .then(function(r){ return r.json(); })
    .then(function(j){
      if (!j || !j.ok) throw new Error((j && j.error) || "复制提示词文件失败");
      return j;
    });
}

/** 通知运行时立刻同步 providers（原来只能等 15s 轮询） */
function notifyProvidersUpdated(){
  try { window.dispatchEvent(new CustomEvent("cx-providers-updated")); } catch(e){}
}

function apiSave(){
  return fetch(API + "/providers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providers: state.providers, enabled: state.enabled || "openai" })
  }).then(function(r){ return r.json(); }).then(function(j){
    if (!j || !j.ok) throw new Error((j && j.error) || "本地接口返回失败");
    apiOk = true;
    // 后端发现「当前供应商被删」时会回落官方，页面状态要跟上
    if (j.activeRemoved) {
      state.enabled = "openai";
      state.now = { model: j.fallbackModel || state.now.model, provider: "openai" };
    }
    notifyProvidersUpdated();
    return j;
  });
}

/** 启用：把该供应商写进 config（provider 块 + model + model_provider），配置是热读的，立即生效 */
/** wire_api 只能是 responses / chat；官方那行界面上显示的是占位符「—」，绝不能写进配置 */
function normWire(api){ return String(api || "").trim().toLowerCase() === "chat" ? "chat" : "responses"; }

function activateProvider(p, model){
  var useModel = model || (p.models && p.models[0]);
  if (!useModel) return Promise.reject(new Error("该供应商没有模型"));
  var c = globalThis.__cxRpc;
  if (!c || typeof c.sendRequest !== "function") return Promise.reject(new Error("应用 RPC 尚未就绪"));
  var isOfficial = p.official || p.id === "openai";
  var edits = [];
  // 官方走内置 provider：写 [model_providers.openai] 会带进占位符，app-server 直接报
  // unknown variant —, expected responses（占位符不能落盘）
  if (!isOfficial) {
    edits.push({
      keyPath: "model_providers." + p.id,
      value: { name: p.name, base_url: p.base_url, wire_api: normWire(p.wire_api), env_key: p.env_key },
      mergeStrategy: "upsert"
    });
  }
  edits.push({ keyPath: "model", value: useModel, mergeStrategy: "upsert" });
  edits.push({ keyPath: "model_provider", value: p.id, mergeStrategy: "upsert" });
  return Promise.resolve(c.sendRequest("config/batchWrite", { edits: edits, filePath: null, expectedVersion: null }))
    .catch(function(e){
      throw new Error("写入配置失败（config.toml 未改动）：" + (e.message || e));
    })
    .then(function(){
      // 记住「启用的供应商」：模型清单只放这一家的模型
      state.enabled = p.id;
      return saveThenRebuild().then(function(){ return useModel; });
    });
}

function writeModelInstructions(enabled){
  var mi = state.modelInstructions;
  if (enabled && !mi.targetPath) return Promise.reject(new Error("本地接口未返回提示词目标路径"));
  var c = globalThis.__cxRpc;
  if (!c || typeof c.sendRequest !== "function") return Promise.reject(new Error("应用 RPC 尚未就绪"));
  return Promise.resolve(c.sendRequest("config/value/write", {
    keyPath: "model_instructions_file",
    value: enabled ? mi.targetPath : null,
    mergeStrategy: "replace",
    filePath: null,
    expectedVersion: null
  }));
}

function toggleModelInstructions(){
  var mi = state.modelInstructions;
  if (!mi.ready || mi.busy) return;
  var enable = !mi.enabled;
  mi.busy = true;
  state.notice = (enable ? "正在启用" : "正在关闭") + "替代提示词…";
  if (rerenderRef) rerenderRef();

  var copied = enable
    ? apiCopyModelInstructions().catch(function(e){
        throw new Error("复制提示词文件失败（config.toml 未改动）：" + (e.message || e));
      })
    : Promise.resolve();
  copied.then(function(j){
    if (j && j.targetPath) mi.targetPath = j.targetPath;
    return writeModelInstructions(enable).catch(function(e){
      throw new Error("写入 config.toml 失败" + (enable ? "（model_instructions_file）" : "（移除 model_instructions_file）") + "：" + (e.message || e));
    });
  }).then(function(){
    mi.enabled = enable;
    mi.busy = false;
    state.notice = (enable ? "已启用" : "已关闭") + "替代提示词（重启后生效）";
    if (rerenderRef) rerenderRef();
    var desc = enable
      ? "替代提示词已启用，需要重启 Codex 才能生效。"
      : "替代提示词已关闭，需要重启 Codex 才能生效。";
    return askRestart(desc).then(function(ok){
      if (!ok) return;
      return apiRestart().catch(function(e){
        state.notice = "重启失败：" + (e.message || e) + "（提示词设置已写入，手动重启即可生效）";
        if (rerenderRef) rerenderRef();
      });
    });
  }).catch(function(e){
    // 失败点已经写明（复制文件 / 写 config / 重启），这里不再统一成一句笼统的「操作失败」
    mi.busy = false;
    state.notice = e.message || String(e);
    if (rerenderRef) rerenderRef();
  });
}

/** 读实时配置（启动守卫会把 config 恢复到登录态，必须以运行时 config/read 为准） */
function readNow(){
  var c = globalThis.__cxRpc;
  if (!c || typeof c.sendRequest !== "function") return Promise.resolve();
  var p1 = Promise.resolve()
    .then(function(){ return c.sendRequest("config/read", { cwd: null, includeLayers: false }, { timeoutMs: 12000 }); })
    .then(function(r){
      var cfg = (r && r.config) || {};
      if (!cfg.model) return;
      state.now = {
        model: String(cfg.model).replace(/@[A-Za-z0-9_-]+$/, ""),
        provider: cfg.model_provider || ""
      };
    })
    .catch(function(){});
  return p1.then(function(){ if (viewEl && rerenderRef) rerenderRef(); });
}

/** 让主进程重新生成 catalog + config 的 provider 块 */
function apiRebuild(){  return fetch(API + "/rebuild", { method: "POST" }).then(function(r){ return r.json(); }).then(function(j){
    if (!j || !j.ok) throw new Error((j && j.error) || "生成失败");
    notifyProvidersUpdated();
    return j;
  });
}
/**
 * 先写 providers.json、再重建模型清单。两步分开报错：
 * 第一步失败文件确实没动；第二步失败时文件已经写进去了，不能再说「未写入」。
 */
function saveThenRebuild(){
  return apiSave().then(function(res){
    return apiRebuild().then(function(){ return res; }, function(e){
      throw new Error("供应商清单已写入，但模型清单重建失败：" + (e.message || e) + "（重启后可能仍用旧清单）");
    });
  }, function(e){
    throw new Error("保存失败（providers.json 未写入）：" + (e.message || e));
  });
}

/**
 * 官方模型清单以应用运行时的 model/list 为准：安装目录里的 catalog 缺失/过期时页面仍能列全。
 * 只有在「当前跑的是官方」时才采用——第三方供应商的 model/list 返回的是它自己的模型。
 */
function readOfficialModels(){
  var c = globalThis.__cxRpc;
  if (!c || typeof c.sendRequest !== "function") return Promise.resolve();
  var cur = (state.now && state.now.provider) || "";
  if (cur && cur !== "openai") return Promise.resolve();
  return Promise.resolve(c.sendRequest("model/list", { includeHidden: false }, { timeoutMs: 12000 }))
    .then(function(r){
      var rows = (r && r.data) || [];
      var list = [], names = {};
      rows.forEach(function(m){
        if (!m || m.hidden) return;
        var slug = String(m.model || m.id || "").trim();
        if (!slug || list.indexOf(slug) >= 0) return;
        list.push(slug);
        if (m.displayName) names[slug] = String(m.displayName);
      });
      if (!list.length) return;
      state.officialModels = list;
      for (var k in names) state.display[k] = names[k];
    })
    .catch(function(){ /* 拿不到就继续用 providers 接口给的兜底清单 */ });
}
/** 生成 + 重启应用 */
function apiRestart(){
  return fetch(API + "/restart", { method: "POST" }).then(function(r){ return r.json(); }).then(function(j){
    if (!j || !j.ok) throw new Error((j && j.error) || "重启失败");
    return j;
  });
}

/* ── 样式（对齐 Codex tokens：字体 14px/430、#1a1c1f、边框 rgba(26,28,31,.078)、圆角 8/10/20）── */
var PAGE_CSS = [
'#cx-rail-view{position:fixed;z-index:49;display:flex;flex-direction:column;background:var(--app-color-background-surface,#fff);',
' color:var(--color-text-primary,#1a1c1f);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;',
' font-size:14px;font-weight:430;border-left:1px solid var(--wb-border,rgba(26,28,31,.078));',
' box-shadow:-12px 0 32px rgba(0,0,0,.035);-webkit-font-smoothing:antialiased}',
'#cx-rail-view .cxr-head{display:flex;align-items:center;gap:10px;padding:0 22px;height:56px;flex:none;',
' border-bottom:1px solid var(--wb-border,rgba(26,28,31,.078))}',
'#cx-rail-view .cxr-back{width:26px;height:26px;border:0;background:transparent;border-radius:7px;color:inherit;',
' opacity:.55;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0;flex:none}',
'#cx-rail-view .cxr-back:hover{opacity:1;background:rgba(26,28,31,.055)}',
'#cx-rail-view .cxr-ttl{display:flex;align-items:baseline;gap:10px;min-width:0;flex:1}',
'#cx-rail-view .cxr-title{font-size:14px;font-weight:600;letter-spacing:-.01em}',
'#cx-rail-view .cxr-sub{font-size:12px;color:rgba(26,28,31,.5);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
'#cx-rail-view .cxr-body{flex:1;display:flex;min-height:0}',
'#cx-rail-view .cxr-list{width:280px;flex:none;overflow:auto;padding:12px 10px;border-right:1px solid var(--wb-border,rgba(26,28,31,.078));',
' background:color-mix(in srgb,#f6f6f6 65%,transparent)}',
'#cx-rail-view .cxr-row{display:flex;align-items:center;gap:10px;width:100%;height:44px;box-sizing:border-box;',
' padding:0 9px;margin-bottom:3px;border:0;border-radius:8px;background:transparent;color:inherit;cursor:pointer;text-align:left}',
'#cx-rail-view .cxr-row:hover{background:rgba(26,28,31,.045)}',
'#cx-rail-view .cxr-row[data-on="1"]{background:color-mix(in oklab,#1a1c1f 5%,transparent)}',
'#cx-rail-view .cxr-av{flex:none;width:22px;height:22px;border-radius:6px;display:flex;align-items:center;justify-content:center;',
' font-size:11px;font-weight:600;background:rgba(26,28,31,.06);color:rgba(26,28,31,.72)}',
'#cx-rail-view .cxr-mid{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}',
'#cx-rail-view .cxr-nm{font-size:13px;line-height:18px;display:flex;align-items:center;gap:7px;min-width:0}',
'#cx-rail-view .cxr-row[data-on="1"] .cxr-nm{font-weight:600}',
'#cx-rail-view .cxr-host{font-size:11px;line-height:15px;color:rgba(26,28,31,.45);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
'#cx-rail-view .cxr-pane{flex:1;overflow:auto;padding:28px 34px 56px}',
'#cx-rail-view .cxr-inner{max-width:760px}',
'#cx-rail-view .cxr-dhead{display:flex;align-items:flex-start;gap:12px}',
'#cx-rail-view .cxr-line1{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
'#cx-rail-view .cxr-name{font-size:18px;font-weight:600;letter-spacing:-.015em}',
'#cx-rail-view .cxr-chip{flex:none;font-size:11px;line-height:18px;padding:0 7px;border-radius:999px;',
' border:1px solid rgba(26,28,31,.12);color:rgba(26,28,31,.55);white-space:nowrap}',
'#cx-rail-view .cxr-chip[data-tone="solid"]{background:#1a1c1f;border-color:#1a1c1f;color:#fff}',
'#cx-rail-view .cxr-sec{margin-top:26px}',
'#cx-rail-view .cxr-label{font-size:12px;font-weight:500;color:rgba(26,28,31,.5);margin-bottom:9px;display:flex;',
' align-items:center;gap:8px}',
'#cx-rail-view .cxr-label .cxr-hint{font-weight:400;font-size:11px;color:rgba(26,28,31,.38)}',
'#cx-rail-view .cxr-card{border:1px solid var(--wb-border,rgba(26,28,31,.078));border-radius:10px;overflow:hidden;background:#fff}',
'#cx-rail-view .cxr-kv{display:grid;grid-template-columns:112px 1fr;gap:12px;padding:11px 14px;font-size:13px;line-height:1.6}',
'#cx-rail-view .cxr-kv+.cxr-kv{border-top:1px solid rgba(26,28,31,.06)}',
'#cx-rail-view .cxr-k{color:rgba(26,28,31,.5)}',
'#cx-rail-view .cxr-v{word-break:break-all}',
'#cx-rail-view .cxr-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(168px,1fr));gap:9px}',
'#cx-rail-view .cxr-mdl{display:flex;flex-direction:column;gap:2px;padding:10px 12px;border-radius:10px;',
' border:1px solid rgba(26,28,31,.09);background:#fff;text-align:left;color:inherit;cursor:pointer;',
' font-size:12.5px;line-height:1.45;font-family:inherit}',
'#cx-rail-view .cxr-mdl:hover{background:rgba(26,28,31,.025);border-color:rgba(26,28,31,.18)}',
'#cx-rail-view .cxr-mdl[data-cur="1"]{border-color:#1a1c1f;box-shadow:inset 0 0 0 1px #1a1c1f}',
'#cx-rail-view .cxr-mdl-name{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
'#cx-rail-view .cxr-mdl-sub{font-size:11px;color:rgba(26,28,31,.42);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
'#cx-rail-view .cxr-mdl-tag{font-size:10px;line-height:14px;color:rgba(26,28,31,.55);margin-top:1px}',
'.cxr-btn{font-family:inherit;font-size:13px;font-weight:430;height:30px;padding:0 12px;border-radius:8px;',
' cursor:pointer;border:1px solid rgba(26,28,31,.12);background:transparent;color:#1a1c1f;white-space:nowrap}',
'.cxr-btn:hover{background:rgba(26,28,31,.05)}',
'.cxr-btn[data-kind="primary"]{background:#1a1c1f;border-color:#1a1c1f;color:#fff}',
'.cxr-btn[data-kind="primary"]:hover{background:#000;border-color:#000}',
'.cxr-btn[data-kind="danger"]{color:#ba2623;border-color:rgba(186,38,35,.26)}',
'.cxr-btn[data-kind="danger"]:hover{background:rgba(186,38,35,.055)}',
'.cxr-btn:disabled{opacity:.5;cursor:default}',
'#cx-rail-view .cxr-notice{margin-bottom:16px;padding:9px 12px;border-radius:9px;font-size:12.5px;line-height:1.6;',
' background:rgba(26,28,31,.045);border:1px solid rgba(26,28,31,.055)}',
'#cx-rail-view .cxr-empty{padding:14px 10px;font-size:12px;line-height:1.7;color:rgba(26,28,31,.45)}',
'#cx-rail-view .cxr-form{display:flex;flex-direction:column;gap:16px;max-width:540px}',
'#cx-rail-view .cxr-field{display:flex;flex-direction:column;gap:6px}',
'#cx-rail-view .cxr-flabel{font-size:12px;color:rgba(26,28,31,.5)}',
'#cx-rail-view .cxr-input{font-family:inherit;font-size:13px;height:34px;padding:0 10px;border-radius:8px;',
' border:1px solid rgba(26,28,31,.12);background:#fff;color:inherit;outline:none;width:100%;box-sizing:border-box}',
'#cx-rail-view .cxr-input:focus{border-color:rgba(26,28,31,.32);box-shadow:0 0 0 3px rgba(26,28,31,.055)}',
'#cx-rail-view textarea.cxr-input{height:auto;min-height:104px;padding:9px 10px;line-height:1.7;resize:vertical;',
' font-size:12.5px;font-family:ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace}',
'#cx-rail-view select.cxr-input{appearance:none;cursor:pointer;',
' background-image:linear-gradient(45deg,transparent 50%,rgba(26,28,31,.5) 50%),linear-gradient(135deg,rgba(26,28,31,.5) 50%,transparent 50%);',
' background-position:calc(100% - 16px) 14px,calc(100% - 11px) 14px;background-size:5px 5px,5px 5px;background-repeat:no-repeat}',
'#cx-rail-view .cxr-err{font-size:12px;color:#ba2623;min-height:16px}',
'@media (prefers-color-scheme: dark){',
' #cx-rail-view{background:#1a1c1f;color:#f2f2f3;border-left-color:rgba(255,255,255,.08)}',
' #cx-rail-view .cxr-head{border-bottom-color:rgba(255,255,255,.08)}',
' #cx-rail-view .cxr-list{background:rgba(255,255,255,.02);border-right-color:rgba(255,255,255,.08)}',
' #cx-rail-view .cxr-row:hover{background:rgba(255,255,255,.05)}',
' #cx-rail-view .cxr-row[data-on="1"]{background:rgba(255,255,255,.08)}',
' #cx-rail-view .cxr-av{background:rgba(255,255,255,.08);color:rgba(255,255,255,.75)}',
' #cx-rail-view .cxr-sub,#cx-rail-view .cxr-host,#cx-rail-view .cxr-label,#cx-rail-view .cxr-k,',
' #cx-rail-view .cxr-flabel,#cx-rail-view .cxr-mdl-sub{color:rgba(255,255,255,.5)}',
' #cx-rail-view .cxr-card,#cx-rail-view .cxr-mdl,#cx-rail-view .cxr-input{background:rgba(255,255,255,.03);',
' border-color:rgba(255,255,255,.1)}',
' #cx-rail-view .cxr-chip{border-color:rgba(255,255,255,.16);color:rgba(255,255,255,.6)}',
' #cx-rail-view .cxr-chip[data-tone="solid"]{background:#f2f2f3;border-color:#f2f2f3;color:#1a1c1f}',
' .cxr-btn{color:#f2f2f3;border-color:rgba(255,255,255,.16)}',
' .cxr-btn:hover{background:rgba(255,255,255,.07)}',
' .cxr-btn[data-kind="primary"]{background:#f2f2f3;border-color:#f2f2f3;color:#1a1c1f}',
' #cx-rail-view .cxr-mdl[data-cur="1"]{border-color:#f2f2f3;box-shadow:inset 0 0 0 1px #f2f2f3}',
' #cx-rail-view .cxr-notice{background:rgba(255,255,255,.05);border-color:rgba(255,255,255,.07)}',
'}'
].join("");

function ensureCss(){
  if (document.getElementById("cx-rail-css")) return;
  var st = document.createElement("style");
  st.id = "cx-rail-css";
  st.textContent = PAGE_CSS;
  (document.head || document.documentElement).appendChild(st);
}

/* ── 组件 ─────────────────────────────────── */
function chip(text, tone){
  var n = el("span", "", text);
  n.className = "cxr-chip";
  if (tone === "accent") n.setAttribute("data-tone", "solid");
  return n;
}

function btn(text, kind){
  var b = el("button", "", text);
  b.type = "button";
  b.className = "cxr-btn";
  if (kind === "primary") b.setAttribute("data-kind", "primary");
  else if (kind === "danger") b.setAttribute("data-kind", "danger");
  return b;
}

/* 通用确认弹窗（自绘，跟 Codex 的卡片风格一致） */
function askDialog(opts){
  return new Promise(function(resolve){
    var prevFocus = document.activeElement;
    var mask = el("div", "position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(20,22,25,.42)");
    mask.setAttribute("data-cx-modal", "1");
    var card = el("div", "width:392px;max-width:calc(100vw - 48px);border-radius:14px;background:var(--app-color-background-surface,#fff);color:var(--color-text-primary,#1a1c1f);" +
      "border:1px solid var(--wb-border,rgba(26,28,31,.078));box-shadow:0 18px 50px rgba(0,0,0,.28);padding:20px 22px 16px;display:flex;flex-direction:column;gap:8px;" +
      "font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif");
    var title = el("div", "font-size:15px;font-weight:600;line-height:1.45;letter-spacing:-.01em", opts.title || "确认");
    title.id = "cx-modal-title";
    var body = el("div", "font-size:13px;line-height:1.7;color:rgba(26,28,31,.55)", opts.desc || "");
    body.id = "cx-modal-desc";
    var acts = el("div", "display:flex;justify-content:flex-end;gap:8px;margin-top:12px");
    var cancel = btn(opts.cancel || "取消");
    var ok = btn(opts.ok || "确定", opts.danger ? "danger" : "primary");
    acts.appendChild(cancel); acts.appendChild(ok);
    card.appendChild(title); card.appendChild(body); card.appendChild(acts);
    mask.appendChild(card);
    // 读屏要把这一层认成模态对话框，焦点也只能在卡片里转
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "cx-modal-title");
    card.setAttribute("aria-describedby", "cx-modal-desc");
    document.body.appendChild(mask);

    function focusables(){
      return [].slice.call(card.querySelectorAll("button, [href], input, select, textarea"))
        .filter(function(n){ return !n.disabled && n.getAttribute("tabindex") !== "-1"; });
    }
    function done(v){
      try { mask.remove(); } catch(e){}
      document.removeEventListener("keydown", onKey, true);
      try { if (prevFocus && prevFocus.focus && document.contains(prevFocus)) prevFocus.focus(); } catch(e){}
      resolve(v);
    }
    function onKey(e){
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(false); return; }
      if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); done(true); return; }
      if (e.key !== "Tab") return;
      var f = focusables();
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1], act = document.activeElement;
      if (e.shiftKey && (act === first || !card.contains(act))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (act === last || !card.contains(act))) { e.preventDefault(); first.focus(); }
    }
    document.addEventListener("keydown", onKey, true);
    mask.addEventListener("click", function(){ done(false); });
    card.addEventListener("click", function(e){ e.stopPropagation(); });
    cancel.addEventListener("click", function(){ done(false); });
    ok.addEventListener("click", function(){ done(true); });
    setTimeout(function(){ try { ok.focus(); } catch(e){} }, 30);
  });
}
function askRestart(desc){
  return askDialog({ title: "重启 Codex", desc: desc, ok: "立即重启" });
}

function field(labelText, inputEl){
  var wrap = el("div", "");
  wrap.className = "cxr-field";
  var lb = el("div", "", labelText);
  lb.className = "cxr-flabel";
  wrap.appendChild(lb);
  wrap.appendChild(inputEl);
  return wrap;
}
function input(value, placeholder, mono){
  var i = el("input", "");
  i.className = "cxr-input";
  i.value = value || "";
  if (placeholder) i.placeholder = placeholder;
  if (mono) i.style.fontFamily = 'ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace';
  return i;
}

/* ── 左列表 ───────────────────────────────── */
function renderList(wrap, rerender){
  wrap.innerHTML = "";
  // 官方（ChatGPT 登录）这一行是恢复官方的唯一入口，始终显示
  var all = [{ id:"openai", name:"官方（ChatGPT 登录）", base_url:"由应用内置", wire_api:"—", env_key:"—",
    models: state.officialModels, official:true }].concat(state.providers);
  if (!state.currentId || !all.some(function(p){ return p.id === state.currentId; })) {
    var np = (state.now && state.now.provider) || "openai";
    state.currentId = all.some(function(x){ return x.id === np; }) ? np : (all[0] ? all[0].id : null);
  }

  all.forEach(function(p){
    var on = p.id === state.currentId;
    var row = el("button", "");
    row.type = "button";
    row.className = "cxr-row";
    if (on) row.setAttribute("data-on", "1");

    var av = el("div", "", initial(p.name));
    av.className = "cxr-av";
    row.appendChild(av);

    var mid = el("div", "");
    mid.className = "cxr-mid";
    var line = el("div", "");
    line.className = "cxr-nm";
    var nm = el("span", "", p.name);
    nm.style.cssText = "flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
    nm.title = p.name;
    line.appendChild(nm);
    if ((state.enabled || "openai") === p.id) line.appendChild(chip("已启用", "accent"));
    else if (state.now && state.now.provider === p.id) line.appendChild(chip("当前"));
    mid.appendChild(line);
    var host = el("div", "", hostOf(p.base_url));
    host.className = "cxr-host";
    mid.appendChild(host);
    row.appendChild(mid);



    row.addEventListener("click", function(){ state.currentId = p.id; state.mode = "view"; rerender(); });
    wrap.appendChild(row);
  });

  if (!state.providers.length) {
    var empty = el("div", "", "还没有第三方供应商，点右上角「添加供应商」创建。");
    empty.className = "cxr-empty";
    wrap.appendChild(empty);
  }
}

/* ── 右侧：详情 ───────────────────────────── */
function renderDetail(wrap, rerender){
  wrap.innerHTML = "";
  var p = state.providers.filter(function(x){ return x.id === state.currentId; })[0];
  var isOfficial = !p;
  if (isOfficial) {
    p = { id:"openai", name:"官方（ChatGPT 登录）", base_url:"由应用内置", wire_api:"—", env_key:"—", models: state.officialModels, official:true };
  }

  var inner = el("div", "");
  inner.className = "cxr-inner";

  var head = el("div", "");
  head.className = "cxr-dhead";
  var tl = el("div", "flex:1;min-width:0");
  var line1 = el("div", "");
  line1.className = "cxr-line1";
  var title = el("div", "", p.name);
  title.className = "cxr-name";
  line1.appendChild(title);
  line1.appendChild(chip(p.id));
  if ((state.enabled || "openai") === p.id) line1.appendChild(chip("已启用", "accent"));
  tl.appendChild(line1);
  if (!isOfficial) {
    var hostLine = el("div", "", hostOf(p.base_url));
    hostLine.style.cssText = "margin-top:4px;font-size:12px;color:rgba(26,28,31,.5)";
    tl.appendChild(hostLine);
  }
  head.appendChild(tl);

  if (!isOfficial) {
    var acts = el("div", "display:flex;gap:8px;flex:none");
    var act = btn("启用", "primary");
    act.addEventListener("click", function(){
      askRestart("启用「" + p.name + "」需要重启 Codex 才能生效。").then(function(ok){
        if (!ok) return;
        act.disabled = true; act.textContent = "启用中…";
        return activateProvider(p).then(function(m){
          state.notice = "已启用「" + p.name + "」→ " + m + "，正在重启…";
          rerender();
          setTimeout(function(){ apiRestart().catch(function(){}); }, 400);
        }).catch(function(e){
          act.disabled = false; act.textContent = "启用";
          state.notice = "启用失败：" + (e.message || e);
          rerender();
        });
      });
    });
    acts.appendChild(act);
    var edit = btn("编辑");
    edit.addEventListener("click", function(){ state.mode = "edit"; state.editTarget = p.id; rerender(); });
    var del = btn("删除", "danger");
    del.addEventListener("click", function(){
      askDialog({
        title: "删除供应商",
        desc: "删除「" + p.name + "」后不可恢复，模型清单会同步更新。",
        ok: "删除",
        danger: true
      }).then(function(okDel){
        if (!okDel) return;
        doDelete();
      });
    });
    function doDelete(){
      var wasEnabled = (state.enabled === p.id);
      var wasActive = !!(state.now && state.now.provider === p.id);   // config 里正在用的就是这家
      state.providers = state.providers.filter(function(x){ return x.id !== p.id; });
      if (wasEnabled) state.enabled = "openai";
      state.currentId = state.providers[0] ? state.providers[0].id : "openai";
      state.notice = "已删除「" + p.name + "」";
      rerender();
      saveThenRebuild().then(function(res){
        var activeRemoved = !!(res && res.activeRemoved);
        if (activeRemoved || wasActive || wasEnabled) {
          // 当前用的就是被删的这家：后端已回落官方，页面状态同步跟上并重启
          state.enabled = "openai";
          state.now = { model: (res && res.fallbackModel) || state.now.model, provider: "openai" };
          state.notice = "已删除「" + p.name + "」" + (activeRemoved ? "，当前使用的就是它，已切回官方" : "") + "，正在重启…";
          rerender();
          setTimeout(function(){ apiRestart().catch(function(){}); }, 400);
          return;
        }
        state.notice = "已删除「" + p.name + "」";
        rerender();
      }).catch(function(e){
        state.notice = e.message || String(e);
        rerender();
      });
    }
    acts.appendChild(edit); acts.appendChild(del);
    head.appendChild(acts);
  } else {
    var back = btn("恢复官方");
    back.addEventListener("click", function(){
      askRestart("恢复官方登录需要重启 Codex 才能生效。").then(function(ok){
        if (!ok) return;
        back.disabled = true; back.textContent = "恢复中…";
        var c2 = globalThis.__cxRpc;
        // 上次记录的官方模型可能已经失效（模型下线 / 目录更新）：先校验再用
        var officialList = state.officialModels || [];
        var saved = state.lastOfficial || "";
        var m0 = saved;
        var invalid = false;
        // 官方列表为空只说明「还没读到运行时清单」，不能当成「模型已下线」的证据
        if (!m0) {
          m0 = officialList[0] || state.officialFallbackModel || "gpt-6-luna";
        } else if (officialList.length && officialList.indexOf(m0) < 0) {
          m0 = officialList[0] || state.officialFallbackModel || m0;
          invalid = m0 !== saved;
        }
        var edits = [
          { keyPath: "model_provider", value: "openai", mergeStrategy: "upsert" },
          { keyPath: "model", value: m0, mergeStrategy: "upsert" }
        ];
        return Promise.resolve(c2 && c2.sendRequest("config/batchWrite", { edits: edits, filePath: null, expectedVersion: null }))
          .then(function(){ state.enabled = "openai"; state.now = { model: m0, provider: "openai" }; state.lastOfficial = m0; })
          .then(function(){ return saveThenRebuild(); })
          .then(function(){
            state.notice = (invalid ? "上次记录的官方模型「" + saved + "」已不可用，已改用「" + m0 + "」；" : "") + "已恢复官方 → " + m0 + "，正在重启…";
            rerender();
            setTimeout(function(){ apiRestart().catch(function(){}); }, 400);
          })
          .catch(function(e){
            state.notice = "恢复失败：" + (e.message || e);
            back.disabled = false; back.textContent = "恢复官方";
            rerender();
          });
      });
    });
    head.appendChild(back);
  }
  inner.appendChild(head);

  // 连接信息
  var sec1 = el("div", "");
  sec1.className = "cxr-sec";
  var lb1 = el("div", "", "连接");
  lb1.className = "cxr-label";
  sec1.appendChild(lb1);
  var card = el("div", "");
  card.className = "cxr-card";
  [["接口地址", p.base_url || "—"], ["协议", p.wire_api || "—"], ["密钥环境变量", p.env_key || "—"],
   ["密钥", p.api_key ? ("已保存 ····" + String(p.api_key).slice(-4)) : "未设置"]].forEach(function(pair){
    var row = el("div", "");
    row.className = "cxr-kv";
    var k = el("div", "", pair[0]); k.className = "cxr-k";
    var v = el("div", "", pair[1]); v.className = "cxr-v";
    row.appendChild(k); row.appendChild(v);
    card.appendChild(row);
  });
  sec1.appendChild(card);
  inner.appendChild(sec1);

  // 模型
  var sec2 = el("div", "");
  sec2.className = "cxr-sec";
  var lb2 = el("div", "");
  lb2.className = "cxr-label";
  lb2.appendChild(el("span", "", "模型"));
  var hint = el("span", "", "共 " + p.models.length + " 个");
  hint.className = "cxr-hint";
  lb2.appendChild(hint);
  sec2.appendChild(lb2);

  if (!p.models.length) {
    // 官方模型清单读不到时（catalog 缺失 / model/list 未就绪）说清楚原因，别只写「0 个模型」
    var none = el("div", "", isOfficial
      ? "暂时读不到官方模型清单（应用可能还没就绪），稍后重新打开本页再试。"
      : "这家供应商还没有填写模型，点「编辑」补上。");
    none.className = "cxr-empty";
    none.style.cssText = "border:1px dashed rgba(26,28,31,.12);border-radius:10px;padding:18px;text-align:center";
    sec2.appendChild(none);
  } else {
    var grid = el("div", "");
    grid.className = "cxr-grid";
    p.models.forEach(function(slug){
      var d = displayOf(slug);
      var box = el("button", "");
      box.type = "button";
      box.className = "cxr-mdl";
      box.title = "用这个模型启用「" + p.name + "」";
      var nmEl = el("div", "", d); nmEl.className = "cxr-mdl-name";
      box.appendChild(nmEl);
      if (d !== slug) { var sub = el("div", "", slug); sub.className = "cxr-mdl-sub"; box.appendChild(sub); }
      if (state.now && state.now.provider === p.id && state.now.model === slug) {
        box.setAttribute("data-cur", "1");
        var tag = el("div", "", "当前"); tag.className = "cxr-mdl-tag";
        box.appendChild(tag);
      }
      box.addEventListener("click", function(){
        var needRestart = (state.enabled !== p.id);
        function go(){
          activateProvider(p, slug).then(function(m){
            state.now = { model: m, provider: p.id };
            state.currentId = p.id;
            if (needRestart) {
              state.notice = "已选择「" + m + "」，正在重启…";
              rerender();
              setTimeout(function(){ apiRestart().catch(function(){}); }, 400);
              return;
            }
            state.notice = "已选择「" + m + "」";
            rerender();
          }).catch(function(e){
            state.notice = "启用失败：" + (e.message || e);
            rerender();
          });
        }
        if (!needRestart) { go(); return; }
        askRestart("启用「" + slug + "」需要重启 Codex 才能生效。").then(function(ok){ if (ok) go(); });
      });
      grid.appendChild(box);
    });
    sec2.appendChild(grid);
  }
  inner.appendChild(sec2);

  if (isOfficial) {
    var tip = el("div", "", "官方供应商由应用内置管理，不能在此编辑或删除。");
    tip.className = "cxr-empty";
    tip.style.padding = "14px 0 0";
    inner.appendChild(tip);
  }
  wrap.appendChild(inner);
}

/* ── 右侧：表单 ───────────────────────────── */
function renderForm(wrap, rerender){
  wrap.innerHTML = "";
  var isEdit = state.mode === "edit";
  var src = isEdit ? state.providers.filter(function(x){ return x.id === state.editTarget; })[0] : null;
  var d = src ? JSON.parse(JSON.stringify(src)) : { id:"", name:"", base_url:"", wire_api:"responses", env_key:"", models:[] };

  var inner = el("div", "");
  inner.className = "cxr-inner";

  var title = el("div", "", isEdit ? "编辑供应商" : "添加供应商");
  title.className = "cxr-name";
  title.style.cssText = "font-size:17px;font-weight:600;letter-spacing:-.015em;margin-bottom:18px";
  inner.appendChild(title);

  var form = el("div", "");
  form.className = "cxr-form";

  var iId = input(d.id, "如 provC", true);
  iId.pattern = "[A-Za-z0-9_-]+";
  iId.title = "只能包含字母、数字、下划线和短横线";
  if (isEdit) iId.readOnly = true;   // config / catalog / enabled 都以 id 为键，改名等于新建一条
  var iName = input(d.name, "显示名称，如 供应商C");
  var iUrl = input(d.base_url, "https://api.example.com", true);
  var iKey = input(d.env_key, "如 EXAMPLE_API_KEY", true);
  var iKeyVal = input(d.api_key || "", "sk-…（只存在本机 providers.json）", true);
  iKeyVal.type = "password";
  iKeyVal.autocomplete = "off";

  var iModels = el("textarea", "");
  iModels.className = "cxr-input";
  iModels.value = (d.models || []).join(String.fromCharCode(10));
  iModels.placeholder = "每行一个模型标识，例如" + String.fromCharCode(10) + "deepseek-v4-pro" + String.fromCharCode(10) + "deepseek-flash";

  var sel = el("select", "");
  sel.className = "cxr-input";
  [["responses","responses（OpenAI 兼容）"],["chat","chat（Chat Completions）"]].forEach(function(o){
    var op = document.createElement("option");
    op.value = o[0]; op.textContent = o[1];
    if (d.wire_api === o[0]) op.selected = true;
    sel.appendChild(op);
  });

  form.appendChild(field(isEdit ? "标识 id（不可修改）" : "标识 id（唯一，保存后不可改）", iId));
  form.appendChild(field("名称", iName));
  form.appendChild(field("接口地址 base_url", iUrl));
  form.appendChild(field("协议 wire_api", sel));
  form.appendChild(field("密钥环境变量 env_key", iKey));
  form.appendChild(field("密钥（保存后启动时自动写入上面的环境变量）", iKeyVal));
  form.appendChild(field("模型（每行一个）", iModels));

  var errBox = el("div", "", "");
  errBox.className = "cxr-err";

  var actions = el("div", "display:flex;gap:8px;margin-top:2px");
  var save = btn("保存", "primary");
  var cancel = btn("取消");
  actions.appendChild(save); actions.appendChild(cancel);
  form.appendChild(errBox);
  form.appendChild(actions);
  inner.appendChild(form);
  wrap.appendChild(inner);

  cancel.addEventListener("click", function(){ state.mode = "view"; rerender(); });

  save.addEventListener("click", function(){
    var id = (iId.value || "").trim();
    var name = (iName.value || "").trim();
    var url = (iUrl.value || "").trim();
    var key = (iKey.value || "").trim();
    var keyVal = (iKeyVal.value || "").trim();
    var models = String(iModels.value || "").split(",").join(String.fromCharCode(10)).split(String.fromCharCode(10)).map(function(s){ return s.trim(); }).filter(Boolean);

    if (!id) return (errBox.textContent = "请填写 id");
    if (!name) return (errBox.textContent = "请填写名称");
    if (!url) return (errBox.textContent = "请填写接口地址");
    if (!models.length) return (errBox.textContent = "至少填一个模型");
    if (keyVal && !key) return (errBox.textContent = "填了密钥就要填环境变量名（启动时按这个变量名写入）");
    if (!isEdit && state.providers.some(function(x){ return x.id === id; })) return (errBox.textContent = "id 已存在：" + id);
    if (id === "openai") return (errBox.textContent = "openai 是官方保留 id，请换一个");
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return (errBox.textContent = "id 只能包含字母、数字、下划线和短横线");

    var item = { id: id, name: name, base_url: url, wire_api: normWire(sel.value), env_key: key, api_key: keyVal, models: models };


    if (isEdit) {
      state.providers = state.providers.map(function(x){ return x.id === state.editTarget ? item : x; });
    } else {
      state.providers = state.providers.concat([item]);
    }
    var wasEnabled = (state.enabled === id);
    state.currentId = id;
    state.mode = "view";
    errBox.textContent = "";
    state.notice = "已保存「" + name + "」";
    rerender();
    saveThenRebuild().then(function(res){
      var keysChanged = !!(res && res.keysChanged);
      // 新增供应商尚未启用，不影响当前运行态，因此不触发重启；
      // 编辑既有供应商时仍保留原来的「密钥变化 / 当前启用项被修改」判断。
      var needRestart = isEdit && (keysChanged || wasEnabled);
      state.notice = "已保存「" + name + "」" + (needRestart ? "（重启后生效）" : "");
      rerender();
      if (!needRestart) return;
      var msg = keysChanged
        ? "密钥已更新，需要重启 Codex 才能生效。"
        : "「" + name + "」是当前启用的供应商，改动需要重启才能生效。";
      return askRestart(msg).then(function(ok){
        if (!ok) return;
        return apiRestart();
      });
    }).catch(function(e){
      // e.message 已带阶段（未写入 / 已写入但清单重建失败 / 重启失败），不再统一说成「没写进文件」
      state.notice = e.message || String(e);
      rerender();
    });
  });
}

/* ── 页面骨架 ─────────────────────────────── */
function buildPage(){
  ensureCss();
  // z-index 49：低于应用原生 tooltip / 弹层（z-index 50），高于正文内容
  var root = el("div", "");
  root.id = "cx-rail-view";
  root.style.left = railWidth() + "px";
  root.style.top = topBarHeight() + "px";
  root.style.right = "0";
  root.style.bottom = "0";

  var subEl = null;
  var promptToggle = null;
  function syncPromptToggle(){
    if (!promptToggle) return;
    var mi = state.modelInstructions;
    promptToggle.textContent = mi.busy ? "处理中…" : (mi.enabled ? "关闭替代提示词" : "启用替代提示词");
    promptToggle.disabled = !mi.ready || mi.busy;
    promptToggle.setAttribute("aria-pressed", mi.enabled ? "true" : "false");
    promptToggle.title = !mi.ready
      ? "本地接口未就绪"
      : (!mi.sourceExists && !mi.enabled ? "应用安装目录中缺少 system-patch-prompt.md" : "");
  }
  function rerender(){
    if (subEl) subEl.textContent = state.providers.length + " 个第三方供应商" + (apiOk === false ? " · 本地接口未就绪" : "");
    syncPromptToggle();
    var old = root.querySelector("#cx-body");
    if (old) root.removeChild(old);
  root.appendChild(buildBody(rerender));
  }
  rerenderRef = rerender;

  var head = el("div", "");
  head.className = "cxr-head";

  var back = el("button", "");
  back.type = "button";
  back.className = "cxr-back";
  back.title = "";
  back.setAttribute("aria-label", "返回");
  back.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>';
  back.addEventListener("click", function(e){ e.preventDefault(); e.stopPropagation(); closeView(); });
  head.appendChild(back);

  var ttl = el("div", "");
  ttl.className = "cxr-ttl";
  var t = el("div", "", TITLE);
  t.className = "cxr-title";
  subEl = el("div", "", state.providers.length + " 个第三方供应商" + (apiOk === false ? " · 本地接口未就绪" : ""));
  subEl.className = "cxr-sub";
  ttl.appendChild(t); ttl.appendChild(subEl);
  head.appendChild(ttl);

  if (state.mode === "view") {
    var add = btn("添加供应商");
    add.addEventListener("click", function(){ state.mode = "add"; rerender(); });
    head.appendChild(add);

    promptToggle = btn("");
    promptToggle.addEventListener("click", function(e){
      e.preventDefault(); e.stopPropagation();
      toggleModelInstructions();
    });
    syncPromptToggle();
    head.appendChild(promptToggle);

    var restart = btn("重启应用");
    restart.addEventListener("click", function(){
      // 重启会打断当前会话，按钮旁边没有撤销，必须二次确认
      askDialog({
        title: "重启 Codex",
        desc: "当前会话会被中断，未发送的输入会丢失。",
        ok: "立即重启"
      }).then(function(ok){
        if (!ok) return;
        restart.disabled = true; restart.textContent = "重启中…";
        return apiRestart().then(function(){
          state.notice = "正在重启…";
          rerender();
        }).catch(function(e){
          state.notice = "重启失败：" + (e.message || e);
          restart.disabled = false; restart.textContent = "重启应用";
          rerender();
        });
      });
    });
  }
  root.appendChild(head);
  root.appendChild(buildBody(rerender));
  return root;
}

function buildBody(rerender){
  var body = el("div", "");
  body.className = "cxr-body";
  body.id = "cx-body";

  var list = el("div", "");
  list.className = "cxr-list";
  var pane = el("div", "");
  pane.className = "cxr-pane";

  renderList(list, rerender);
  if (state.mode === "add" || state.mode === "edit") renderForm(pane, rerender);
  else renderDetail(pane, rerender);

  if (state.notice) {
    var n = el("div", "", state.notice);
    n.className = "cxr-notice";
    pane.insertBefore(n, pane.firstChild);
  }

  body.appendChild(list);
  body.appendChild(pane);
  return body;
}

/* ── 开关 / 导航 ──────────────────────────── */
function removeViewDom(){
  if (!viewEl) return;
  try { viewEl.remove(); } catch(e){}
  viewEl = null;
  var b = document.getElementById("cx-rail-btn");
  if (b) { b.style.background = "transparent"; b.style.opacity = ".72"; }
}
function repaint(){
  if (!viewEl) return;
  var old = viewEl;
  viewEl = buildPage();
  try { old.replaceWith(viewEl); } catch(e){ try { old.remove(); } catch(_e){} document.body.appendChild(viewEl); }
}
function open(){
  if (viewEl) return;
  viewEl = buildPage();
  document.body.appendChild(viewEl);
  var b = document.getElementById("cx-rail-btn");
  if (b) { b.style.background = "rgba(127,127,127,.16)"; b.style.opacity = "1"; }
  // 打开时压一条 history，关闭时回退它；否则浏览器的返回键会直接跳过整个应用历史
  try { history.pushState({ cxRailView: 1 }, "", location.href); } catch(e){}
  // 官方模型清单以运行时 model/list 为准，安装目录里的 catalog 只作兜底
  Promise.all([apiGet(), apiModelInstructions()]).then(readNow).then(readOfficialModels).then(repaint);
}
function closeView(){
  if (!viewEl) return;
  var st = null;
  try { st = history.state; } catch(e){}
  removeViewDom();
  if (!st || !st.cxRailView) return;
  // 点的是应用自己的按钮/链接：它紧接着会导航，别让 back() 把这次跳转吃掉
  if (navPending) { try { history.replaceState(null, "", location.href); } catch(e){} return; }
  try { history.back(); } catch(e){}
}
function toggle(){ if (viewEl) closeView(); else open(); }

document.addEventListener("click", function(e){
  if (!viewEl) return;
  if (document.querySelector('[data-cx-modal="1"]')) return;   // 弹窗开着时不处理点外部
  var t = e.target;
  if (t && t.closest) {
    if (t.closest("#cx-rail-view")) return;
    if (t.closest("#cx-rail-btn")) return;
    navPending = Boolean(t.closest("button, a"));
  }
  closeView();
  navPending = false;
}, true);

// 浏览器返回：这条 history 已经弹出去了，只移除页面
window.addEventListener("popstate", function(){ removeViewDom(); });
document.addEventListener("keydown", function(e){
  if (e.key !== "Escape" && e.keyCode !== 27) return;
  if (!viewEl) return;
  // 弹窗开着时 Esc 归弹窗（等于取消），不能顺手把整页也关掉
  if (document.querySelector('[data-cx-modal="1"]')) return;
  e.stopPropagation(); closeView();
}, true);

var pending = null;
var mo = new MutationObserver(function(){
  if (pending) return;
  // 上游 DOM 变动很频繁：合并成一次重排，250ms 内最多量一次尺寸
  // 上游重渲染会把按钮所在的列表整体换掉：等到下一帧立刻补回，
  // 期间还要清掉 railItems 的尺寸缓存，否则会插进已经脱离文档的旧容器
  pending = requestAnimationFrame(function(){ pending = null; railItems(true); placeButton(); });
});
try { mo.observe(document.body, { childList: true, subtree: true }); } catch(e){}
window.addEventListener("resize", function(){ if (viewEl) { var l = railWidth(true), t = topBarHeight(); viewEl.style.left = l + "px"; viewEl.style.top = t + "px"; } });

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function(){ setTimeout(placeButton, 400); });
else setTimeout(placeButton, 400);
}catch(e){}})();
/* [CxRailEnd] */`;

if (!fs.existsSync(RENDERER)) {
  console.error(`   [x] 找不到 ${path.relative(ROOT, RENDERER)}，先跑 npm run sync`);
  process.exit(1);
}

let code = fs.readFileSync(RENDERER, "utf8");
const before = code;
const i = code.indexOf(MARK);
if (i >= 0) {
  // 只删自己这一段（旧版本没有结束标记 → 退到 CxPairRuntime 块或文件尾）
  const END = "/* [CxRailEnd] */";
    const rt = "/* [CxPairRuntime] v";
  let end = -1;
  const e = code.indexOf(END, i);
  if (e >= 0) end = e + END.length;
  else {
    const r = code.indexOf(rt, i);
    end = r > i ? r : code.length;
  }
  code = code.slice(0, i) + code.slice(end);
  code = code.replace(/\s*$/, "\n");
}
if (!REVERT) code = code.replace(/\s*$/, "\n") + RAIL_JS + "\n";

if (code === before && !REVERT) { console.log("   [ok] 已是最新"); process.exit(0); }

try {
  const acorn = require("acorn");
  acorn.parse(code, { ecmaVersion: "latest", sourceType: "module" });
} catch (e) {
  console.error(`   [x] 语法校验失败，未写盘: ${e.message}`);
  process.exit(1);
}

if (CHECK) { console.log(`   [check] 将写入 ${path.relative(ROOT, RENDERER)}（未写盘）`); process.exit(0); }

fs.writeFileSync(RENDERER, code, "utf8");
console.log(REVERT ? "   [ok] 侧栏按钮已移除" : "   [ok] 侧栏按钮已注入 [CxRail] v1（多供应商 · 可增删改）");

// 页面要 fetch http://127.0.0.1:8791，CSP 的 connect-src 必须放行；--revert 时再收回。
// 之前是手改 index.html，每次 sync 上游都会丢，这里补成正式补丁。
(function patchCsp() {
  const idx = path.join(path.dirname(path.dirname(RENDERER)), "index.html");
  if (!fs.existsSync(idx)) return;
  let html = fs.readFileSync(idx, "utf8");
  const OPEN = "wss://ws.chatgpt.com http://127.0.0.1:8791 http://localhost:8791;";
  if (REVERT) {
    if (!html.includes(OPEN)) return;
    fs.writeFileSync(idx, html.replace(OPEN, "wss://ws.chatgpt.com;"), "utf8");
    console.log("   [ok] CSP connect-src 已收回 127.0.0.1:8791");
    return;
  }
  if (html.includes(OPEN)) return;
  const NEEDLE = "wss://ws.chatgpt.com;";
  if (!html.includes(NEEDLE)) {
    console.log("   [!] CSP 未匹配（connect-src 形状变化），本地接口可能被拦");
    return;
  }
  fs.writeFileSync(idx, html.replace(NEEDLE, OPEN), "utf8");
  console.log("   [ok] CSP connect-src 已放行 127.0.0.1:8791");
})();
