#!/usr/bin/env node
/**
 * Run all patch scripts in sequence.
 *
 * Usage:
 *   node scripts/patch-all.js              # Patch every platform found in src/
 *   node scripts/patch-all.js mac-arm64    # Patch macOS arm64 only
 *   node scripts/patch-all.js mac-x64      # Patch macOS x64 only
 *   node scripts/patch-all.js win          # Patch win only
 *   node scripts/patch-all.js --check      # Dry-run all
 */
const { execFileSync } = require("child_process");
const path = require("path");

const PATCHES = [
  // Must run early: the app shows a blocking "Update required" overlay when the
  // Statsig appSunset gate (2929582856) is on. Without this the build cannot start.
  "patch-sunset.js",
  // Also must run early: injects proxy config into the Electron entry point,
  // which must happen before app.whenReady() or Chromium ignores the switches.
  "patch-proxy.js",
  // Removed 2026-12-26: patch-i18n.js（上游 26.1218 已无 enable_i18n 门控，语言设置原生可用）
  "patch-devtools.js",
  "patch-plugin-auth.js",
  "patch-updater.js",
  // Removed 2026-12-26: patch-websearch-mcp.js（26.1218 门控已移到主进程，脚本自动跳过、当前不生效）
  // Removed 2026-12-26: patch-model-provider-pair.js（官方「模型提供商与网关」接管 provider；
  //   其 boot 内联与桌宠额度钩子迁到 patch-boot.js，旧的 @供应商解码/自动配对已去掉）
  // 启动守卫内联 + 主进程桌宠额度钩子（顺带清掉历史 [CxPair] 注入）
  "patch-boot.js",
  // Electron 侧遥测端点拦截（[analytics] enabled=false 时生效，配合 boot.js 的拦截器）
  "patch-telemetry.js",
  // 桌面宠物：把本地素材的白龙嵌进渲染层（纯 DOM，素材走本地接口 /pet/*）
  "patch-pet-overlay.js",
  // Removed 2026-12-26: patch-rail-button.js（自建「多供应商」侧栏页）
  // 改用官方设置「模型提供商与网关」；脚本归档在 backup/removed-2026-12-26/
  // Removed — see README:
  //   patch-copyright.js      cosmetic only (About dialog text); keeping upstream
  //   patch-fast-mode.js      upstream dropped the auth gate; fast_mode now only
  //                           feeds the profile "Insights" usage panel
  //   patch-archive-delete.js superseded by the official delete-thread-dialog
];

const PLATFORMS = ["mac-arm64", "mac-x64", "win"];

function main() {
  const args = process.argv.slice(2);
  const positional = args.filter((a) => !a.startsWith("--"));
  if (positional.length > 1) {
    console.error(`[x] expected at most one platform, got: ${positional.join(" ")}`);
    process.exit(2);
  }
  const platform = positional[0];
  if (platform && !PLATFORMS.includes(platform)) {
    console.error(`[x] unknown platform "${platform}" (expected: ${PLATFORMS.join(", ")})`);
    process.exit(2);
  }
  const extra = args.filter((a) => a.startsWith("--"));
  const passArgs = [...(platform ? [platform] : []), ...extra];

  let failed = 0;

  for (const script of PATCHES) {
    const scriptPath = path.join(__dirname, script);
    const label = script.replace(".js", "");
    console.log(`\n== ${label} ==`);

    try {
      execFileSync("node", [scriptPath, ...passArgs], { stdio: "inherit" });
    } catch (e) {
      console.error(`[x] ${label} failed (exit ${e.status})`);
      failed++;
    }
  }

  console.log(`\n== Summary: ${PATCHES.length - failed}/${PATCHES.length} succeeded ==`);
  if (failed > 0) process.exit(1);
}

main();
