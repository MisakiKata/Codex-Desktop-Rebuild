/**
 * revert-cx-pair.js — 撤销 patch-model-provider-pair.js 的全部注入
 *
 *   node scripts/revert-cx-pair.js           # 实际撤销
 *   node scripts/revert-cx-pair.js --check   # 只列出会改什么，不写盘
 *
 * 覆盖：
 *   渲染层  sendRequest 头、helper、modelProviders 放宽、norm 出口、运行时映射块、rpc 实例捕获
 *   主进程  内联启动守卫 [CxBootInline]、sendRequest/prewarm 注入
 */
const fs = require("fs");
const path = require("path");

const CHECK = process.argv.includes("--check");
const ROOT = path.join(__dirname, "..");

const { locateBundles } = require("./patch-util");
const PLATFORM = process.argv.slice(2).find((a) => ["mac-arm64", "mac-x64", "win"].includes(a));
const rHit = locateBundles({ dir: "assets", pattern: /^app-initial-.*\.js$/, platform: PLATFORM })[0];
const mHit = locateBundles({ dir: "build", pattern: /^main-.*\.js$/, platform: PLATFORM })[0];
if (!rHit || !mHit) {
  console.error("[x] 找不到 bundle（app-initial-*.js / main-*.js），请先 npm run sync");
  process.exit(1);
}
const RENDERER = rHit.path;
const MAIN = mHit.path;

function stripInlineBoot(code) {
  const MARK = "/* [CxBootInline] v2 */";
  const tail = "\nrun();\n}catch(_e){}})();\n";
  let n = 0;
  for (let i = 0; i < 10; i++) {
    if (!code.replace(/^\s+/, "").startsWith(MARK)) break;
    const at = code.indexOf(MARK);
    const end = code.indexOf(tail, at + MARK.length);
    if (end < 0) break;
    code = code.slice(end + tail.length);
    n++;
  }
  return { code, n };
}

function revertRenderer() {
  let s = fs.readFileSync(RENDERER, "utf8");
  const before = s;
  const log = [];

  // 1) modelProviders 放宽
  const widened = (s.match(/modelProviders:globalThis\.__cxAllProviders\|\|null/g) || []).length;
  if (widened) {
    s = s.split("modelProviders:globalThis.__cxAllProviders||null").join("modelProviders:null");
    s = s.replace(/globalThis\.__cxAllProviders=globalThis\.__cxAllProviders\|\|\[[^\]]*\];?/g, "");
    log.push(`modelProviders 放宽 ×${widened}`);
  }

  // 2) store / rpc 实例捕获
  for (const frag of [
    "try{globalThis.__cxThreadStore=this}catch(_e){}",
    "try{globalThis.__cxRpc=this}catch(_e){}",
  ]) {
    if (s.includes(frag)) {
      s = s.split(frag).join("");
      log.push(frag.slice(0, 30) + "…");
    }
  }

  // 3) CxPair：sendRequest 头 + helper
  const HEAD = "async sendRequest(e,t,n){";
  const ANCHOR = "if(this.dispatchMessage==null)throw Error(`AppServerRequestClient is missing a message dispatcher`);";
  const h = s.indexOf(HEAD);
  const a = h >= 0 ? s.indexOf(ANCHOR, h) : -1;
  if (h >= 0 && a >= 0 && a - h < 4000) {
    s = s.slice(0, h) + HEAD + ANCHOR + s.slice(a + ANCHOR.length);
    log.push("CxPair sendRequest 头");
  }
  // helper 是单行注入（标记带版本号），按行删
  const hs = s.indexOf("/* [CxPair] helper");
  if (hs >= 0) {
    const begin = s.lastIndexOf("\n", hs) + 1;
    const end = s.indexOf("\n", hs);
    if (end > hs) {
      s = s.slice(0, begin) + s.slice(end + 1);
      log.push("CxPair helper");
    }
  }

  // enqueueRequest 出口的解码
  const normRe = /\/\* \[CxPair\] norm v\d+ \*\/try\{t=globalThis\.__cxNorm\(e,t\)\}catch\(_e\)\{\}/g;
  if (normRe.test(s)) {
    s = s.replace(normRe, "");
    log.push("CxPair norm（enqueueRequest）");
  }

  // 末尾的运行时模型映射同步块（标记带版本号）
  const rtMatch = /\/\* \[CxPairRuntime\] v\d+ \*\//.exec(s);
  const rt = rtMatch ? rtMatch.index : -1;
  if (rt >= 0) {
    s = s.slice(0, rt).replace(/\s*$/, "\n");
    log.push("CxPairRuntime");
  }

  return { file: RENDERER, before, after: s, log };
}

function revertMain() {
  let s = fs.readFileSync(MAIN, "utf8");
  const before = s;
  const log = [];

  const { code, n } = stripInlineBoot(s);
  if (n) {
    s = code;
    log.push(`内联启动守卫 ×${n}`);
  }

  for (const [PREFIX, HEAD2, CALL] of [
    ["/* [CxPair] main v", "async sendRequest(e,t,n){", "return await this.send(this.createRequest("],
    ["/* [CxPair] prewarm v", "async prewarmThreadStart(e,t){", "return await this.send("],
  ]) {
    const MARK = PREFIX;
    const mi = s.indexOf(MARK);
    if (mi >= 0) {
      const hi = s.lastIndexOf(HEAD2, mi);
      const ci = s.indexOf(CALL, mi);
      if (hi >= 0 && ci >= 0) {
        s = s.slice(0, hi) + HEAD2 + s.slice(ci);
        log.push(MARK.replace(/[/\s*]/g, ""));
      }
    }
  }
  return { file: MAIN, before, after: s, log };
}
let changed = 0;
for (const r of [revertRenderer(), revertMain()]) {
  const name = path.relative(ROOT, r.file);
  if (r.after === r.before) {
    console.log(`  ${name}: 无需撤销`);
    continue;
  }
  console.log(`  ${name}: 撤销 ${r.log.join("、")}`);
  if (!CHECK) {
    if (/\.js$/.test(r.file)) {
      const acorn = require("acorn");
      try {
        acorn.parse(r.after, {
          ecmaVersion: "latest",
          sourceType: /app-initial/.test(r.file) ? "module" : "script",
        });
      } catch (e) {
        console.error(`  [x] ${name} 撤销后语法不通过，跳过写入：${e.message}`);
        continue;
      }
    }
    fs.writeFileSync(r.file, r.after, "utf8");
  }
  changed++;
}
console.log(CHECK ? `\n[check] 将修改 ${changed} 个文件（未写盘）` : `\n[done] 已撤销 ${changed} 个文件；重新打补丁：npm run patch:win`);
