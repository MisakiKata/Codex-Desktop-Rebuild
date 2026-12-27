#!/usr/bin/env node
/**
 * patch-boot.js — 启动守卫内联 + 主进程桌宠额度钩子（并从产物里清掉历史 pair 注入）
 *
 * 2026-12-26：原 `patch-model-provider-pair.js` 已归档移除（官方「模型提供商与网关」接管
 * provider 切换，`@供应商` 解码/配对不再需要）。但它里面两件仍被依赖的事挪到这里：
 *   ① 把 `scripts/boot.js` 整段内联进主进程入口（`package.json` 的 main）——
 *      启动时做密钥注入（providers.json → env_key 环境变量）、提示词路径修复、
 *      起 127.0.0.1:8791 本地接口（桌宠素材/状态 `/pet/*`、`/providers`）。
 *   ② 桌宠额度：主进程截获 `account/rateLimits/read` 响应 POST `/pet/quota`
 *      （`__cxPetTap` 包住 sendRequest 返回的 Promise；首次任意请求 2.5s 后补查一次）。
 *
 * 同时幂等清理历史版本注入的 `[CxPair]` 系列标记（helper / rpc / Runtime / main /
 * main ext / prewarm），避免旧包源码里的配对与解码残留。
 *
 *   node scripts/patch-boot.js [platform] [--check]
 */
const fs = require("fs");
const path = require("path");
const { parse } = require("acorn");
const { findChunks, mainEntry, relPath } = require("./patch-util");

const MARKER_BOOT_INLINE = "/* [CxBootInline] v2 */";

// ── 清理历史 pair 注入 ──────────────────────────────────────────────
const PAIR_RENDERER_CLEAN = [
  // helper 行（整行注入）
  [/\/\* \[CxPair\] helper v\d+ \*\/[^\n]*\n?/g, ""],
  // rpc 块：标记 → cap → 实例捕获 → norm 调用（可选跟随旧的 PAIR 配对段）
  [
    /\/\* \[CxPair\] rpc v\d+ \*\/[\s\S]{0,400}?try\{t=globalThis\.__cxNorm\(e,t\)\}catch\(_e\)\{\}(?:if\(e==="config\/batchWrite"[\s\S]{0,900}?\}\}catch\(_e\)\{\})?/g,
    "",
  ],
  // 运行时模型映射同步块
  [/\/\* \[CxPairRuntime\] v\d+ \*\/[\s\S]*?\/\* \[CxPairRuntimeEnd\] \*\/\n?/g, ""],
  // 更早版本的残留
  [/globalThis\.__cxAllProviders=globalThis\.__cxAllProviders\|\|\[[^\]]*\];?/g, ""],
  [
    /\/\* \[CxPair\] norm v\d+ \*\/try\{t=globalThis\.__cxNorm\(e,t\)\}catch\(_e\)\{\}/g,
    "",
  ],
];

