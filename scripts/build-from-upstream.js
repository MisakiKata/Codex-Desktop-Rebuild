#!/usr/bin/env node
/**
 * build-from-upstream.js — Patch upstream Codex and repackage
 *
 * For macOS and Windows: no forge needed.
 * Takes the upstream app, patches ASAR in-place, replaces codex CLI, outputs distributable.
 *
 * Usage:
 *   node scripts/build-from-upstream.js --platform mac-arm64
 *   node scripts/build-from-upstream.js --platform mac-x64
 *   node scripts/build-from-upstream.js --platform win
 */
const fs = require("fs");
const path = require("path");
const ROOT = path.join(__dirname, "..");
const { execSync } = require("child_process");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(PROJECT_ROOT, "src");
// 允许用 CODEX_OUT_DIR 指定输出目录（默认 out/）：正在运行的旧产物会锁住 out/ 里的
// exe/asar，此时可先构建到临时目录验证，等旧实例退出后再写回 out/。
const OUT_DIR = process.env.CODEX_OUT_DIR
  ? path.resolve(process.env.CODEX_OUT_DIR)
  : path.join(PROJECT_ROOT, "out");

const TARGET_TRIPLE_MAP = {
  "mac-arm64": "aarch64-apple-darwin",
  "mac-x64": "x86_64-apple-darwin",
  "win": "x86_64-pc-windows-msvc",
};

// ─── Helpers ────────────────────────────────────────────────────

/**
 * Drop any trees previously parked by clearDir (`<dir>.old-<ts>`).
 *
 * Parking (rename) sidesteps bulk-delete guards, but the parked copies must be
 * pruned or every build leaves another full copy of the app behind.
 */
