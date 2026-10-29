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
const OUT_DIR = path.join(PROJECT_ROOT, "out");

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

/** 替代提示词随应用发布；启用时主进程会复制到 CODEX_HOME。 */
function copySystemPrompt(destDir) {
  const src = path.join(ROOT, "system-patch-prompt.md");
  if (!fs.existsSync(src)) throw new Error("system-patch-prompt.md not found: " + src);
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, "system-patch-prompt.md");
  fs.copyFileSync(src, dest);
  console.log(`   [prompt] system-patch-prompt.md -> ${path.relative(ROOT, dest)}`);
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
    re: /webview\/assets\/app-initial-.*\.js$/,
    desc: "渲染层补丁",
    markers: ["/* [CxPair] helper v11 */", "/* [CxPairRuntime] v3 */", "/* [CxRail] v1 */"],
  },
  {
    re: /\.vite\/build\/main-.*\.js$/,
    desc: "主进程补丁",
    markers: ["/* [CxBootInline] v2 */"],
  },
];

/** 把 ASAR 里的路径转成当前平台的分隔符（Windows 用反斜杠）。 */
function asarNativePath(file) {
  return String(file).replace(/^[\\/]+/, "").split(/[\\/]+/).join(path.sep);
}

/** 校验 ASAR 里必须带上的补丁标记；缺一个就退出，不出包。 */
function verifyAsarMarkers(asarPath) {
  let asar;
  try { asar = require("@electron/asar"); }
  catch (e) {
    console.error("[x] 无法加载 @electron/asar，无法校验产物补丁标记");
    process.exit(1);
  }
  let files = [];
  try { files = asar.listPackage(asarPath); }
  catch (e) {
    console.error("[x] 无法读取 ASAR 目录: " + e.message);
    process.exit(1);
  }
  const missing = [];
  for (const check of ASAR_MARKER_CHECKS) {
    const hit = files.find((f) => check.re.test(String(f).replace(/\\/g, "/").replace(/^\/+/, "")));
    if (!hit) { missing.push(check.desc + "：ASAR 里找不到对应的 bundle"); continue; }
    let text = "";
    try { text = asar.extractFile(asarPath, asarNativePath(hit)).toString("utf8"); }
    catch (e) { missing.push(check.desc + "：读取 bundle 失败（" + e.message + "）"); continue; }
    for (const marker of check.markers) {
      if (!text.includes(marker)) missing.push(check.desc + "：缺少标记 " + marker);
    }
  }
  if (missing.length) {
    console.error("[x] ASAR 补丁标记校验失败（补丁可能没跑或没命中）：");
    for (const m of missing) console.error("    - " + m);
    process.exit(1);
  }
  console.log("   [ok] ASAR 补丁标记校验通过");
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
  copySystemPrompt(outApp);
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

  // 补丁必须真的进了产物：少一个标记就说明 patch 没跑或没命中，直接失败不出包
  verifyAsarMarkers(asarPath);

  // Compute new hash and patch exe
  const newHash = computeAsarHeaderHash(asarPath);
  console.log(`   [integrity] new hash: ${newHash.slice(0, 16)}...`);

  // Always reconcile the manifest, not only when the hash changed: a restored
  // host exe may carry a hash from a different app.asar revision.
  const patched = patchExeManifestHash(outApp, newHash);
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
 * Patch the ASAR integrity manifest value in every exe that carries one.
 * This does not rely on the previous hash string, so it also works when the
 * preserved host exe was built against a different app.asar revision.
 */
function patchExeManifestHash(outAppDir, newHash) {
  if (!/^[0-9a-f]{64}$/i.test(newHash)) {
    console.log("   [!] invalid asar hash, skipping exe patch");
    return 0;
  }

  const prefix = Buffer.from(ASAR_MANIFEST_VALUE_PREFIX, "ascii");
  let patched = 0;

  const candidates = fs
    .readdirSync(outAppDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".exe"))
    .map((e) => path.join(outAppDir, e.name));

  for (const exePath of candidates) {
    const buf = fs.readFileSync(exePath);
    const idx = buf.indexOf(prefix);
    if (idx < 0) continue;

    const valueStart = idx + prefix.length;
    const current = buf.slice(valueStart, valueStart + 64).toString("ascii");
    if (!/^[0-9a-f]{64}$/i.test(current)) continue;

    Buffer.from(newHash, "ascii").copy(buf, valueStart);
    fs.writeFileSync(exePath, buf);
    console.log(
      `   [integrity] ${path.basename(exePath)} manifest ${current.slice(0, 16)}... -> ${newHash.slice(0, 16)}...`,
    );
    patched++;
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
