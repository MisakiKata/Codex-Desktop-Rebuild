#!/usr/bin/env node
/**
 * Post-build patch: Force-enable DevTools & InspectElement
 *
 * Strategy (AST-based):
 *   In the main bundle, find Property nodes:
 *   - allowInspectElement: <value>  ->  allowInspectElement: !0
 *   - devTools: <expr containing allowDevtools>  ->  devTools: !0
 *
 * Usage:
 *   node scripts/patch-devtools.js [platform]   # Apply patch (unix/win/omit=both)
 *   node scripts/patch-devtools.js --check      # Dry-run: report matches
 */
const fs = require("fs");
const path = require("path");
const { parse } = require("acorn");
const { locateBundles, relPath } = require("./patch-util");

// ──────────────────────────────────────────────
//  AST walker
// ──────────────────────────────────────────────

function walkAST(node, visitor, parent) {
  if (!node || typeof node !== "object") return;
  if (node.type) visitor(node, parent);
  for (const key of Object.keys(node)) {
    const child = node[key];
    if (Array.isArray(child)) {
      child.forEach((c) => walkAST(c, visitor, node));
    } else if (child && typeof child === "object" && child.type) {
      walkAST(child, visitor, node);
    }
  }
}

function getPropertyName(node) {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal") return node.value;
  return null;
}

const LOG_METHODS = new Set(["info", "warn", "error", "debug", "log", "trace"]);

/** True when a property lives inside a logger payload rather than app options. */
function isLogContext(node, parents) {
  let cur = node;
  for (let i = 0; i < 16; i++) {
    const parent = parents.get(cur);
    if (!parent) return false;
    if (parent.type === "Property") {
      const key = getPropertyName(parent.key);
      if (key === "safe" || key === "sensitive") return true;
    }
    if (parent.type === "CallExpression") {
      const callee = parent.callee;
      const name =
        callee?.type === "MemberExpression"
          ? getPropertyName(callee.property)
          : callee?.type === "Identifier"
            ? callee.name
            : null;
      if (name && LOG_METHODS.has(name)) return true;
    }
    cur = parent;
  }
  return false;
}

// ──────────────────────────────────────────────
//  Declarative rules
// ──────────────────────────────────────────────

const RULES = [
  {
    id: "allowInspectElement",
    match(node, source, parent) {
      if (node.type !== "Property") return null;
      if (getPropertyName(node.key) !== "allowInspectElement") return null;
      // Skip destructured function params (ObjectPattern context)
      if (parent && parent.type === "ObjectPattern") return null;
      if (node.shorthand) return null;
      const val = node.value;
      const valSrc = source.slice(val.start, val.end);
      if (valSrc === "!0") return null;
      // Skip if value is a binding target (Identifier in pattern-like position)
      // Only patch when value is clearly an expression (MemberExpression, Identifier used as value)
      return { start: val.start, end: val.end, replacement: "!0", original: valSrc };
    },
  },
  {
    // 26.1103+ 的右键菜单不再叫 allowInspectElement，而是
    //   showInspectElement: this.options.allowInspectElement
    id: "showInspectElement",
    match(node, source) {
      if (node.type !== "Property") return null;
      if (getPropertyName(node.key) !== "showInspectElement") return null;
      const val = node.value;
      const valSrc = source.slice(val.start, val.end);
      if (valSrc === "!0") return null;
      if (!valSrc.includes("allowInspectElement") && !valSrc.includes("allowInspect"))
        return null;
      return { start: val.start, end: val.end, replacement: "!0", original: valSrc };
    },
  },
  {
    id: "devTools",
    match(node, source) {
      if (node.type !== "Property") return null;
      if (getPropertyName(node.key) !== "devTools") return null;
      const val = node.value;
      const valSrc = source.slice(val.start, val.end);
      if (valSrc === "!0") return null;
      if (!valSrc.includes("allowDevtools") && !valSrc.includes("allowDevTools"))
        return null;
      return { start: val.start, end: val.end, replacement: "!0", original: valSrc };
    },
  },
];

// ──────────────────────────────────────────────
//  Main
// ──────────────────────────────────────────────

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((a) => ["mac-arm64", "mac-x64", "win"].includes(a));

  const { mainEntry, findChunks } = require("./patch-util");
  // 26.1103+ 主进程拆成 early-bootstrap + 多个分块，窗口配置在 -916 里，
  // 所以按内容扫全部主进程 JS，而不是只认入口。
  const bundles = [];
  const seenPath = new Set();
  const push = (b) => {
    if (seenPath.has(b.path)) return;
    seenPath.add(b.path);
    bundles.push(b);
  };
  for (const b of findChunks({
    dir: "build",
    needles: ["allowDevtools", "allowInspectElement"],
    platform,
  })) push(b);
  for (const b of mainEntry({ platform })) push(b);
  if (bundles.length === 0) {
    for (const b of locateBundles({ dir: "build", pattern: /^main(-[^.]+)?\.js$/, platform })) push(b);
  }

  if (bundles.length === 0) {
    console.error("[x] No main bundle found");
    process.exit(1);
  }

  for (const bundle of bundles) {
    console.log(`\n-- [${bundle.platform}] ${relPath(bundle.path)}`);
    const source = fs.readFileSync(bundle.path, "utf-8");
    console.log(`   size: ${(source.length / 1048576).toFixed(1)} MB`);

    const t0 = Date.now();
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    console.log(`   parse: ${Date.now() - t0}ms`);

    const patches = [];
    const seen = new Set();

    const parents = new WeakMap();
    walkAST(ast, (node, parent) => {
      if (parent) parents.set(node, parent);
    });

    walkAST(ast, (node, parent) => {
      for (const rule of RULES) {
        if (rule.id === "allowInspectElement" && isLogContext(node, parents))
          continue;
        const result = rule.match(node, source, parent);
        if (!result) continue;
        const key = `${result.start}:${result.end}`;
        if (seen.has(key)) continue;
        seen.add(key);
        patches.push({ ...result, rule: rule.id });
      }
    });

    if (patches.length === 0) {
      console.log("   [ok] DevTools already enabled or no match");
      continue;
    }

    patches.sort((a, b) => b.start - a.start);

    if (isCheck) {
      console.log(`   [?] Matches: ${patches.length}`);
      for (const p of [...patches].reverse()) {
        console.log(`     > [${p.rule}] offset ${p.start}: ${p.original} -> ${p.replacement}`);
      }
      continue;
    }

    let patched = source;
    for (const p of patches) {
      console.log(`   * [${p.rule}] offset ${p.start}: ${p.original} -> ${p.replacement}`);
      patched = patched.slice(0, p.start) + p.replacement + patched.slice(p.end);
    }

    fs.writeFileSync(bundle.path, patched, "utf-8");
    console.log(`   [ok] DevTools force-enabled: ${patches.length} replacements`);
  }
}

main();
