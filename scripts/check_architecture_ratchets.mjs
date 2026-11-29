#!/usr/bin/env node
/**
 * AST & Lexical Architecture Ratchets for notebooklm (mcp/ + extension/ + formal/)
 *
 * Enforces:
 *   1. ZERO explicit `any` across mcp/src/** and extension/src/** (TypeScript Compiler AST)
 *   2. ZERO DOM XSS / dynamic code sinks (`innerHTML`, `outerHTML`, `dangerouslySetInnerHTML`,
 *      `eval(...)`, `new Function(...)`, `document.write`/`writeln`) across mcp/src/** & extension/src/**
 *   3. ZERO raw `fetch(...)` outside mcp/src/primitives/http-safe.ts (within mcp/src/**)
 *   4. ZERO I/O or external imports in mcp/src/core/** (pure Layer-0 boundary)
 *   5. ZERO hardcoded machine-local home paths across tracked repo files
 *   6. Full Lean 4 lexical scan over formal/lean/**.lean banning
 *      sorry, axiom, native_decide, sorryAx, ofReduceBool, trustCompiler
 *      (handling raw strings r#"..."#, interpolated strings s!"{...}" without blanking
 *      interpolations, escapes like \x22, char literals '"', nested /- ... -/ comments,
 *      and -- line comments)
 *   7. Lean export drift check (`node scripts/export_state_tables.mjs --check`)
 *   8. Lean kernel AxiomAudit (`lake env lean AxiomAudit.lean`, when lake is installed)
 *   9. Pinned Lean 4.16.0 toolchain & immutable TLA+ v1.7.4 SHA256 pin
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const ts = require(path.join(REPO_ROOT, "mcp", "node_modules", "typescript"));

const EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".lake",
  "__pycache__",
  "states",
  "refs",
]);

const BANNED_DOM_PROPS = new Set([
  "innerHTML",
  "outerHTML",
  "dangerouslySetInnerHTML",
]);

const BANNED_DOC_METHODS = new Set(["write", "writeln"]);

export const FORBIDDEN_LEAN_TOKENS = new Set([
  "sorry",
  "axiom",
  "native_decide",
  "sorryAx",
  "ofReduceBool",
  "trustCompiler",
]);

const EXPECTED_TLA_SHA256 =
  "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

const HARDCODED_HOME_PREFIX = "/" + "home/";

function getLineAndCol(sourceFile, pos) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos);
  return { line: line + 1, col: character + 1 };
}

function getLineNumberFromOffset(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * TypeScript Compiler API AST audit for a single source file.
 */
