/**
 * Shared utilities for patch scripts.
 * Provides multi-platform bundle location and common helpers.
 */
const fs = require("fs");
const path = require("path");

// CX_SRC_DIR 可以把源码根指到别处（例如在新上游上试补丁，不动 src/）
const SRC_DIR = process.env.CX_SRC_DIR
  ? path.resolve(process.env.CX_SRC_DIR)
  : path.join(__dirname, "..", "src");
const PROJECT_ROOT = path.join(__dirname, "..");

/**
 * 渲染层根目录。
 *
 * - 26.1218+：渲染层单独打成 resources/webview.asar，sync 时解到
 *   src/<plat>/_webview/（asar 内还有一层 webview/ 目录）。
 * - 26.1103~26.1120：渲染层在 app.asar 的 webview/ 目录下（src/<plat>/_asar/webview）。
 */
function webviewRoot(plat) {
  const nw = path.join(SRC_DIR, plat, "_webview", "webview");
  if (fs.existsSync(path.join(nw, "index.html"))) return nw;
  const nwFlat = path.join(SRC_DIR, plat, "_webview");
  if (fs.existsSync(path.join(nwFlat, "index.html"))) return nwFlat;
  return path.join(SRC_DIR, plat, "_asar", "webview");
}

/** 渲染层 assets 目录（无渲染层时也返回路径，调用方自行判存在）。 */
function webviewAssetsDir(plat) {
  return path.join(webviewRoot(plat), "assets");
}

/** 该平台是否有可打的渲染层 assets。 */
function hasWebviewAssets(plat) {
  return fs.existsSync(webviewAssetsDir(plat));
}

/**
 * Locate bundles matching a filename pattern across platform directories.
 *
 * @param {object} opts
 * @param {"build"|"assets"} opts.dir - Subdirectory type:
 *   "build"  -> src/{plat}/.vite/build/
 *   "assets" -> src/{plat}/webview/assets/
 * @param {RegExp} opts.pattern - Filename regex (e.g. /^index-.*\.js$/)
 * @param {string} [opts.platform] - Restrict to a single platform
 * @returns {Array<{platform: string, path: string}>}
 */
function locateBundles({ dir, pattern, platform }) {
  const dirMap = {
    build: (plat) => path.join(SRC_DIR, plat, "_asar", ".vite", "build"),
    assets: (plat) => webviewAssetsDir(plat),
  };

  // Legacy fallback paths (flat src/ without _asar subdirs)
  const legacyMap = {
    build: path.join(SRC_DIR, ".vite", "build"),
    assets: path.join(SRC_DIR, "webview", "assets"),
  };

  const getDir = dirMap[dir];
  if (!getDir) throw new Error(`Unknown dir type: ${dir}`);

  const ALL_PLATFORMS = ["mac-arm64", "mac-x64", "win"];
  const platforms = platform
    ? [platform]
    : ALL_PLATFORMS.filter((p) => fs.existsSync(getDir(p)));

  // Legacy fallback
  if (platforms.length === 0) {
    const fallback = legacyMap[dir];
    if (fallback && fs.existsSync(fallback)) {
      const files = fs.readdirSync(fallback).filter((f) => pattern.test(f));
      if (files.length > 0) {
        // For build dir, prefer hashed file over plain
        const target =
          files.length > 1 ? files.find((f) => f !== "main.js") || files[0] : files[0];
        return [{ platform: "legacy", path: path.join(fallback, target) }];
      }
    }
    return [];
  }

  const results = [];
  for (const plat of platforms) {
    const d = getDir(plat);
    if (!fs.existsSync(d)) continue;

    const files = fs.readdirSync(d).filter((f) => pattern.test(f));
    if (files.length === 0) {
      console.warn(`  [!] ${plat}: no match for ${pattern}`);
      continue;
    }

    // For build dir with multiple matches, prefer hashed variant
    const target =
      files.length > 1 ? files.find((f) => f !== "main.js") || files[0] : files[0];

    results.push({ platform: plat, path: path.join(d, target) });
  }

  return results;
}

