#!/usr/bin/env node
/**
 * patch-model-provider-pair.js — v11
 *
 * ① 渲染层/主进程统一解码：任何请求里的 `xxx@provA`
 *    → model 改成 `xxx`，provider 改成 `provA`（只对 thread/start|resume|fork|startAeon 补 provider 字段）
 *    —— 关键是「发给 app-server 的名字必须是真模型名」，否则上游会报
 *       The supported API model names are ..., but you passed xxx@provA
 * ② 渲染层：选了模型就写一对 (model, model_provider)（config/batchWrite 拦截）
 * ③ 主进程：保留同样的解码作为兜底（渲染层没覆盖到的调用）
 *
 *   node scripts/patch-model-provider-pair.js [platform] [--check]
 */
const fs = require("fs");
const { parse } = require("acorn");
const { locateBundles, relPath } = require("./patch-util");

const MARKER_HELPER = "/* [CxPair] helper v11 */";
const MARKER_RPC = "/* [CxPair] rpc v11 */";
const MARKER_CAP = "/* [CxRpcCap] v1 */";
const MARKER_MAIN = "/* [CxPair] main v11 */";
const MARKER_PREWARM = "/* [CxPair] prewarm v11 */";

const OLD_HELPER_TAG = "/* [CxPair] helper";

/**
 * 统一解码函数（单行、无反斜杠，可直接内联进 bundle）
 *   (method, params) -> params'
 *   - params.model 或 params.config.model 命中 `<模型>@<供应商>` 时拆开
 *   - 仅 thread/start|resume|fork|startAeon 会附带 modelProvider / config.model_provider
 */
const NORM_FN = [
  'function(m,p){try{',
  'if(!p||typeof p!="object")return p;',
  'var mk=String(m==null?"":m);',
  'var only=mk=="thread/start"||mk=="thread/resume"||mk=="thread/fork"||mk=="thread/startAeon";',
  'var dec=function(v){var s=String(v==null?"":v),i=s.lastIndexOf("@");',
  'if(i<=0||i>=s.length-1)return null;var a=s.slice(i+1);',
  'if(!/^[A-Za-z0-9_-]+$/.test(a))return null;',
  'return {model:s.slice(0,i),provider:a};};',
  'var d=null,cfg=p.config;',
  'if(typeof p.model=="string")d=dec(p.model);',
  'if(!d&&cfg&&typeof cfg=="object"&&typeof cfg.model=="string")d=dec(cfg.model);',
  'if(!d)return p;',
  'var o={},k;for(k in p)if(Object.prototype.hasOwnProperty.call(p,k))o[k]=p[k];',
  'if(typeof p.model=="string")o.model=d.model;',
  'if(cfg&&typeof cfg=="object"){var c={};for(k in cfg)if(Object.prototype.hasOwnProperty.call(cfg,k))c[k]=cfg[k];',
  'if(typeof cfg.model=="string")c.model=d.model;',
  'if(only)c.model_provider=d.provider;o.config=c;}',
  'else if(only)o.config={model_provider:d.provider};',
  'if(only)o.modelProvider=d.provider;',
  'return o;',
  '}catch(_e){return p;}}',
].join("");

/** 安装包不得携带构建机的用户模型/供应商状态；真实数据由运行时 /providers 提供。 */
function packageModelMap() {
  console.log("   [map] 包内不烘焙用户模型映射（运行时从 /providers 加载）");
  return {};
}

function packageAllProviders() {
  console.log("   [providers] 包内仅保留 openai（运行时从 /providers 加载）");
  return ["openai"];
}