export function checkTypeScriptSource(filePath, sourceText, options = {}) {
  const { enforceHttpOwner = false, enforcePureCore = false } = options;
  const scriptKind = filePath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  );

  const violations = [];
  const report = (node, rule, detail) => {
    const { line, col } = getLineAndCol(sf, node.getStart(sf));
    violations.push({ file: filePath, line, col, rule, detail });
  };

  function visit(node) {
    // 1. Explicit `any` keyword
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      report(node, "no-explicit-any", "Explicit `any` type is forbidden");
    }

    // 2. DOM XSS properties: obj.innerHTML, obj["innerHTML"], JSX dangerouslySetInnerHTML
    if (ts.isPropertyAccessExpression(node)) {
      const propName = node.name.text;
      if (BANNED_DOM_PROPS.has(propName)) {
        report(node, "no-xss-sink", `Forbidden property access '${propName}'`);
      }
    } else if (ts.isElementAccessExpression(node)) {
      const arg = node.argumentExpression;
      if (arg && ts.isStringLiteralLike(arg) && BANNED_DOM_PROPS.has(arg.text)) {
        report(node, "no-xss-sink", `Forbidden indexed property '${arg.text}'`);
      }
    } else if (ts.isJsxAttribute(node)) {
      const attrName = node.name.getText(sf);
      if (BANNED_DOM_PROPS.has(attrName)) {
        report(node, "no-xss-sink", `Forbidden JSX attribute '${attrName}'`);
      }
    }

    // 3. eval(...), Function(...), document.write(...), raw fetch(...)
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) {
        if (expr.text === "eval") {
          report(node, "no-dynamic-code", "Direct `eval()` is forbidden");
        } else if (expr.text === "Function") {
          report(node, "no-dynamic-code", "`Function()` constructor call is forbidden");
        } else if (enforceHttpOwner && expr.text === "fetch") {
          report(
            node,
            "no-raw-fetch",
            "Raw `fetch()` is forbidden outside mcp/src/primitives/http-safe.ts"
          );
        } else if (enforcePureCore && expr.text === "require") {
          report(node, "pure-core-no-io", "`require()` is forbidden in mcp/src/core/");
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const objText = expr.expression.getText(sf);
        const prop = expr.name.text;
        if (
          (objText === "globalThis" || objText === "window" || objText === "self") &&
          (prop === "eval" || prop === "Function")
        ) {
          report(node, "no-dynamic-code", `Indirect \`${objText}.${prop}()\` is forbidden`);
        }
        if (
          enforceHttpOwner &&
          (objText === "globalThis" || objText === "window" || objText === "self") &&
          prop === "fetch"
        ) {
          report(
            node,
            "no-raw-fetch",
            `Raw \`${objText}.fetch()\` is forbidden outside mcp/src/primitives/http-safe.ts`
          );
        }
        if (objText === "document" && BANNED_DOC_METHODS.has(prop)) {
          report(node, "no-xss-sink", `\`document.${prop}()\` is forbidden`);
        }
      }

      // Dynamic import(...) inside pure core
      if (enforcePureCore && expr.kind === ts.SyntaxKind.ImportKeyword) {
        report(node, "pure-core-no-io", "Dynamic `import()` is forbidden in mcp/src/core/");
      }
    } else if (ts.isNewExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr) && expr.text === "Function") {
        report(node, "no-dynamic-code", "`new Function()` is forbidden");
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        expr.name.text === "Function" &&
        (expr.expression.getText(sf) === "globalThis" ||
          expr.expression.getText(sf) === "window")
      ) {
        report(node, "no-dynamic-code", "`new globalThis.Function()` is forbidden");
      }
    }

    // 4. Pure Layer-0 core import boundary (mcp/src/core/**)
    if (enforcePureCore) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const spec = node.moduleSpecifier.text;
        if (!spec.startsWith("./")) {
          report(
            node,
            "pure-core-no-io",
            `Core module must have zero I/O or external imports (found '${spec}')`
          );
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

/**
 * Full Lean 4 lexical scanner that skips comments and literal string/char text
 * while STILL scanning expressions inside interpolated strings (`s!"...{expr}..."`),
 * raw strings (`r#"..."#`), nested `/- ... -/` block comments, `--` line comments,
 * escape sequences (`\x22`, `\"`, `\\`), char literals (`'"'`, `'\''`), and French-quote
 * escaped identifiers (`«sorry»`).
 */
export function lexLeanAndFindForbiddenTokens(source) {
  const n = source.length;
  const findings = [];

  const isIdentStart = (ch) => /[A-Za-z_]/.test(ch);
  const isIdentPart = (ch) => /[A-Za-z0-9_'!?]/.test(ch);

  function recordToken(rawToken, offset) {
    // Strip guillemets and check both full qualified token and dot segments
    const cleaned = rawToken.replace(/[«»]/g, "");
    const parts = cleaned.split(".");
    for (const part of parts) {
      if (FORBIDDEN_LEAN_TOKENS.has(part)) {
        findings.push({
          token: part,
          raw: rawToken,
          line: getLineNumberFromOffset(source, offset),
          offset,
        });
      }
    }
  }

  function skipBlockComment(startIdx) {
    let i = startIdx + 2; // past "/-"
    let depth = 1;
    while (i < n && depth > 0) {
      if (source[i] === "/" && source[i + 1] === "-") {
        depth++;
        i += 2;
      } else if (source[i] === "-" && source[i + 1] === "/") {
        depth--;
        i += 2;
      } else {
        i++;
      }
    }
    return i;
  }

  function skipLineComment(startIdx) {
    let i = startIdx + 2; // past "--"
    while (i < n && source[i] !== "\n") {
      i++;
    }
    return i;
  }

  function skipNormalString(startIdx) {
    let i = startIdx + 1; // past opening '"'
    while (i < n) {
      const ch = source[i];
      if (ch === "\\") {
        // Consume escape sequence (\n, \", \\, \x22, \u1234, etc.)
        if (source[i + 1] === "x") {
          i += Math.min(4, n - i);
        } else if (source[i + 1] === "u") {
          i += Math.min(6, n - i);
        } else {
          i += Math.min(2, n - i);
        }
        continue;
      }
      if (ch === '"') {
        return i + 1;
      }
      i++;
    }
    return i;
  }

  /**
   * Match Lean 4 raw string literal: r"...", r#"..."#, r##"..."##, etc.
   * Returns new index after closing delimiter, or -1 if not a raw string at startIdx.
   */
  function trySkipRawString(startIdx) {
    if (source[startIdx] !== "r") return -1;
    let j = startIdx + 1;
    let hashes = 0;
    while (j < n && source[j] === "#") {
      hashes++;
      j++;
    }
    if (j >= n || source[j] !== '"') return -1;
    let i = j + 1; // past opening '"'
    const closeMarker = '"' + "#".repeat(hashes);
    const closeIdx = source.indexOf(closeMarker, i);
    if (closeIdx === -1) return n;
    return closeIdx + closeMarker.length;
  }

  /**
   * Scan Lean 4 interpolated string s!"...{expr}..." or m!"...{expr}...".
   * Static string fragments are skipped; `{expr}` regions are scanned as LIVE Lean code!
   */
  function scanInterpolatedString(quoteIdx) {
    let i = quoteIdx + 1; // past opening '"'
    while (i < n) {
      const ch = source[i];
      if (ch === "\\") {
        if (source[i + 1] === "x") {
          i += Math.min(4, n - i);
        } else if (source[i + 1] === "u") {
          i += Math.min(6, n - i);
        } else {
          i += Math.min(2, n - i);
        }
        continue;
      }
      if (ch === '"') {
        return i + 1;
      }
      if (ch === "{") {
        // Enter live Lean code scanning until matching '}'
        i = scanRegion(i + 1, true);
        continue;
      }
      i++;
    }
    return i;
  }

  /**
   * Try to skip a Lean character literal ('a', '\'', '"', '\x22', '\u0022').
   * Returns new index after closing '\'' or -1 if not a char literal.
   */
  function trySkipCharLiteral(startIdx) {
    if (source[startIdx] !== "'") return -1;
    let i = startIdx + 1;
    if (i >= n) return -1;
    if (source[i] === "\\") {
      i++;
      if (i >= n) return -1;
      if (source[i] === "x") {
        i += 3; // x + 2 hex digits
      } else if (source[i] === "u") {
        i += 5; // u + 4 hex digits
      } else {
        i += 1;
      }
      if (i < n && source[i] === "'") {
        return i + 1;
      }
      return -1;
    }
    // Single non-newline non-quote character followed by closing '
    if (source[i] !== "\n" && source[i] !== "'" && source[i + 1] === "'") {
      return i + 2;
    }
    return -1;
  }

  function scanRegion(startIdx, stopOnBrace) {
    let i = startIdx;
    let braceDepth = stopOnBrace ? 1 : 0;

    while (i < n) {
      const ch = source[i];

      // Balanced brace tracking inside interpolated string expressions
      if (stopOnBrace) {
        if (ch === "{") {
          braceDepth++;
          i++;
          continue;
        }
        if (ch === "}") {
          braceDepth--;
          i++;
          if (braceDepth === 0) {
            return i;
          }
          continue;
        }
      }

      // Line comment --
      if (ch === "-" && source[i + 1] === "-") {
        i = skipLineComment(i);
        continue;
      }

      // Nested block comment /- ... -/
      if (ch === "/" && source[i + 1] === "-") {
        i = skipBlockComment(i);
        continue;
      }

      // Raw string literal r"...", r#"..."#, ...
      if (ch === "r" && (i === 0 || !isIdentPart(source[i - 1]))) {
        const afterRaw = trySkipRawString(i);
        if (afterRaw !== -1) {
          i = afterRaw;
          continue;
        }
      }

      // Interpolated string s!"..." or m!"..."
      if (
        (ch === "s" || ch === "m") &&
        source[i + 1] === "!" &&
        source[i + 2] === '"' &&
        (i === 0 || !isIdentPart(source[i - 1]))
      ) {
        i = scanInterpolatedString(i + 2);
        continue;
      }

      // Normal string literal "..."
      if (ch === '"') {
        i = skipNormalString(i);
        continue;
      }

      // Char literal 'a', '"', '\'', '\x22'
      if (ch === "'" && (i === 0 || !isIdentPart(source[i - 1]))) {
        const afterChar = trySkipCharLiteral(i);
        if (afterChar !== -1) {
          i = afterChar;
          continue;
        }
      }

      // Escaped identifier «...»
      if (ch === "«") {
        const tokStart = i;
        let end = i + 1;
        while (end < n && source[end] !== "»") end++;
        if (end < n) end++;
        recordToken(source.slice(tokStart, end), tokStart);
        i = end;
        continue;
      }

      // Regular identifier (possibly dot-qualified like Lean.ofReduceBool)
      if (isIdentStart(ch)) {
        const tokStart = i;
        while (i < n && (isIdentPart(source[i]) || source[i] === ".")) {
          // Stop if '.' is followed by non-ident-start (e.g., range or projection syntax)
          if (source[i] === "." && !isIdentStart(source[i + 1] ?? "")) {
            break;
          }
          i++;
        }
        recordToken(source.slice(tokStart, i), tokStart);
        continue;
      }

      i++;
    }
    return i;
  }

  scanRegion(0, false);
  return findings;
}

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

function resolveLakeBinary() {
  if (process.env.LAKE_BIN && fs.existsSync(process.env.LAKE_BIN)) {
    return process.env.LAKE_BIN;
  }
  const elanLake = path.join(process.env.HOME || "", ".elan", "bin", "lake");
  if (fs.existsSync(elanLake)) {
    return elanLake;
  }
  try {
    const found = execFileSync("which", ["lake"], { encoding: "utf-8" }).trim();
    if (found) return found;
  } catch {
    // not in PATH
  }
  return null;
}

export function runAllRatchets(repoRoot = REPO_ROOT, options = {}) {
  const { skipSubprocesses = false } = options;
  const failures = [];
  const stats = {
    tsFilesChecked: 0,
    leanFilesChecked: 0,
    textFilesScannedForPaths: 0,
  };

  // 1–4. TypeScript AST checks on mcp/src/** and extension/src/**
  const mcpSrcDir = path.join(repoRoot, "mcp", "src");
  const mcpCoreDir = path.join(mcpSrcDir, "core");
  const httpSafeFile = path.resolve(path.join(mcpSrcDir, "primitives", "http-safe.ts"));
  const extSrcDir = path.join(repoRoot, "extension", "src");

  const mcpTsFiles = walkFiles(mcpSrcDir, (f) => f.endsWith(".ts") || f.endsWith(".tsx"));
  const extTsFiles = walkFiles(extSrcDir, (f) => f.endsWith(".ts") || f.endsWith(".tsx"));

  for (const file of mcpTsFiles) {
    stats.tsFilesChecked++;
    const resolved = path.resolve(file);
    const src = fs.readFileSync(file, "utf-8");
    const rel = path.relative(repoRoot, file);
    const v = checkTypeScriptSource(rel, src, {
      enforceHttpOwner: resolved !== httpSafeFile,
      enforcePureCore: resolved.startsWith(mcpCoreDir + path.sep),
    });
    failures.push(...v);
  }

  for (const file of extTsFiles) {
    stats.tsFilesChecked++;
    const src = fs.readFileSync(file, "utf-8");
    const rel = path.relative(repoRoot, file);
    const v = checkTypeScriptSource(rel, src, {
      enforceHttpOwner: false,
      enforcePureCore: false,
    });
    failures.push(...v);
  }

  // 5. Lean 4 lexical checks over formal/lean/**/*.lean
  const leanDir = path.join(repoRoot, "formal", "lean");
  const leanFiles = walkFiles(leanDir, (f) => f.endsWith(".lean"));
  if (leanFiles.length === 0) {
    failures.push({
      file: "formal/lean",
      line: 1,
      col: 1,
      rule: "lean-present",
      detail: "No .lean files found in formal/lean",
    });
  }
  for (const file of leanFiles) {
    stats.leanFilesChecked++;
    const src = fs.readFileSync(file, "utf-8");
    const rel = path.relative(repoRoot, file);
    for (const hit of lexLeanAndFindForbiddenTokens(src)) {
      failures.push({
        file: rel,
        line: hit.line,
        col: 1,
        rule: "lean-no-forbidden-token",
        detail: `Forbidden Lean token '${hit.token}' (raw '${hit.raw}')`,
      });
    }
  }

  // 6. Hardcoded machine-local home path scan
  const textExtensions = new Set([
    ".ts",
    ".tsx",
    ".js",
    ".mjs",
    ".cjs",
    ".py",
    ".lean",
    ".tla",
    ".cfg",
    ".yml",
    ".yaml",
    ".json",
    ".md",
    ".toml",
    ".sh",
  ]);
  const repoFiles = walkFiles(repoRoot, (f) => {
    const base = path.basename(f);
    if (base === "package-lock.json") return false;
    return textExtensions.has(path.extname(f).toLowerCase());
  });
  for (const file of repoFiles) {
    stats.textFilesScannedForPaths++;
    const src = fs.readFileSync(file, "utf-8");
    const idx = src.indexOf(HARDCODED_HOME_PREFIX);
    if (idx !== -1) {
      failures.push({
        file: path.relative(repoRoot, file),
        line: getLineNumberFromOffset(src, idx),
        col: 1,
        rule: "no-hardcoded-home-path",
        detail: `Found hardcoded machine-local path prefix '${HARDCODED_HOME_PREFIX}'`,
      });
    }
  }

  // 7. Toolchain & TLA+ v1.7.4 pin checks
  const toolchainFile = path.join(repoRoot, "formal", "lean", "lean-toolchain");
  if (
    !fs.existsSync(toolchainFile) ||
    fs.readFileSync(toolchainFile, "utf-8").trim() !== "leanprover/lean4:v4.16.0"
  ) {
    failures.push({
      file: "formal/lean/lean-toolchain",
      line: 1,
      col: 1,
      rule: "lean-toolchain-pin",
      detail: "Expected leanprover/lean4:v4.16.0",
    });
  }

  for (const pinnedFile of [
    "scripts/run_tla.py",
    ".github/workflows/ci.yml",
  ]) {
    const full = path.join(repoRoot, pinnedFile);
    if (!fs.existsSync(full)) {
      failures.push({
        file: pinnedFile,
        line: 1,
        col: 1,
        rule: "tla-pin",
        detail: `Required file missing: ${pinnedFile}`,
      });
      continue;
    }
    const content = fs.readFileSync(full, "utf-8");
    if (!content.includes("tla2tools-v1.7.4.jar") || !content.includes(EXPECTED_TLA_SHA256)) {
      failures.push({
        file: pinnedFile,
        line: 1,
        col: 1,
        rule: "tla-pin",
        detail: `Missing pinned tla2tools-v1.7.4.jar or SHA256 ${EXPECTED_TLA_SHA256}`,
      });
    }
    if (pinnedFile === ".github/workflows/ci.yml" && !/permissions:\s*\n\s*contents:\s*read/.test(content)) {
      failures.push({
        file: pinnedFile,
        line: 1,
        col: 1,
        rule: "ci-permissions",
        detail: "CI workflow must declare `permissions: contents: read`",
      });
    }
  }

  // 8. Live Lean export drift check & AxiomAudit
  if (!skipSubprocesses) {
    try {
      execFileSync(
        process.execPath,
        [path.join(repoRoot, "scripts", "export_state_tables.mjs"), "--check"],
        { cwd: repoRoot, stdio: "pipe", encoding: "utf-8" }
      );
    } catch (err) {
      failures.push({
        file: "formal/lean/NotebooklmTables/Generated.lean",
        line: 1,
        col: 1,
        rule: "lean-export-sync",
        detail: `Lean table export drift check failed: ${err.stderr || err.message}`,
      });
    }

    const lakeBin = resolveLakeBinary();
    if (lakeBin) {
      try {
        execFileSync(lakeBin, ["env", "lean", "AxiomAudit.lean"], {
          cwd: leanDir,
          stdio: "pipe",
          encoding: "utf-8",
        });
      } catch (err) {
        failures.push({
          file: "formal/lean/AxiomAudit.lean",
          line: 1,
          col: 1,
          rule: "lean-axiom-audit",
          detail: `AxiomAudit failed: ${err.stdout || err.stderr || err.message}`,
        });
      }
    }
  }

  return { ok: failures.length === 0, failures, stats };
}

// CLI entry point
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runAllRatchets(REPO_ROOT);
  if (!result.ok) {
    console.error(`ARCHITECTURE RATCHETS FAILED (${result.failures.length} violation(s)):`);
    for (const f of result.failures) {
      console.error(`  [${f.rule}] ${f.file}:${f.line}:${f.col} — ${f.detail}`);
    }
    process.exit(1);
  }
  console.log(
    `ARCHITECTURE RATCHETS PASSED: ${result.stats.tsFilesChecked} TS/TSX files, ` +
      `${result.stats.leanFilesChecked} Lean files, ` +
      `${result.stats.textFilesScannedForPaths} files path-scanned, 0 violations.`
  );
}
