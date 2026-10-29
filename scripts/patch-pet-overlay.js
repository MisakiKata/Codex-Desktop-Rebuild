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
 * 与 [CxRail] 一样按文件头标记幂等；重复执行会先剥旧块再注入。
 */
const fs = require("fs");
const path = require("path");
const { locateBundles } = require("./patch-util");

const MARK = "/* [CxPet] v1 */";
const CHECK = process.argv.includes("--check");
const REVERT = process.argv.includes("--revert");
const PLATFORM = process.argv.slice(2).find((a) => ["mac-arm64", "mac-x64", "win"].includes(a));

const hit = locateBundles({ dir: "assets", pattern: /^app-initial-.*\.js$/, platform: PLATFORM })[0];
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
  code = code.replace(/\s*$/, "\n");
}

if (REVERT) {
  if (CHECK) { console.log("   [check] 将移除桌宠注入（未写盘）"); process.exit(0); }
  fs.writeFileSync(RENDERER, code, "utf8");
  console.log("   [ok] 桌宠已移除");
  process.exit(0);
}

if (code.includes(MARK)) { console.log("   [ok] 桌宠已注入"); process.exit(0); }

code = code.replace(/\s*$/, "\n") + "\n" + MARK + payload + "\n";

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

fs.writeFileSync(RENDERER, code, "utf8");
console.log("   [ok] 桌宠已注入 [CxPet] v1（本地素材，可拖拽/点击互动）");