/** 单行 helper：路由表 + 模型映射 + 全量 provider + 解码函数 */
const HELPER = [
  MARKER_HELPER,
  'globalThis.__cxRoutes=globalThis.__cxRoutes||[["gpt-","openai"],["codex/","openai"]];',
  'globalThis.__cxModelMap=globalThis.__cxModelMap||' + JSON.stringify(packageModelMap()) + ';',
  'globalThis.__cxAllProviders=globalThis.__cxAllProviders||' + JSON.stringify(packageAllProviders()) + ';',
  'globalThis.__cxDecode=globalThis.__cxDecode||function(m){var s=String(m==null?"":m),i=s.lastIndexOf("@");',
  'if(i<=0||i>=s.length-1)return null;var a=s.slice(i+1);',
  'if(!/^[A-Za-z0-9_-]+$/.test(a))return null;return {model:s.slice(0,i),provider:a};};',
  'globalThis.__cxProviderFor=globalThis.__cxProviderFor||function(m){var d=globalThis.__cxDecode(m);if(d)return d.provider;',
  'var k=String(m==null?"":m),mm=globalThis.__cxModelMap||{};if(mm[k])return mm[k];',
  'var s=k.toLowerCase(),rs=globalThis.__cxRoutes||[];',
  'for(var i=0;i<rs.length;i++){var r=rs[i];if(Array.isArray(r)&&r.length>=2&&s.indexOf(String(r[0]).toLowerCase())===0)return String(r[1]);}',
  'return null;};',
  'globalThis.__cxNorm=globalThis.__cxNorm||' + NORM_FN + ';',
].join("");

/** config/batchWrite：写 model 时自动配对 model_provider */
const PAIR = [
  'if(e==="config/batchWrite"&&t&&Array.isArray(t.edits)){try{',
  'var m=t.edits.find(function(x){return x&&typeof x.keyPath==="string"&&(x.keyPath==="model"||x.keyPath.slice(-6)===".model")&&typeof x.value==="string";});',
  'if(m){',
  'var p=globalThis.__cxProviderFor?globalThis.__cxProviderFor(m.value):null;',
  'var has=t.edits.some(function(x){return x&&typeof x.keyPath==="string"&&(x.keyPath==="model_provider"||x.keyPath.slice(-14)===".model_provider");});',
  'if(p&&!has){var pre=m.keyPath==="model"?"":m.keyPath.slice(0,-5);',
  't=Object.assign({},t,{edits:[].concat(t.edits,[{keyPath:pre+"model_provider",value:p,mergeStrategy:"replace"}])});}',
  '}',
  '}catch(_e){}}',
].join("");