const PAIR_MAIN_CLEAN = [
  // 主进程 sendRequest 注入段（带 end 标记）
  [/\/\* \[CxPair\] main v\d+ \*\/[\s\S]{0,9000}?\/\* \[CxPair\] main end \*\//g, ""],
  // sendAppServerExtensionRequest 注入段（带 end 标记）
  [/\/\* \[CxPair\] main ext v\d+ \*\/[\s\S]{0,9000}?\/\* \[CxPair\] main end \*\//g, ""],
  // prewarm 注入段
  [/\/\* \[CxPair\] prewarm v\d+ \*\/[\s\S]{0,2000}?if\(__cxP!==e\)e=__cxP;/g, ""],
  // 旧格式（没有 end 标记，只到 norm 调用为止）
  [
    /\/\* \[CxPair\] main v\d+ \*\/(?:(?!\/\* \[CxPair\] main end \*\/)[\s\S]){0,5000}?try\{t=(?:globalThis\.)?__cxNorm\(e,t\)\}catch\(_e\)\{\}/g,
    "",
  ],
];

function stripLegacyPair(code, kind) {
  let out = code;
  const rules = kind === "renderer" ? PAIR_RENDERER_CLEAN : PAIR_MAIN_CLEAN;
  for (const [re, rep] of rules) out = out.replace(re, rep);
  if (kind === "renderer") {
    out = out.split("modelProviders:globalThis.__cxAllProviders||null").join("modelProviders:null");
  }
  return out;
}

// ── 启动守卫内联 ──────────────────────────────────────────────────
function buildInlineBoot() {
  const srcPath = path.join(__dirname, "boot.js");
  let src = fs.readFileSync(srcPath, "utf8");
  src = src.replace(/^\s*\/\*\*[\s\S]*?\*\/\s*/, ""); // 去掉文件头注释
  src = src.replace(/module\.exports\s*=\s*\{[\s\S]*?\};?\s*$/, ""); // 去掉导出
  return MARKER_BOOT_INLINE + "(function(){try{\n" + src + "\nrun();\n}catch(_e){}})();\n";
}

// ── 桌宠额度：__cxPetTap 钩子 ──────────────────────────────────────
function buildQuotaKick(cond, pv) {
  return (
    `var __cxQ=globalThis.__cxPetTap?globalThis.__cxPetTap(e.toString(),${pv}):${pv};` +
    `try{if(e.toString()!=="account/rateLimits/read"&&!globalThis.__cxQuotaKick){globalThis.__cxQuotaKick=1;var __cxRaw=this,__cxTries=0;` +
    `var __cxPull=function(){try{__cxRaw.sendRequest("account/rateLimits/read",{}).then(function(r){` +
    `if(r&&r.rateLimits){globalThis.__cxQuotaReady=1;try{if(globalThis.__cxPetTap)globalThis.__cxPetTap("account/rateLimits/read",Promise.resolve(r))}catch(_e){}` +
    `try{require("fs").appendFileSync(require("os").tmpdir()+"/cx-boot.log",new Date().toISOString()+" quota kick ok\\n")}catch(_e){}` +
    `}else{try{require("fs").appendFileSync(require("os").tmpdir()+"/cx-boot.log",new Date().toISOString()+" quota kick empty: "+JSON.stringify(r)+"\\n")}catch(_e){}}` +
    `}).catch(function(err){try{require("fs").appendFileSync(require("os").tmpdir()+"/cx-boot.log",new Date().toISOString()+" quota kick err: "+String(err&&err.message||err)+"\\n")}catch(_e){}})}catch(_e){}};` +
    `setTimeout(function(){__cxPull();if(!globalThis.__cxQuotaReady){var __cxT=setInterval(function(){__cxTries++;__cxPull();if(globalThis.__cxQuotaReady||__cxTries>=12)clearInterval(__cxT)},15000);try{__cxT.unref()}catch(_e){}}},2500)}}catch(_e){}` +
    `return ${cond}?__cxQ.finally(()=>{this.timedRequests--}):__cxQ}`
  );
}

function injectPetTap(code) {
  let out = code;
  let hit = false;

  // ① 上层 sendRequest：把返回 Promise 外包一层（已注入过的文件跳过）
  if (out.indexOf("__cxPetTap") < 0) {
    // app-server-host：return await this.send(this.createRequest(...), ...)
    const retIdx = out.indexOf("return await this.send(this.createRequest(");
    if (retIdx > 0) {
      const exprStart = retIdx + "return await ".length;
      let j = exprStart, depth = 0, seen = false;
      for (; j < out.length; j++) {
        const c = out[j];
        if (c === "(") { depth++; seen = true; }
        else if (c === ")") { depth--; if (seen && depth === 0) { j++; break; } }
      }
      if (j > exprStart && depth === 0) {
        const expr = out.slice(exprStart, j);
        out =
          out.slice(0, retIdx) +
          "return await (globalThis.__cxPetTap?globalThis.__cxPetTap(e," + expr + "):" + expr + ")" +
          out.slice(j);
        hit = true;
      }
    }
    // early-bootstrap：return X.parse(e),this.#ee.sendRequest(e,t,r)}
    const before = out;
    out = out.replace(
      /return ([A-Za-z_$][\w$]*\.parse\(e\)),this\.(#[A-Za-z_$][\w$]*)\.sendRequest\(e,t,r\)\}/,
      "return $1,globalThis.__cxPetTap?globalThis.__cxPetTap(e,this.$2.sendRequest(e,t,r)):this.$2.sendRequest(e,t,r)}"
    );
    if (out !== before) hit = true;
  }

  // ② 底层 JSON-RPC 客户端（真实发送全部请求）：同址挂捕获 + 首次请求后主动补查（带重试）
  if (
    out.includes("__cxQuotaKick=1;var __cxRaw=this;") &&
    !out.includes("__cxQuotaReady")
  ) {
    // 升级旧版一次性补发（2.5s 单次、失败被吞且永不重试）
    const upgradeRe =
      /var __cxQ=globalThis\.__cxPetTap\?globalThis\.__cxPetTap\(e\.toString\(\),[\s\S]*?\?__cxQ\.finally\(\(\)=>\{this\.timedRequests--\}\):__cxQ\}/;
    const um = upgradeRe.exec(out);
    if (um) {
      const cond = /return ([A-Za-z_$][\w$]*)\?__cxQ\.finally/.exec(um[0])[1];
      out = out.slice(0, um.index) + buildQuotaKick(cond, "s") + out.slice(um.index + um[0].length);
      hit = true;
    }
  }
  if (
    out.indexOf("__cxPetTap") < 0 &&
    out.includes("this.pendingRequests.set(n,{options:r,method:e.toString(),resolve:")
  ) {
    const rawRe =
      /return ([A-Za-z_$][\w$]*)\?([A-Za-z_$][\w$]*)\.finally\(\(\)=>\{this\.timedRequests--\}\):([A-Za-z_$][\w$]*)\}/;
    const mm = rawRe.exec(out);
    if (mm) {
      const cond = mm[1], pv = mm[2];
      const retNew = buildQuotaKick(cond, pv);
      out = out.slice(0, mm.index) + retNew + out.slice(mm.index + mm[0].length);
      hit = true;
    }
  }
  return { code: out, hit };
}

// ── 模型服务热重启钩子 ─────────────────────────────────────────────
// 官方「切换供应商 → 重启 ChatGPT」是只重启 codex app-server 子进程（窗口和页面不重载）：
//   appServerLifecycle.restart(hostId, {intent:"restart"})
//     → 连接注册表 connections.getConnection(hostId)
//     → 连接对象 restart({intent:"restart"})：stopProcess() 后重新 spawn codex app-server
// 启动守卫（boot.js，主进程内）改完 config.toml 的 model_instructions_file 后，
// 通过这里暴露的两个全局拿到连接并调用同一个 restart()，实现提示词切换热重启。
const RESTART_HOOK_MARK_1 = "__cxLastAppServerConn=this";
const RESTART_HOOK_MARK_2 = "__cxConnRegistry=this";

function injectAppServerHooks(code) {
  let out = code;
  let hit = false;

  // 切换供应商 / 重启用之前：先按 config.toml 新的 model_provider 同步 model_catalog_json 并重新注入密钥
  // （boot.js 暴露 globalThis.__cxSyncCatalogBeforeRestart，同步执行，早于真正的 stopProcess/spawn）
  if (out.indexOf("__cxSyncCatalogBeforeRestart") < 0) {
    const needle =
      "async restart({intent:e,expectedSshGeneration:t,killCodexProcess:r=!1,remoteControlEnabled:n}){";
    const idx = out.indexOf(needle);
    if (idx >= 0) {
      const at = idx + needle.length;
      out = out.slice(0, at) +
        "try{globalThis.__cxSyncCatalogBeforeRestart&&globalThis.__cxSyncCatalogBeforeRestart()}catch(_e){}" +
        out.slice(at);
      hit = true;
    }
  }

  // app-server-host：每次 spawn codex.exe 时读取 ~/.codex/cx-provider-env.json（boot.js applyProviderKeys 写入的
  // 最新密钥快照），合并到子进程 env。连接对象里的 env 是应用启动时快照的，运行中新保存/清除的密钥必须靠这里
  // 在每次 spawn 前重新合并才对下一次热重启生效。
  if (out.indexOf("__cxProviderEnvRefresh") < 0) {
    const envRe = /(features\.windows_sandbox_service=true"\]:\[\]\],env:)([A-Za-z_$][\w$]*)(,cwd:)/;
    const em = envRe.exec(out);
    if (em) {
      const v = em[2];
      const merge =
        "(function(){var __o={};try{for(var __k in " + v + ")__o[__k]=" + v + "[__k];}catch(_e){}try{" +
        "var __fs=process.getBuiltinModule?process.getBuiltinModule(\"fs\"):require(\"fs\");" +
        "var __p=(process.env.USERPROFILE||process.env.HOME||\"\")+\"/.codex/cx-provider-env.json\";" +
        "var __j=JSON.parse(__fs.readFileSync(__p,\"utf8\"))||{};" +
        "var __m=__j.managed||[];for(var __i=0;__i<__m.length;__i++){try{delete __o[__m[__i]];}catch(_e){}}" +
        "var __e=__j.env||{};for(var __n in __e){if(Object.prototype.hasOwnProperty.call(__e,__n)&&__e[__n])__o[__n]=String(__e[__n]);}" +
        "}catch(_e){}/*__cxProviderEnvRefresh*/return __o})()";
      out = out.slice(0, em.index + em[1].length) + merge + em[3] + out.slice(em.index + em[0].length);
      hit = true;
    }
  }

  // 官方「切换提供商」只走 config/value/write（setDefaultModelProvider），不经过 restart()：
  // 写成功后在 main 进程里立刻按新的 model_provider 切换 model_catalog_json，等官方“重启 ChatGPT”生效。
  if (out.indexOf("__cxSyncAfterProviderSwitch") < 0) {
    const m = /setDefaultModelProvider\(e,t\)\{return async function\(e,t,r\)\{[\s\S]{0,400}?return e\.sendRequest\("config\/value\/write",\{keyPath:"model_provider",value:t,mergeStrategy:"replace",filePath:r\.filePath,expectedVersion:r\.expectedVersion\}\)\}\(this\.#[A-Za-z_$][\w$]*(?:\(\))?,e,t\)\}/.exec(out);
    if (m) {
      const rep = m[0]
        .replace('return e.sendRequest("config/value/write",{keyPath:"model_provider",value:t,mergeStrategy:"replace",filePath:r.filePath,expectedVersion:r.expectedVersion})',
          'const __cxW=await e.sendRequest("config/value/write",{keyPath:"model_provider",value:t,mergeStrategy:"replace",filePath:r.filePath,expectedVersion:r.expectedVersion});try{globalThis.__cxSyncCatalogBeforeRestart&&globalThis.__cxSyncCatalogBeforeRestart()}catch(_e){}/*__cxSyncAfterProviderSwitch*/return __cxW');
      if (rep !== m[0]) {
        out = out.slice(0, m.index) + rep + out.slice(m.index + m[0].length);
        hit = true;
      }
    }
  }

  // app-server-host：连接对象的 restart() 被调用时记下 this（已有连接实例）
  if (out.indexOf(RESTART_HOOK_MARK_1) < 0) {
    const needle =
      "async restart({intent:e,expectedSshGeneration:t,killCodexProcess:r=!1,remoteControlEnabled:n}){";
    const idx = out.indexOf(needle);
    if (idx >= 0) {
      const at = idx + needle.length;
      out = out.slice(0, at) + "try{globalThis." + RESTART_HOOK_MARK_1 + "}catch(_e){}" + out.slice(at);
      hit = true;
    }
  }

  // early-bootstrap：连接注册表 getConnection() 必然在启动时调用，记下注册表（getConnection("local")）
  if (out.indexOf(RESTART_HOOK_MARK_2) < 0) {
    const needle = "getConnection(e){let t=this.getMaybeConnection(e);";
    const idx = out.indexOf(needle);
    if (idx >= 0) {
      const at = idx + "getConnection(e){".length;
      out = out.slice(0, at) + "try{globalThis." + RESTART_HOOK_MARK_2 + "}catch(_e){}" + out.slice(at);
      hit = true;
    }
  }
  return { code: out, hit };
}

// ── 托盘（Tray）API 修复 ─────────────────────────────────────────────
// 上游托盘控制器 eJC 调用了 Electron Tray 上并不存在的 this.tray.whenReady() / this.tray.isReady()：
//   waitForReady() 抛 TypeError 被 catch → 返回 false → tg() 把刚 new 出来的 Tray 直接 destroy()
//   （托盘图标闪一下就被销毁）；eJD 恒 false → canHideLastWindowToTray() 恒 false。
// 结果：关闭主窗口时不会 `e.preventDefault(); hide()` 到托盘，而是真关窗；window-all-closed
//       在 win32 直接 return 不 quit → 进程留在后台，但窗口和托盘图标都没了。
// 修复（两处，均幂等）：
//   1) isReady()/waitForReady() 改用真实存在的 tray.isDestroyed()；
//   2) 去掉 new Tray(icon, guid) 的第二个参数。上游在 win32 打包态给 Tray 传硬编码 GUID
//      (eJk[flavor].trayGuid)，Windows 10 上该 GUID 若在 Explorer 托盘缓存里残留/异常，
//      Shell_NotifyIcon(NIF_GUID) 会返回 E_FAIL (0x80004005)，图标永远注册不上，但 JS 侧
//      Tray 对象仍存在、isDestroyed() 为 false —— 只修 ready 判断仍看不到图标。
//      不传 GUID 时 Electron 回退到默认身份（隐藏宿主窗口 + uID），实测可正常显示。
const TRAY_FIX_MARK = "/*[CxTrayFix]*/";
function fixTrayApi(code) {
  let out = code;
  let hit = false;
  const reps = [
    [
      "isReady(){return this.tray.isReady()}",
      "isReady(){return!this.tray.isDestroyed()}" + TRAY_FIX_MARK,
    ],
    [
      "waitForReady(){try{return await this.tray.whenReady(),!0}catch{return!1}}",
      "waitForReady(){return!this.tray.isDestroyed()}" + TRAY_FIX_MARK,
    ],
    [
      'new tT.Tray(r.defaultIcon,"win32"===process.platform&&tT.app.isPackaged?eJk[t]?.trayGuid:void 0)',
      "new tT.Tray(r.defaultIcon)" + TRAY_FIX_MARK,
    ],
  ];
  for (const [before, after] of reps) {
    if (out.indexOf(before) >= 0) {
      out = out.replace(before, after);
      hit = true;
    }
  }
  return { code: out, hit };
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((a) => ["mac-arm64", "mac-x64", "win"].includes(a));
  let total = 0;
  let failed = false;

  const dedupe = (arr) => {
    const seen = new Set();
    return arr.filter((b) => (seen.has(b.path) ? false : (seen.add(b.path), true)));
  };

  // 渲染层：清理历史 pair 注入（helper / rpc / runtime map）
  const rendererList = findChunks({
    dir: "assets",
    needles: ["[CxPair]", "[CxRpcCap]", "[CxPairRuntime]"],
    platform,
  });
  for (const b of rendererList) {
    const src = fs.readFileSync(b.path, "utf8");
    const next = stripLegacyPair(src, "renderer");
    if (next === src) {
      console.log(`\n-- [${b.platform}] ${relPath(b.path)} (renderer)\n   [ok] 无历史 pair 注入`);
      continue;
    }
    if (isCheck) {
      console.log(`\n-- [${b.platform}] ${relPath(b.path)} (renderer)\n   [?] 将清理历史 pair 注入`);
      total++;
      continue;
    }
    try {
      parse(next, { ecmaVersion: "latest", sourceType: "module" });
    } catch (e) {
      console.error(`\n-- [${b.platform}] ${relPath(b.path)} (renderer)\n   [x] 语法校验失败，未写盘: ${e.message}`);
      failed = true;
      continue;
    }
    fs.writeFileSync(b.path, next, "utf8");
    total++;
    console.log(`\n-- [${b.platform}] ${relPath(b.path)} (renderer)\n   [ok] 已清理历史 pair 注入`);
  }

  // 主进程：清历史 pair 注入 + 注入桌宠额度钩子 + 模型服务热重启钩子
  const mainList = dedupe([
    ...findChunks({ dir: "build", needles: ["[CxPair]", "[CxPairRuntime]"], platform }),
    ...findChunks({
      dir: "build",
      needles: [
        "prewarmThreadStart",
        "this.pendingRequests.set(n,{options:r,method:e.toString(),resolve:",
        "async restart({intent:e,expectedSshGeneration:t,killCodexProcess:r=!1,remoteControlEnabled:n}){",
        "getConnection(e){let t=this.getMaybeConnection(e);",
        "setDefaultModelProvider",
      ],
      platform,
    }),
  ]);
  for (const b of mainList) {
    const src = fs.readFileSync(b.path, "utf8");
    const stripped = stripLegacyPair(src, "main");
    const tap = injectPetTap(stripped);
    const rk = injectAppServerHooks(tap.code);
    const tray = fixTrayApi(rk.code);
    const code = tray.code;
    if (code === src) {
      console.log(`\n-- [${b.platform}] ${relPath(b.path)} (main)\n   [ok] 无变化`);
      continue;
    }
    const changes = [];
    if (stripped !== src) changes.push("历史 pair 注入清理");
    if (tap.hit) changes.push("桌宠额度钩子");
    if (rk.hit) changes.push("模型服务热重启钩子");
    if (tray.hit) changes.push("托盘 API 修复");
    if (isCheck) {
      console.log(`\n-- [${b.platform}] ${relPath(b.path)} (main)\n   [?] 将修改: ${changes.join("、") || "内容"}`);
      total++;
      continue;
    }
    try {
      parse(code, { ecmaVersion: "latest", sourceType: "script" });
    } catch (e) {
      console.error(`\n-- [${b.platform}] ${relPath(b.path)} (main)\n   [x] 语法校验失败，未写盘: ${e.message}`);
      failed = true;
      continue;
    }
    fs.writeFileSync(b.path, code, "utf8");
    total++;
    console.log(`\n-- [${b.platform}] ${relPath(b.path)} (main)\n   [ok] 已更新: ${changes.join("、") || "内容"}`);
  }

  // 入口：内联 / 更新启动守卫（boot.js 改动后重跑即替换）
  for (const b of mainEntry({ platform })) {
    const src = fs.readFileSync(b.path, "utf8");
    console.log(`\n-- [${b.platform}] ${relPath(b.path)} (boot)`);
    let code = src;
    const inlineTail = "\nrun();\n}catch(_e){}})();\n";
    for (let guard = 0; guard < 10; guard++) {
      if (!code.replace(/^\s+/, "").startsWith(MARKER_BOOT_INLINE)) break;
      const at = code.indexOf(MARKER_BOOT_INLINE);
      const endIdx = code.indexOf(inlineTail, at + MARKER_BOOT_INLINE.length);
      if (endIdx < 0) break;
      code = code.slice(endIdx + inlineTail.length);
    }
    const next = buildInlineBoot() + code;
    if (next === src) {
      console.log("   [ok] 启动守卫已存在");
      continue;
    }
    if (isCheck) {
      console.log("   [?] 将内联启动守卫");
      total++;
      continue;
    }
    try {
      parse(next, { ecmaVersion: "latest", sourceType: "script" });
    } catch (e) {
      console.error(`   [x] 语法校验失败，未写盘: ${e.message}`);
      failed = true;
      continue;
    }
    fs.writeFileSync(b.path, next, "utf8");
    total++;
    console.log("   [ok] 启动守卫已内联进入口");
  }

  console.log(`\n== Total: ${total} site(s) ==`);
  if (failed) process.exit(1);
}

main();
