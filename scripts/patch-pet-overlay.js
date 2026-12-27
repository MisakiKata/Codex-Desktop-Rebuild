/**
 * patch-pet-overlay.js — 把白龙桌宠（本地素材）嵌进 Codex 渲染层
 *
 *   node scripts/patch-pet-overlay.js [win]            # 注入
 *   node scripts/patch-pet-overlay.js [win] --check    # 只看会改什么
 *   node scripts/patch-pet-overlay.js [win] --revert   # 移除
 *
 * 做法：纯 DOM 注入（不改 React 树），逻辑在 scripts/pet-client.js。
 * 素材：<CODEX_HOME>/pet-assets/manifest.json + 图片/动画，由启动守卫的本地接口
 *       GET /pet/manifest、GET /pet/asset?f=... 提供（渲染层用 fetch → blob 播）。
 * 按文件头标记幂等；重复执行会先剥旧块再注入。
 * 同时负责在 index.html 的 CSP connect-src 放行本地接口 127.0.0.1:8791（桌宠素材/状态 fetch 用）。
 */
const fs = require("fs");
const path = require("path");
const { locateBundles, lastEntryChunk } = require("./patch-util");

const MARK = "/* [CxPet] v1 */";
const CHECK = process.argv.includes("--check");
const REVERT = process.argv.includes("--revert");
const PLATFORM = process.argv.slice(2).find((a) => ["mac-arm64", "mac-x64", "win"].includes(a));

// 26.1021: app-initial-*.js；26.1103+: index.html 的最后一个入口 chunk（无 app-initial）
const hit =
  lastEntryChunk({ platform: PLATFORM }) ||
  locateBundles({ dir: "assets", pattern: /^app-initial-.*\.js$/, platform: PLATFORM })[0];
if (!hit) {
  console.error("[x] 找不到 renderer bundle（webview/assets/app-initial-*.js），先 npm run sync");
  process.exit(1);
}
const RENDERER = hit.path;

const payload = fs.readFileSync(path.join(__dirname, "pet-client.js"), "utf8").trimEnd();

let code = fs.readFileSync(RENDERER, "utf8");

// 先剥掉旧块（标记 → 下一个标记前的空行）
const start = code.indexOf(MARK);
if (start >= 0) {
  const nextMark = code.indexOf("\n/* [", start + MARK.length);
  const end = nextMark > 0 ? nextMark + 1 : code.length;
  code = code.slice(0, start) + code.slice(end);
}

// 页面要 fetch http://127.0.0.1:8791/pet/*，CSP 的 connect-src 必须放行本地接口。
function patchCsp() {
  const idx = path.join(path.dirname(path.dirname(RENDERER)), "index.html");
  if (!fs.existsSync(idx)) return;
  let html = fs.readFileSync(idx, "utf8");
  const OPEN = "wss://ws.chatgpt.com http://127.0.0.1:8791 http://localhost:8791;";
  if (REVERT) {
    if (!html.includes(OPEN)) return;
    if (!CHECK) fs.writeFileSync(idx, html.replace(OPEN, "wss://ws.chatgpt.com;"), "utf8");
    console.log("   [ok] CSP connect-src 已收回 127.0.0.1:8791");
    return;
  }
  if (html.includes(OPEN)) return;
  const NEEDLE = "wss://ws.chatgpt.com;";
  if (!html.includes(NEEDLE)) {
    console.log("   [!] CSP 未匹配（connect-src 形状变化），本地接口可能被拦");
    return;
  }
  if (!CHECK) fs.writeFileSync(idx, html.replace(NEEDLE, OPEN), "utf8");
  console.log("   [ok] CSP connect-src 已放行 127.0.0.1:8791");
}

if (REVERT) {
  if (CHECK) { console.log("   [check] 将移除桌宠注入（未写盘）"); process.exit(0); }
  fs.writeFileSync(RENDERER, code, "utf8");
  patchCsp();
  console.log("   [ok] 桌宠已移除");
  process.exit(0);
}

if (code.includes(MARK)) {
  patchCsp();
  console.log("   [ok] 桌宠已注入");
  process.exit(0);
}

code = code.replace(/\s*$/, "") + "\n" + MARK + payload + "\n";

// 统一接缝：追加块之前只保留一个换行，避免每轮累积空行。
code = code.replace(/\n[ \t]*\n+(?=\/\* \[Cx(?:Rail|Pet)\])/g, "\n");

if (CHECK) {
  console.log(`   [check] 将注入桌宠（${(payload.length / 1024).toFixed(1)} KB，未写盘）`);
  process.exit(0);
}

try {
  const acorn = require("acorn");
  acorn.parse(code, { ecmaVersion: "latest", sourceType: "module" });
} catch (e) {
  console.error(`   [x] 语法校验失败，未写盘: ${e.message}`);
  process.exit(1);
}

if (!CHECK) {
  fs.writeFileSync(RENDERER, code, "utf8");
  patchCsp();
}
console.log("   [ok] 桌宠已注入 [CxPet] v1（本地素材，可拖拽/点击互动）");