/** 渲染层统一收口：prewarm / sendRequest / extension 全都会落到这里 */
// 上游压缩后的变量名会变，只认「},i=null){」这个收尾，并要求前面出现过排队逻辑，避免误伤
const SINK_TAIL = "},i=null){";
const SINK_GUARD = "queuedRequests";
const SINK_MARK = "/* [CxPair] norm v11 */";
const SINK_OLD_RE = /\},i=null\)\{\/\* \[CxPair\] norm v11 \*\/try\{t=globalThis\.__cxNorm\(e,t\)\}catch\(_e\)\{\}/;

const HEAD = "async sendRequest(e,t,n){";
const ANCHOR = "if(this.dispatchMessage==null)throw Error(`AppServerRequestClient is missing a message dispatcher`);";

const RPC_BODY =
  MARKER_RPC +
  MARKER_CAP + "try{globalThis.__cxRpc=this}catch(_e){}" +
  PAIR +
  "try{t=globalThis.__cxNorm(e,t)}catch(_e){}";

// ── 运行时从 providers.json 权威重建映射和供应商列表 ───────────────
const RUNTIME_MARK = "/* [CxPairRuntime] v3 */";
const RUNTIME_JS = RUNTIME_MARK + `(function(){try{
if(window.__cxPairRuntime)return; window.__cxPairRuntime=1;
var API="http://127.0.0.1:8791/providers";
function apply(j){
  try{
    // providers 缺失也视为“当前没有第三方供应商”，必须清掉旧快照，不能沿用包内/上次状态。
    var order=Array.isArray(j&&j.providers)?j.providers.slice():[];
    var en=String((j&&j.enabled)||"");
    order.sort(function(a,b){return (String(a.id)===en?0:1)-(String(b.id)===en?0:1);});
    // 模型→供应商完全以当前 providers.json 为准；不再保留无人占用的历史映射。
    var m={};
    order.forEach(function(p){
      (p.models||[]).forEach(function(x){
        var mid=(typeof x==="string")?x:(x&&x.id);
        if(!mid)return;
        mid=String(mid);
        if(!m[mid]) m[mid]=String(p.id);
      });
    });
    globalThis.__cxModelMap=m;
    // provider 列表同样完全替换；只保留官方 openai 和当前 providers.json 中的 id。
    var seen={openai:1}, out=["openai"];
    order.forEach(function(p){ var id=String(p&&p.id||""); if(id&&!seen[id]){seen[id]=1;out.push(id);} });
    globalThis.__cxAllProviders=out;
    console.info("[CxPair] 已从 providers.json 权威同步 "+Object.keys(m).length+" 条模型映射 / "+out.length+" 个 provider");
  }catch(e){}
}
function pull(){ try{ fetch(API,{cache:"no-store"}).then(function(r){return r.json()}).then(apply).catch(function(){}); }catch(e){} }
pull(); setTimeout(pull,1500); setTimeout(pull,5000); setInterval(pull,15000);
window.addEventListener("focus",pull);
document.addEventListener("visibilitychange",function(){ if(!document.hidden) pull(); });
// 页面保存/删除供应商后立刻同步，不用等 15s 轮询
globalThis.__cxSyncProviders=pull;
window.addEventListener("cx-providers-updated",function(){ try{ pull(); }catch(e){} });
}catch(e){}})();
/* [CxPairRuntimeEnd] */`;

function injectRuntimeMap(code) {
  // 兼容清理 v1/v2 等历史版本，确保重复打包不会叠加 runtime 块。
  const RUNTIME_BLOCK_RE = /\/\* \[CxPairRuntime\] v\d+ \*\/[\s\S]*?\/\* \[CxPairRuntimeEnd\] \*\//g;
  code = code.replace(RUNTIME_BLOCK_RE, "");
  return code.replace(/\s*$/, "\n") + RUNTIME_JS + "\n";
}

/**
 * helper 行注入（整行重写，幂等）
 * 旧版本注入的行都以 `/* [CxPair] helper` 开头，先全部删掉再插新行
 */
function injectHelper(code) {
  const nl = code.indexOf("\n");
  if (nl < 0 || !code.startsWith("const __vite__mapDeps=")) return { code, layout: true };
  const head = code.slice(0, nl + 1);
  const rest = code
    .slice(nl + 1)
    .split("\n")
    .filter((l) => l.indexOf(OLD_HELPER_TAG) < 0)
    .join("\n");
  return { code: head + "\n" + HELPER + "\n" + rest, layout: false };
}

/** 渲染层：在 enqueueRequest（唯一出口）上解码 */
function patchSink(code) {
  code = code.replace(SINK_OLD_RE, "},i=null){");      // 先剥掉旧注入，保证幂等
  let from = 0;
  for (;;) {
    const i = code.indexOf(SINK_TAIL, from);
    if (i < 0) return { code, hit: false };
    const ahead = code.slice(i, i + 2000);
    if (ahead.includes(SINK_GUARD)) {
      const at = i + SINK_TAIL.length;
      const ins = SINK_MARK + "try{t=globalThis.__cxNorm(e,t)}catch(_e){}";
      return { code: code.slice(0, at) + ins + code.slice(at), hit: true };
    }
    from = i + SINK_TAIL.length;
  }
}

/** 渲染层：sendRequest 头部整段重写（幂等） */
function patchRenderer(code) {
  // 上游可能先出现别的 sendRequest（如 fetch 客户端），所以先定位锚点，再往前找最近的函数头
  const a = code.indexOf(ANCHOR);
  const h = a >= 0 ? code.lastIndexOf(HEAD, a) : -1;
  if (h < 0 || a < 0 || a - h > 8000) return { code, hit: false, layout: true };
  let out = code.slice(0, h) + HEAD + RPC_BODY + ANCHOR + code.slice(a + ANCHOR.length);

  // 归档/最近会话列表：modelProviders:null 在 app-server 侧等于「只看当前 provider」
  // → 换成运行时权威列表，这样当前已配置的第三方会话也能出现在列表里
  const nullCount = (out.match(/modelProviders:null/g) || []).length;
  if (nullCount) {
    out = out.split("modelProviders:null").join("modelProviders:globalThis.__cxAllProviders||null");
    console.log(`   [ok] modelProviders:null → 全量列表（${nullCount} 处）`);
  }
  return { code: out, hit: true, layout: false };
}

/**
 * 历史注入的清理正则：旧写法（方法内的局部 var __cxNorm）和新写法（globalThis.__cxNorm）都能剥掉。
 * 这样脚本可以重复执行，也能把旧版本注入的 bug 真正修掉，而不是看到标记就跳过。
 */
const MAIN_INJECT_RE = /\/\* \[CxPair\] main v\d+ \*\/[\s\S]{0,5000}?try\{t=(?:globalThis\.)?__cxNorm\(e,t\)\}catch\(_e\)\{\}/g;
const PREWARM_INJECT_RE = /\/\* \[CxPair\] prewarm v\d+ \*\/[\s\S]{0,5000}?var __cxP=(?:globalThis\.)?__cxNorm\("thread\/start",e\);if\(__cxP!==e\)e=__cxP;/g;
/** 主进程：sendRequest / prewarmThreadStart 接入统一规范化（幂等，可重复执行） */
function patchMain(code) {
  let out = code;
  let hits = 0;
  let normOk = false;

  // 先剥掉历史注入：旧写法把 __cxNorm 定义成方法内的局部变量，
  // prewarmThreadStart 是另一个方法，根本看不到它 → 运行期直接 ReferenceError
  out = out.replace(MAIN_INJECT_RE, "");
  out = out.replace(PREWARM_INJECT_RE, "");

  const HEAD = "async sendRequest(e,t,n){";
  const at = out.indexOf(HEAD);
  if (at >= 0) {
    const ins = at + HEAD.length;
    // 统一挂到 globalThis：sendRequest 和 prewarmThreadStart 是两个方法，局部变量互相看不见
    const body = "globalThis.__cxNorm=globalThis.__cxNorm||" + NORM_FN + ";try{t=globalThis.__cxNorm(e,t)}catch(_e){}";
    const end = out.indexOf("return await this.send(this.createRequest(", ins);
    const isOld = end > 0 && end - ins < 8000;
    const isNew = out.startsWith("this.assertActive();", ins);
    if (isOld || isNew) {
      // 只做插入，不替换上游原有方法体
      const anchor = isNew ? ins + "this.assertActive();".length : ins;
      out = out.slice(0, anchor) + MARKER_MAIN + body + out.slice(anchor);
      hits++;
      normOk = true;
    }
  }

  const at2 = out.indexOf("async prewarmThreadStart(e,t){");
  if (at2 >= 0) {
    const ins2 = at2 + "async prewarmThreadStart(e,t){".length;
    const end2 = out.indexOf("return await this.send(this.createRequest(", ins2);
    if (end2 > 0 && end2 - ins2 < 8000) {
      const body2 = "globalThis.__cxNorm=globalThis.__cxNorm||" + NORM_FN + ';var __cxP=globalThis.__cxNorm("thread/start",e);if(__cxP!==e)e=__cxP;';
      out = out.slice(0, ins2) + MARKER_PREWARM + body2 + out.slice(ins2);
      hits++;
    }
  }
  // Windows 上带固定 GUID 的托盘项要求有效的 AppUserModelID / 包身份：本包是从 MSIX 解出来的
  // 裸 exe（日志里 failureReason=no-package-identity），Shell_NotifyIcon 会静默丢弃该图标，
  // 表现为「进程正常但没有托盘图标」，注册表 NotifyIconSettings 里也查不到任何登记项。
  const TRAY_GUID_CALL = "new O.Tray(r.defaultIcon,process.platform===`win32`&&O.app.isPackaged?RSt(t):void 0)";
  if (out.includes(TRAY_GUID_CALL)) {
    out = out.split(TRAY_GUID_CALL).join("new O.Tray(r.defaultIcon)");
    console.log("   [ok] 托盘去掉固定 GUID（裸 exe 无包身份，GUID 托盘项会被系统丢弃）");
  } else if (out.includes("new O.Tray(r.defaultIcon)")) {
    console.log("   [ok] 托盘已无固定 GUID（保持）");
  } else {
    console.log("   [warn] 未找到托盘 GUID 调用点（上游可能已改写法）");
  }

  // prewarm 只是顺带；sendRequest 的 norm 才是必须的，没打上要报错而不是静默通过
  return { code: out, hit: normOk, prewarm: hits > (normOk ? 1 : 0) };
}

// ── 启动守卫：打进主进程最前面，随应用启动自动执行 ──────────────────
const MARKER_BOOT_INLINE = "/* [CxBootInline] v2 */";
/** 把 scripts/boot.js（启动守卫源码）内联进主进程（不再依赖 ~/.codex 下的外置文件） */
function buildInlineBoot() {
  const srcPath = require("path").join(__dirname, "boot.js");   // 启动守卫源码就在 scripts/
  let src = fs.readFileSync(srcPath, "utf8");
  src = src.replace(/^\s*\/\*\*[\s\S]*?\*\/\s*/, "");                 // 去掉文件头注释
  src = src.replace(/module\.exports\s*=\s*\{[\s\S]*?\};?\s*$/, "");    // 去掉导出
  return MARKER_BOOT_INLINE + "(function(){try{\n" + src + "\nrun();\n}catch(_e){}})();\n";
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((a) => ["mac-arm64", "mac-x64", "win"].includes(a));
  let total = 0;
  let failed = false;

  const targets = [
    { list: locateBundles({ dir: "assets", pattern: /^app-initial-.*\.js$/, platform }), kind: "renderer", type: "module" },
    { list: locateBundles({ dir: "build", pattern: /^main-.*\.js$/, platform }), kind: "main", type: "script" },
  ];

  for (const t of targets) {
    for (const b of t.list) {
      const src = fs.readFileSync(b.path, "utf8");
      console.log(`\n-- [${b.platform}] ${relPath(b.path)} (${t.kind})`);
      let code = src;
      let hits = 0;
      if (t.kind === "renderer") {
        const hh = injectHelper(code);
        if (hh.layout) { console.error("   [x] helper 布局变化"); failed = true; continue; }
        code = hh.code; hits++;
        const r = patchRenderer(code);
        if (r.layout) { console.error("   [x] sendRequest 锚点未命中"); failed = true; continue; }
        code = r.code; hits++;
        const sk = patchSink(code);
        if (sk.hit) { code = sk.code; hits++; console.log("   [ok] enqueueRequest 出口已接入解码"); }
        else console.log("   [!] enqueueRequest 锚点未命中（sendRequest 仍覆盖大部分路径）");
        console.log("   [ok] 解码 + 配对已注入渲染层");
        code = injectRuntimeMap(code); hits++;
        console.log("   [ok] 运行时模型映射同步已注入");
      } else {
        const r = patchMain(code);
        if (!r.hit) { console.error("   [x] 主进程锚点未命中"); failed = true; continue; }
        code = r.code; hits++;
        console.log("   [ok] 主进程解码已注入（sendRequest" + (r.prewarm ? " + prewarm" : "") + "）");
        // 去掉上一次的内联块（从标记到固定尾巴），这样 boot.js 改动后重建会生效
        // 固定结尾是 }})(); 三个括号（早前写成 }}) 会漏匹配）
        const inlineTail = "\nrun();\n}catch(_e){}})();\n";
        for (let guard = 0; guard < 10; guard++) {
          if (!code.replace(/^\s+/, "").startsWith(MARKER_BOOT_INLINE)) break;
          const at = code.indexOf(MARKER_BOOT_INLINE);
          const endIdx = code.indexOf(inlineTail, at + MARKER_BOOT_INLINE.length);
          if (endIdx < 0) break;
          code = code.slice(endIdx + inlineTail.length);
        }
        code = buildInlineBoot() + code;
        hits++;
        console.log("   [ok] 启动守卫已内联进主进程");
      }
      if (!hits) { console.log("   [ok] 已是最新"); continue; }
      if (isCheck) { console.log(`   [?] 将改 ${hits} 处`); total += hits; continue; }
      try {
        parse(code, { ecmaVersion: "latest", sourceType: t.type });
      } catch (e) {
        console.error(`   [x] 语法校验失败，未写盘: ${e.message}`);
        failed = true;
        continue;
      }
      fs.writeFileSync(b.path, code, "utf8");
      console.log(`   [ok] patched ${hits} site(s)`);
      total += hits;
    }
  }
  console.log(`\n== Total: ${total} site(s) ==`);
  if (failed) process.exit(1);
}

main();