/**
 * 新版（26.1103+）渲染层被拆成上万个 chunk，按文件名已经定位不到。
 * 这里按「目录内递归 + 内容包含指定字符串」找目标。
 */
function walkJs(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJs(p, out);
    else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

/**
 * 在 webview/assets（递归）或 .vite/build 里找包含任一 needle 的 JS 文件。
 * @param {object} opts
 * @param {"assets"|"build"} opts.dir
 * @param {string[]} opts.needles 至少要包含其中一个
 * @param {string} [opts.platform]
 * @param {number} [opts.limit] 最多返回多少个（默认不限）
 */
function findChunks({ dir, needles, platform, limit }) {
  const base = (plat) =>
    dir === "build"
      ? path.join(SRC_DIR, plat, "_asar", ".vite", "build")
      : webviewAssetsDir(plat);
  const plats = platform ? [platform] : ["mac-arm64", "mac-x64", "win"];
  const results = [];
  for (const plat of plats) {
    const d = base(plat);
    if (!fs.existsSync(d)) continue;
    for (const fp of walkJs(d)) {
      let src;
      try { src = fs.readFileSync(fp, "utf-8"); } catch { continue; }
      if (needles.some((n) => src.includes(n))) {
        results.push({ platform: plat, path: fp });
        if (limit && results.length >= limit) return results;
      }
    }
  }
  return results;
}

/**
 * Return path relative to project root.
 */
function relPath(absPath) {
  return path.relative(PROJECT_ROOT, absPath);
}

/**
 * 26.1103+ 的渲染层没有 app-initial-*.js 了：入口是 webview/index.html 里
 * 一串 <script type="module" src="/assets/<id>.<hash>.js">。这里按 HTML 顺序返回它们。
 *
 * @param {object} [opts]
 * @param {string} [opts.platform]
 * @returns {Array<{platform: string, path: string}>}
 */
function entryChunks({ platform } = {}) {
  const plats = platform ? [platform] : ["mac-arm64", "mac-x64", "win"];
  const out = [];
  for (const plat of plats) {
    const base = webviewRoot(plat);
    const html = path.join(base, "index.html");
    if (!fs.existsSync(html)) continue;
    const src = fs.readFileSync(html, "utf-8");
    const re = /<script[^>]*src="([^"]+\.js)"/g;
    let m;
    while ((m = re.exec(src))) {
      const rel = m[1].replace(/^\/+/, "");
      const fp = path.join(base, rel);
      if (fs.existsSync(fp)) out.push({ platform: plat, path: fp });
    }
  }
  return out;
}

/**
 * 主进程入口：读 _asar/package.json 的 main 字段。
 * 26.1021 是 .vite/build/main-<hash>.js，26.1103+ 是 .vite/build/early-bootstrap.js。
 *
 * @param {object} [opts]
 * @param {string} [opts.platform]
 * @returns {Array<{platform: string, path: string}>}
 */
function mainEntry({ platform } = {}) {
  const plats = platform ? [platform] : ["mac-arm64", "mac-x64", "win"];
  const out = [];
  for (const plat of plats) {
    const asar = path.join(SRC_DIR, plat, "_asar");
    const pkg = path.join(asar, "package.json");
    if (!fs.existsSync(pkg)) continue;
    let main;
    try { main = JSON.parse(fs.readFileSync(pkg, "utf-8")).main; } catch { continue; }
    if (!main) continue;
    const fp = path.join(asar, main);
    if (fs.existsSync(fp)) out.push({ platform: plat, path: fp });
  }
  return out;
}

/**
 * 渲染层注入点：优先用 index.html 里**最后一个** module script（它加载全部依赖，
 * 追加在它末尾等价于「整个渲染层就绪后执行」）。旧版没有 index.html 入口时返回 null。
 */
function lastEntryChunk({ platform } = {}) {
  const list = entryChunks({ platform });
  return list.length ? list[list.length - 1] : null;
}

module.exports = {
  locateBundles,
  walkJs,
  findChunks,
  entryChunks,
  mainEntry,
  lastEntryChunk,
  webviewRoot,
  webviewAssetsDir,
  hasWebviewAssets,
  relPath,
  SRC_DIR,
  PROJECT_ROOT,
};
