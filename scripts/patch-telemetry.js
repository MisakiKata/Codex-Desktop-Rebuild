#!/usr/bin/env node
/**
 * patch-telemetry.js — 把 Electron 侧遥测域名纳入 ApplicationNetwork 的拦截范围
 *
 * 背景：Codex Desktop 除了 Rust `codex.exe` 的 `[analytics] enabled=false` 之外，
 * Electron/Chromium 进程里还有 Statsig / Sentry / Datadog / `/wham/analytics-events` 等
 * 上报通道，其中一部分没有单独的 config.toml 开关（或未完全遵循 analytics 配置）。
 *
 * 实际运行开关在 `scripts/boot.js`：启动时解析 config.toml 的 `[analytics] enabled`，
 * 若为 false 则设置 `globalThis.__cxTelemetryBlocked(url)`；这里只在主进程
 * `ApplicationNetwork` 的 `allows()` / `allowsPreauthStatsigRequest()` 前面加一个检查。
 * 所有 Chromium 会话（主进程、渲染层、webview 分区、preauth Statsig 分区）的请求
 * 都会经过这两个判定，因此无需改动渲染层 bundle。
 *
 * 放行：Statsig `ab.chatgpt.com/v1/initialize`（功能门控/实验配置，属于配置拉取而非
 * 事件上报）、模型/业务请求、本地 127.0.0.1:8791。
 * 拦截：analytics-events 路径、v1/rgstr、ces/v1/rgstr、v1/sdk_exception、
 *       telemetry/intake、statsc/flush、Sentry、Datadog、statsigapi.net。
 *
 *   node scripts/patch-telemetry.js [platform] [--check]
 */
const fs = require("fs");
const path = require("path");
const { parse } = require("acorn");
const { findChunks, relPath } = require("./patch-util");

const MARK = "/* [CxTelemetryOff] v1 */";
const NEEDLE = "allows(e){let t=URL.parse";

const ANCHOR_ALLOWS =
  'allows(e){let t=URL.parse("string"==typeof e?e:e.href);return!this.disposed&&null!=t&&(';
const REPL_ALLOWS =
  'allows(e){let t=URL.parse("string"==typeof e?e:e.href);' +
  "if(globalThis.__cxTelemetryBlocked&&globalThis.__cxTelemetryBlocked(t?t.href:String(e)))return!1;" +
  MARK +
  "return!this.disposed&&null!=t&&(";

const ANCHOR_PREAUTH =
  'allowsPreauthStatsigRequest(e,t){if("failed"===this.state.kind||!eE.$(e,t))return!1;';
const REPL_PREAUTH =
  "allowsPreauthStatsigRequest(e,t){" +
  "if(globalThis.__cxTelemetryBlocked&&globalThis.__cxTelemetryBlocked(e))return!1;" +
  MARK +
  'if("failed"===this.state.kind||!eE.$(e,t))return!1;';

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((a) => ["mac-arm64", "mac-x64", "win"].includes(a));

  const chunks = findChunks({ dir: "build", needles: [NEEDLE], platform });
  if (!chunks.length) {
    console.log("[skip] ApplicationNetwork bundle not found (nothing to patch)");
    return;
  }

  let total = 0;
  let failed = false;

  for (const b of chunks) {
    const src = fs.readFileSync(b.path, "utf8");
    console.log(`\n-- [${b.platform}] ${relPath(b.path)}`);

    if (!src.includes(ANCHOR_ALLOWS) || !src.includes(ANCHOR_PREAUTH)) {
      // 已打过补丁时锚点会变，只要标记和调用都在就视为完成
      if (src.includes(MARK) && src.includes("globalThis.__cxTelemetryBlocked")) {
        console.log("   [ok] 已注入遥测拦截检查");
        continue;
      }
      console.error("   [x] 未找到 ApplicationNetwork 锚点（上游结构可能已变）");
      failed = true;
      continue;
    }

    if (isCheck) {
      console.log("   [?] 将给 ApplicationNetwork 前置遥测端点拦截");
      total++;
      continue;
    }

    let code = src;
    code = code.replace(ANCHOR_ALLOWS, REPL_ALLOWS);
    code = code.replace(ANCHOR_PREAUTH, REPL_PREAUTH);

    try {
      parse(code, { ecmaVersion: "latest", sourceType: "script" });
    } catch (e) {
      console.error(`   [x] 语法校验失败，未写盘: ${e.message}`);
      failed = true;
      continue;
    }

    fs.writeFileSync(b.path, code, "utf8");
    total++;
    console.log("   [ok] 已注入遥测拦截检查（仅 [analytics] enabled=false 时生效）");
  }

  console.log(`\n== Total: ${total} bundle(s) updated ==`);
  if (failed) process.exit(1);
}

main();