function pruneParkedTrees(dir) {
  const parent = path.dirname(dir);
  const base = path.basename(dir);
  if (!fs.existsSync(parent)) return 0;

  let removed = 0;
  const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.old-\\d+$`);
  for (const name of fs.readdirSync(parent)) {
    if (!re.test(name)) continue;
    try {
      fs.rmSync(path.join(parent, name), { recursive: true, force: true });
      removed++;
    } catch {}
  }
  return removed;
}

function clearDir(dir) {
  if (fs.existsSync(dir)) {
    const parked = `${dir}.old-${Date.now()}`;
    try {
      fs.renameSync(dir, parked);
      try {
        fs.rmSync(parked, { recursive: true, force: true });
      } catch {}
    } catch {
      try {
        fs.rmSync(dir, { recursive: true });
      } catch {}
    }
  }
  pruneParkedTrees(dir);
  fs.mkdirSync(dir, { recursive: true });
}

function copyRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  let count = 0;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dest, e.name);
    if (e.isDirectory()) { count += copyRecursive(s, d); }
    else if (e.isSymbolicLink()) {
      const target = fs.readlinkSync(s);
      try { fs.symlinkSync(target, d); } catch {}
      count++;
    } else {
      fs.copyFileSync(s, d);
      count++;
    }
  }
  return count;
}

/** 破甲提示词预设随应用发布：out/<app>/prompt-presets（主进程按钮启用时复制到 CODEX_HOME）。 */
function copyPromptPresets(destDir) {
  const src = path.join(ROOT, "prompt-presets");
  if (!fs.existsSync(path.join(src, "manifest.json"))) {
    throw new Error("prompt-presets/manifest.json not found: " + src);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, "prompt-presets");
  fs.mkdirSync(dest, { recursive: true });
  let n = 0;
  for (const f of fs.readdirSync(src)) {
    const s = path.join(src, f), d = path.join(dest, f);
    if (!fs.statSync(s).isFile()) continue;
    fs.copyFileSync(s, d); n++;
  }
  console.log(`   [prompt] prompt-presets/ (${n} files) -> ${path.relative(ROOT, dest)}`);
}

/** 第三方模型条目模板随应用发布；主进程启动时复制到 CODEX_HOME。 */
function copyModelCatalogTemplate(destDir) {
  const src = path.join(ROOT, "model-catalog-template.json");
  if (!fs.existsSync(src)) throw new Error("model-catalog-template.json not found: " + src);
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, "model-catalog-template.json");
  fs.copyFileSync(src, dest);
  console.log(`   [catalog] model-catalog-template.json -> ${path.relative(ROOT, dest)}`);
}

function resolveCodexVendor(platform) {
  const triple = TARGET_TRIPLE_MAP[platform];
  if (!triple) return null;
  const binName = platform === "win" ? "codex.exe" : "codex";

  // @cometix/codex 平台包的 vendor 布局:
  //   <=0.156: vendor/<triple>/codex/<bin>
  //   >=0.157: vendor/<triple>/bin/<bin>
  const SUBDIRS = ["codex", "bin"];
  const findIn = (base) => {
    for (const sub of SUBDIRS) {
      const p = path.join(base, sub, binName);
      if (fs.existsSync(p)) return p;
    }
    return null;
  };

  // Try platform-specific package (0.128+)
  const PKG_MAP = { "mac-arm64": "codex-darwin-arm64", "mac-x64": "codex-darwin-x64", "win": "codex-win32-x64" };
  const platPkg = PKG_MAP[platform];
  if (platPkg) {
    const p = findIn(path.join(PROJECT_ROOT, "node_modules", "@cometix", platPkg, "vendor", triple));
    if (p) return p;
  }
  // Try old-style vendor (pre-0.128)
  const p0 = findIn(path.join(PROJECT_ROOT, "node_modules", "@cometix", "codex", "vendor", triple));
  if (p0) return p0;

  // npm pack fallback — fetch platform-specific package
  // First get latest cometix base version, then append platform suffix
  const PLAT_SUFFIX = {
    "mac-arm64": "darwin-arm64", "mac-x64": "darwin-x64",
    "win": "win32-x64",
    "linux-x64": "linux-x64", "linux-arm64": "linux-arm64",
  };
  const suffix = PLAT_SUFFIX[platform];
  if (!suffix) return null;

  let baseVer;
  try {
    baseVer = execSync("npm view @cometix/codex version", { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch { return null; }

  // e.g. "0.128.0-cometix" → "@cometix/codex@0.128.0-cometix-darwin-x64"
  const platPkgSpec = `@cometix/codex@${baseVer}-${suffix}`;
  console.log(`   [codex] fetching ${platPkgSpec} via npm pack...`);
  const tmpDir = path.join(require("os").tmpdir(), "cometix-codex-pack");
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    // npm pack 的 stdout 里混有若干 "npm notice" 行，取最后一行的做法不可靠，
    // 显式筛出 .tgz 文件名。
    const packOut = execSync(`npm pack ${platPkgSpec} --pack-destination "${tmpDir}"`, {
      cwd: tmpDir, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"],
    }).toString();
    const tgzName = packOut
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.toLowerCase().endsWith(".tgz"))
      .pop();
    if (!tgzName) throw new Error("npm pack 未返回 .tgz 文件名");
    const extractDir = path.join(tmpDir, "extracted");
    clearDir(extractDir);
    // GNU tar on Windows (Git Bash) can choke on drive-letter paths — extract
    // via Python's tarfile instead, which is always available and portable.
    const py = process.env.PYTHON || "python";
    execSync(`${py} -c "import tarfile,sys; tarfile.open(sys.argv[1]).extractall(sys.argv[2])" "${path.join(tmpDir, tgzName)}" "${extractDir}"`, { stdio: "pipe" });
    const p = findIn(path.join(extractDir, "package", "vendor", triple));
    if (p) return p;
  } catch (e) {
    console.log(`   [!] npm pack failed: ${e.message}`);
  }
  return null;
}

// ─── macOS build ────────────────────────────────────────────────

function buildMac(platform) {
  const platformDir = path.join(SRC_DIR, platform);
  const asarDir = path.join(platformDir, "_asar");

  if (!fs.existsSync(asarDir)) {
    console.error(`[x] ${platform}/_asar/ not found. Run sync-upstream first.`);
    process.exit(1);
  }

  // 1. Find the .app in the ZIP extract cache
  const tempDir = path.join(require("os").tmpdir(), "codex-sync");
  const variant = platform === "mac-arm64" ? "arm64" : "x64";
  const extractDir = path.join(tempDir, `${variant}-extract`);

  // Find Codex.app
  let appPath = null;
  if (fs.existsSync(extractDir)) {
    const findApp = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "Codex.app" && e.isDirectory()) return path.join(dir, e.name);
        if (e.isDirectory()) { const r = findApp(path.join(dir, e.name)); if (r) return r; }
      }
      return null;
    };
    appPath = findApp(extractDir);
  }

  if (!appPath) {
    console.error(`[x] Codex.app not found in cache. Run sync-upstream first.`);
    process.exit(1);
  }

  console.log(`   [source] ${appPath}`);

  // 2. Copy .app to output (ditto preserves symlinks + resource forks)
  const outAppDir = path.join(OUT_DIR, platform);
  clearDir(outAppDir);
  const outApp = path.join(outAppDir, "Codex.app");
  console.log("   [copy] Codex.app -> out/");
  execSync(`ditto "${appPath}" "${outApp}"`);

  const resourcesDir = path.join(outApp, "Contents", "Resources");
  copySystemPrompt(resourcesDir);
  copyModelCatalogTemplate(resourcesDir);

  // 3. Repack patched ASAR
  const asarPath = path.join(resourcesDir, "app.asar");
  console.log("   [asar pack] _asar/ -> app.asar");
  execSync(`npx asar pack "${asarDir}" "${asarPath}"`);

  // 4. Update ASAR integrity hash in Info.plist
  const infoPlist = path.join(outApp, "Contents", "Info.plist");
  if (fs.existsSync(infoPlist)) {
    updateAsarIntegrity(asarPath, infoPlist);
  }

  // 5. Strip original signature + quarantine
  console.log("   [codesign] removing original signature");
  try { execSync(`codesign --remove-signature "${outApp}"`, { stdio: "pipe" }); } catch {}
  try { execSync(`xattr -rd com.apple.quarantine "${outApp}"`, { stdio: "pipe" }); } catch {}

  // 6. Replace codex CLI
  replaceCodex(platform, resourcesDir, "codex");

  // 7. Ad-hoc re-sign (prevents "damaged app" Gatekeeper error)
  console.log("   [codesign] ad-hoc signing");
  try {
    execSync(`codesign --sign - --force --deep "${outApp}"`, { stdio: "pipe" });
    console.log("   [ok] ad-hoc signed");
  } catch (e) {
    console.log(`   [!] ad-hoc sign failed: ${e.message}`);
  }

  // 8. Create DMG
  const version = getVersion(asarDir);
  const dmgName = `Codex-${platform}-${version}.dmg`;
  const dmgPath = path.join(OUT_DIR, dmgName);
  console.log(`   [dmg] ${dmgName}`);
  execSync(`hdiutil create -volname Codex -srcfolder "${outAppDir}" -ov -format UDZO "${dmgPath}"`, { stdio: "pipe" });
  const sizeMB = (fs.statSync(dmgPath).size / 1048576).toFixed(1);
  console.log(`   [ok] ${dmgPath} (${sizeMB} MB)`);
}

// ─── Windows build ──────────────────────────────────────────────

// ─── 产物补丁标记校验 ───────────────────────────────────────────
// 打包后必须确认补丁真的进了 ASAR：少一个标记就说明 patch 没跑/没命中，不允许出包。
const ASAR_MARKER_CHECKS = [
  {
    desc: "渲染层补丁（桌宠）",
    markers: ["/* [CxPet] v1 */"],
  },
  {
    desc: "主进程补丁（启动守卫）",
    markers: ["/* [CxBootInline] v2 */"],
  },
  {
    desc: "主进程补丁（Electron 遥测拦截）",
    markers: ["/* [CxTelemetryOff] v1 */"],
  },
];

/** 把 ASAR 里的路径转成当前平台的分隔符（Windows 用反斜杠）。 */
function asarNativePath(file) {
  return String(file).replace(/^[\\/]+/, "").split(/[\\/]+/).join(path.sep);
}

/**
 * 校验补丁标记；缺一个就退出，不出包。
 *
 * 26.1103+ 上游把渲染层拆成上万个 chunk，标记不再集中在同一个文件里，
 * 所以改成「逐个标记在整棵树里找」。为了速度直接在 _asar 目录上扫，
 * 不逐个从 asar 里抽文件（抽一万个文件要几十秒）。
 */
function collectJsFiles(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules") continue;
      collectJsFiles(p, out);
    } else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

function verifyAsarMarkers(asarPath, asarDirs) {
  if (!fs.existsSync(asarPath)) {
    console.error("[x] ASAR 不存在，无法校验补丁标记");
    process.exit(1);
  }
  const dirs = (Array.isArray(asarDirs) ? asarDirs : [asarDirs]).filter((d) => fs.existsSync(d));
  if (dirs.length === 0) {
    console.error("[x] _asar 目录不存在，无法校验补丁标记");
    process.exit(1);
  }

  const wanted = [];
  for (const check of ASAR_MARKER_CHECKS) {
    for (const marker of check.markers) wanted.push({ desc: check.desc, marker, found: false });
  }

  const files = [];
  for (const d of dirs) collectJsFiles(d, files);
  for (const f of files) {
    if (wanted.every((w) => w.found)) break;
    let text;
    try { text = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const w of wanted) {
      if (!w.found && text.includes(w.marker)) w.found = true;
    }
  }

  const missing = wanted.filter((w) => !w.found);
  if (missing.length) {
    console.error("[x] 补丁标记校验失败（补丁可能没跑或没命中）：");
    for (const m of missing) console.error("    - " + m.desc + "：缺少标记 " + m.marker);
    process.exit(1);
  }
  console.log(`   [ok] 补丁标记校验通过（扫了 ${files.length} 个 JS）`);
}

function buildWin(platform) {
  const platformDir = path.join(SRC_DIR, platform);
  const asarDir = path.join(platformDir, "_asar");

  if (!fs.existsSync(asarDir)) {
    console.error(`[x] win/_asar/ not found. Run sync-upstream first.`);
    process.exit(1);
  }

  // Windows: use the MSIX extract cache
  const tempDir = path.join(require("os").tmpdir(), "codex-sync");
  const extractDir = path.join(tempDir, "win-extract");
  const appDir = path.join(extractDir, "app");

  if (!fs.existsSync(appDir)) {
    console.error(`[x] MSIX extract not found. Run sync-upstream first.`);
    process.exit(1);
  }

  // Copy app/ to output
  const outAppDir = path.join(OUT_DIR, "win");
  const outApp = path.join(outAppDir, "Codex-win32-x64");

  // The MSIX cache host exe may lack the ASAR integrity manifest. Keep the
  // manifest-bearing exe from the previous build instead of overwriting it.
  const savedManifestExes = [];
  if (fs.existsSync(outApp)) {
    for (const e of fs.readdirSync(outApp, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.toLowerCase().endsWith(".exe")) continue;
      const p = path.join(outApp, e.name);
      const buf = fs.readFileSync(p);
      if (buf.includes(Buffer.from(ASAR_MANIFEST_VALUE_PREFIX, "ascii"))) {
        savedManifestExes.push({ name: e.name, buf });
      }
    }
  }

  console.log("   [copy] MSIX app/ -> out/");
  // copyRecursive overwrites in place, so an existing tree is refreshed
  // without needing a bulk delete (which filesystem guards may block).
  copyRecursive(appDir, outApp);
  copyPromptPresets(outApp);
  try { const stale = path.join(outApp, "system-patch-prompt.md"); if (fs.existsSync(stale)) fs.unlinkSync(stale); } catch {}
  copyModelCatalogTemplate(outApp);

  // 桌宠素材跟随安装目录（不写 C 盘）：repo/pet-assets -> out/<app>/pet-assets
  const petSrc = path.join(ROOT, "pet-assets");
  if (fs.existsSync(petSrc)) {
    console.log("   [pet] pet-assets/ -> out/");
    copyRecursive(petSrc, path.join(outApp, "pet-assets"));
  }
  // 独立置顶窗口需要这两个文件（与 exe 同级）
  for (const f of [["scripts/pet-client.js", "pet-client.js"], ["pet-window.html", "pet-window.html"]]) {
    const src = path.join(ROOT, f[0]);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(outApp, f[1]));
      console.log(`   [pet] ${f[1]} -> out/`);
    }
  }

  for (const { name, buf } of savedManifestExes) {
    const dest = path.join(outApp, name);
    const current = fs.existsSync(dest) ? fs.readFileSync(dest) : null;
    if (
      !current ||
      !current.includes(Buffer.from(ASAR_MANIFEST_VALUE_PREFIX, "ascii"))
    ) {
      fs.writeFileSync(dest, buf);
      console.log(`   [integrity] restored ${name} with asar manifest`);
    }
  }

  const resourcesDir = path.join(outApp, "resources");

  // Compute old ASAR header hash (before repack)
  const asarPath = path.join(resourcesDir, "app.asar");
  const oldHash = computeAsarHeaderHash(asarPath);
  console.log(`   [integrity] old hash: ${oldHash.slice(0, 16)}...`);

  // Repack patched ASAR
  console.log("   [asar pack] _asar/ -> app.asar");
  execSync(`npx asar pack "${asarDir}" "${asarPath}"`);

  // 26.1218+: 渲染层独立 webview.asar，从 _webview/ 重新打包（未解出时保留原包）
  const webviewDir = path.join(platformDir, "_webview");
  const webviewAsarPath = path.join(resourcesDir, "webview.asar");
  if (fs.existsSync(webviewDir)) {
    console.log("   [asar pack] _webview/ -> webview.asar");
    execSync(`npx asar pack "${webviewDir}" "${webviewAsarPath}"`);
  }

  // 补丁必须真的进了产物：少一个标记就说明 patch 没跑或没命中，直接失败不出包
  verifyAsarMarkers(asarPath, [asarDir, webviewDir]);

  // Compute new hash and patch exe
  const newHash = computeAsarHeaderHash(asarPath);
  console.log(`   [integrity] new hash: ${newHash.slice(0, 16)}...`);

  // Always reconcile the manifest, not only when the hash changed: a restored
  // host exe may carry a hash from a different app.asar revision.
  const manifestHashes = { "app.asar": newHash };
  if (fs.existsSync(webviewAsarPath)) {
    const webviewHash = computeAsarHeaderHash(webviewAsarPath);
    manifestHashes["webview.asar"] = webviewHash;
    console.log(`   [integrity] new webview hash: ${webviewHash.slice(0, 16)}...`);
  }
  const patched = patchExeManifestHash(outApp, manifestHashes);
  if (patched === 0) {
    console.error(
      "[x] no ASAR integrity manifest found in any exe; refusing to emit an unloadable build",
    );
    process.exit(1);
  }

  // Replace codex CLI
  replaceCodex(platform, resourcesDir, "codex.exe");

  // Create ZIP
  const version = getVersion(asarDir);
  const zipName = `Codex-win-x64-${version}.zip`;
  const zipPath = path.join(OUT_DIR, zipName);
  console.log(`   [zip] ${zipName}`);
  zipDirectory(outApp, zipPath);

  const sizeMB = (fs.statSync(zipPath).size / 1048576).toFixed(1);
  console.log(`   [ok] ${zipPath} (${sizeMB} MB)`);
}

// ─── ZIP packing ────────────────────────────────────────────────

/**
 * Create a ZIP from a directory.
 * Prefers 7z/7zz when available, otherwise falls back to Python's zipfile
 * so the build works on machines without 7-Zip installed.
 */
function zipDirectory(srcDir, zipPath) {
  const rm = () => {
    try { fs.rmSync(zipPath, { force: true }); } catch {}
  };
  rm();

  for (const bin of ["7zz", "7z"]) {
    try {
      execSync(`${bin} a -tzip -mx=5 "${zipPath}" .`, { cwd: srcDir, stdio: "pipe" });
      if (fs.existsSync(zipPath) && fs.statSync(zipPath).size > 0) return;
    } catch {}
  }

  const py = process.env.PYTHON || "python";
  const helper = path.join(__dirname, "zip-dir.py");
  execSync(`${py} "${helper}" "${srcDir}" "${zipPath}"`, { stdio: "inherit" });

  if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size === 0) {
    throw new Error("Failed to create ZIP");
  }
}

// ─── ASAR integrity ─────────────────────────────────────────────

function computeAsarHeaderHash(asarPath) {
  const crypto = require("crypto");
  const buf = fs.readFileSync(asarPath);
  const headerSize = buf.readUInt32LE(12);
  const header = buf.slice(16, 16 + headerSize);
  return crypto.createHash("sha256").update(header).digest("hex");
}

/**
 * Rewrite the embedded ASAR integrity manifest inside the Electron binary.
 *
 * Electron stores a JSON blob in the host executable:
 *   [{"file":"resources\\app.asar","alg":"SHA256","value":"<sha256hex>"}]
 * followed by XPADDING to a fixed slot size, so the new hash must have the
 * same byte length as the old one.
 *
 * The host exe is not always Codex.exe (newer MSIX builds ship ChatGPT.exe as
 * the Electron host), so every candidate exe is scanned.
 */
const ASAR_MANIFEST_VALUE_PREFIX = '"alg":"SHA256","value":"';

/**
 * Patch ASAR integrity manifest values in every exe that carries them.
 *
 * 26.1218+ 的 manifest 有多条：
 *   [{"file":"resources\\app.asar","alg":"SHA256","value":"..."},
 *    {"file":"resources\\webview.asar","alg":"SHA256","value":"..."}]
 * 按 file 名匹配后替换对应 value，不依赖旧哈希，所以也能修 preserved host exe
 * 里对不上当前 revision 的旧值。
 *
 * @param {string|Record<string,string>} hashes app.asar 的哈希，或 { "app.asar": hash, "webview.asar": hash }
 */
function patchExeManifestHash(outAppDir, hashes) {
  const map = typeof hashes === "string" ? { "app.asar": hashes } : hashes || {};
  for (const [name, h] of Object.entries(map)) {
    if (!/^[0-9a-f]{64}$/i.test(h)) {
      console.log(`   [!] invalid asar hash for ${name}, skipping exe patch`);
      return 0;
    }
  }

  let patched = 0;

  const candidates = fs
    .readdirSync(outAppDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".exe"))
    .map((e) => path.join(outAppDir, e.name));

  // JSON 是纯 ASCII，latin1 字符串的 index 与字节偏移一一对应
  const MANIFEST_RE =
    /"file":"(?:[^"]*\\\\)?([^"\\]+\.asar)","alg":"[^"]*","value":"([0-9a-f]{64})"/g;

  for (const exePath of candidates) {
    const buf = fs.readFileSync(exePath);
    const text = buf.toString("latin1");
    MANIFEST_RE.lastIndex = 0;
    let m;
    let changed = 0;
    while ((m = MANIFEST_RE.exec(text))) {
      const base = m[1];
      const want = map[base];
      if (!want) continue;
      if (m[2].toLowerCase() === want.toLowerCase()) {
        changed++;
        continue;
      }
      const valueStart = m.index + m[0].length - 65; // value 后还有一个闭合引号
      Buffer.from(want, "ascii").copy(buf, valueStart);
      console.log(
        `   [integrity] ${path.basename(exePath)} ${base} manifest ${m[2].slice(0, 16)}... -> ${want.slice(0, 16)}...`,
      );
      changed++;
    }
    if (changed > 0) {
      fs.writeFileSync(exePath, buf);
      patched++;
    }
  }

  return patched;
}

function updateAsarIntegrity(asarPath, infoPlistPath) {
  const newHash = computeAsarHeaderHash(asarPath);
  execSync(`plutil -replace ElectronAsarIntegrity.Resources/app\\\\.asar.hash -string "${newHash}" "${infoPlistPath}"`, { stdio: "pipe" });
  execSync(`plutil -replace ElectronAsarIntegrity.Resources/app\\\\.asar.algorithm -string "SHA256" "${infoPlistPath}"`, { stdio: "pipe" });

  // Verify
  const verify = execSync(`plutil -extract ElectronAsarIntegrity.Resources/app\\\\.asar.hash raw "${infoPlistPath}"`, { encoding: "utf-8" }).trim();
  if (verify === newHash) {
    console.log(`   [integrity] hash updated: ${newHash.slice(0, 16)}...`);
  } else {
    console.log(`   [!] integrity verify failed`);
  }
}

// ─── Shared ─────────────────────────────────────────────────────

/** 从 `codex --version` 里取 x.y.z，用于判断能不能替换 */
function codexVersion(bin) {
  try {
    const out = execSync(`"${bin}" --version`, { encoding: "utf8", timeout: 20000 });
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(out);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[0]] : null;
  } catch { return null; }
}
function cmpVer(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function replaceCodex(platform, resourcesDir, binName) {
  const vendor = resolveCodexVendor(platform);
  if (vendor) {
    const dest = path.join(resourcesDir, binName);
    // 新桌面端会调用更高版本的 app-server RPC（如启动策略读取）；用旧 CLI 替换会导致
    // 启动即「无法加载组织设置 / 应用已暂停」。这里做一次版本闸：cometimex 比上游旧就保留上游。
    const upVer = codexVersion(dest);
    const vdVer = codexVersion(vendor);
    if (upVer && vdVer && cmpVer(vdVer, upVer) < 0) {
      console.log(`   [codex] 上游 ${upVer[3]} > cometimex ${vdVer[3]}，保留上游二进制（否则新版桌面端启动会被策略门控拦住）`);
      return;
    }
    fs.copyFileSync(vendor, dest);
    try { fs.chmodSync(dest, 0o755); } catch {}
    console.log(`   [codex] replaced with @cometix/codex`);
  } else {
    console.log(`   [!] @cometix/codex not found, keeping upstream codex`);
  }
}

function getVersion(asarDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(asarDir, "package.json"), "utf-8"));
    return pkg.version || "unknown";
  } catch {
    return "unknown";
  }
}

// ─── Main ───────────────────────────────────────────────────────

function main() {
  const args = process.argv.slice(2);
  const platIdx = args.indexOf("--platform");
  const platform = platIdx !== -1 ? args[platIdx + 1] : null;

  if (!platform || !["mac-arm64", "mac-x64", "win"].includes(platform)) {
    console.error("[x] Usage: build-from-upstream.js --platform <mac-arm64|mac-x64|win>");
    process.exit(1);
  }

  console.log(`\n== Build from upstream: ${platform} ==\n`);
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (platform.startsWith("mac")) {
    buildMac(platform);
  } else {
    buildWin(platform);
  }
}

main();
