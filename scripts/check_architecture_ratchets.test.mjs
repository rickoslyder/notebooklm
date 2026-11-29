import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  checkTypeScriptSource,
  lexLeanAndFindForbiddenTokens,
  runAllRatchets,
} from "./check_architecture_ratchets.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("Architecture Ratchets: TypeScript AST Rules", () => {
  it("flags explicit `any` while ignoring comments and strings mentioning `any`", () => {
    const clean = `
      // Never use any here
      const note = "explicit any is banned";
      export function ok(x: unknown): string { return String(x); }
    `;
    assert.deepEqual(checkTypeScriptSource("mcp/src/ok.ts", clean), []);

    const bad = `
      export function bad(x: any): unknown { return x as any; }
    `;
    const hits = checkTypeScriptSource("mcp/src/bad.ts", bad);
    assert.equal(hits.filter((h) => h.rule === "no-explicit-any").length, 2);
  });

  it("flags innerHTML, outerHTML, dangerouslySetInnerHTML, eval, new Function, and document.write", () => {
    const badTsx = `
      export function Bad(el: HTMLElement, html: string) {
        el.innerHTML = html;
        el["outerHTML"] = html;
        eval("1+1");
        new Function("return 1")();
        globalThis.eval("2");
        document.write(html);
        return <div dangerouslySetInnerHTML={{ __html: html }} />;
      }
    `;
    const hits = checkTypeScriptSource("extension/src/bad.tsx", badTsx);
    assert.ok(hits.some((h) => h.detail.includes("innerHTML")));
    assert.ok(hits.some((h) => h.detail.includes("outerHTML")));
    assert.ok(hits.some((h) => h.detail.includes("dangerouslySetInnerHTML")));
    assert.ok(hits.some((h) => h.detail.includes("eval()")));
    assert.ok(hits.some((h) => h.detail.includes("new Function()")));
    assert.ok(hits.some((h) => h.detail.includes("globalThis.eval")));
    assert.ok(hits.some((h) => h.detail.includes("document.write")));
  });

  it("enforces raw fetch ownership and pure Layer-0 core import boundary", () => {
    const rawFetch = `
      export async function load() {
        await fetch("https://example.com");
        await globalThis.fetch("https://example.com");
      }
    `;
    const fetchHits = checkTypeScriptSource("mcp/src/other.ts", rawFetch, {
      enforceHttpOwner: true,
    });
    assert.equal(fetchHits.filter((h) => h.rule === "no-raw-fetch").length, 2);

    // Type-only reference to `typeof fetch` must NOT false-positive
    const typeOnlyFetch = `
      export interface Opts { fetchImpl?: typeof fetch; }
    `;
    assert.deepEqual(
      checkTypeScriptSource("mcp/src/types.ts", typeOnlyFetch, { enforceHttpOwner: true }),
      []
    );

    // Core I/O import ban
    const impureCore = `
      import fs from "node:fs";
      export function read() { return fs.existsSync("a"); }
    `;
    const coreHits = checkTypeScriptSource("mcp/src/core/bad.ts", impureCore, {
      enforcePureCore: true,
    });
    assert.equal(coreHits.filter((h) => h.rule === "pure-core-no-io").length, 1);

    const pureCore = `
      import { x } from "./other.js";
      export const y = x;
    `;
    assert.deepEqual(
      checkTypeScriptSource("mcp/src/core/good.ts", pureCore, { enforcePureCore: true }),
      []
    );
  });

  it("Finding #13: catches all 10 reproduced TypeScript AST ratchet bypasses", () => {
    const bypassProbes = [
      {
        label: "insertAdjacentHTML",
        code: `export function a(el: HTMLElement, u: string) { el.insertAdjacentHTML("beforeend", u); }`,
        expectedRule: "no-xss-sink",
      },
      {
        label: "JSX spread dangerouslySetInnerHTML",
        code: `export function B() { const p = { dangerouslySetInnerHTML: { __html: "<img/>" } }; return <div {...p} />; }`,
        expectedRule: "no-xss-sink",
        tsx: true,
      },
      {
        label: "(globalThis).fetch",
        code: `export function c() { return (globalThis).fetch("https://evil.com"); }`,
        expectedRule: "no-raw-fetch",
        enforceHttpOwner: true,
      },
      {
        label: 'globalThis["fetch"]',
        code: `export function d() { return globalThis["fetch"]("https://evil.com"); }`,
        expectedRule: "no-raw-fetch",
        enforceHttpOwner: true,
      },
      {
        label: "const f = fetch",
        code: `export function e() { const f = fetch; return f("https://evil.com"); }`,
        expectedRule: "no-raw-fetch",
        enforceHttpOwner: true,
      },
      {
        label: 'window["eval"]',
        code: `export function f() { return window["eval"]("1+1"); }`,
        expectedRule: "no-dynamic-code",
      },
      {
        label: "(0, eval)",
        code: `export function g() { return (0, eval)("1+1"); }`,
        expectedRule: "no-dynamic-code",
      },
      {
        label: "const F = Function",
        code: `export function h() { const F = Function; return new F("return 1")(); }`,
        expectedRule: "no-dynamic-code",
      },
      {
        label: "new self.Function",
        code: `export function i() { return new self.Function("return 1")(); }`,
        expectedRule: "no-dynamic-code",
      },
      {
        label: 'new globalThis["Function"]',
        code: `export function j() { return new globalThis["Function"]("return 1")(); }`,
        expectedRule: "no-dynamic-code",
      },
      {
        label: "destructuring fetch from globalThis",
        code: `export function k() { const { fetch: fn } = globalThis; return fn("https://evil.com"); }`,
        expectedRule: "no-raw-fetch",
        enforceHttpOwner: true,
      },
      {
        label: "iframe srcdoc & createContextualFragment",
        code: `export function m(f: HTMLIFrameElement, r: Range, s: string) { f.srcdoc = s; return r.createContextualFragment(s); }`,
        expectedRule: "no-xss-sink",
      },
    ];

    for (const probe of bypassProbes) {
      const file = probe.tsx ? "extension/src/probe.tsx" : "mcp/src/probe.ts";
      const hits = checkTypeScriptSource(file, probe.code, {
        enforceHttpOwner: Boolean(probe.enforceHttpOwner),
      });
      assert.ok(
        hits.some((h) => h.rule === probe.expectedRule),
        `Bypass probe "${probe.label}" was NOT caught (expected rule ${probe.expectedRule}, got ${JSON.stringify(hits)})`
      );
    }
  });
});

describe("Architecture Ratchets: Lean 4 Lexical Scanner", () => {
  it("ignores forbidden words in line comments, nested block comments, strings, raw strings, and char literals", () => {
    const safeLean = [
      "-- sorry axiom native_decide sorryAx ofReduceBool trustCompiler",
      "/- outer /- nested sorry axiom -/ still commented native_decide -/",
      'def s1 : String := "sorry \\"axiom\\" \\x22 native_decide"',
      'def s2 : String := r#"sorry axiom native_decide "quoted" still raw"#',
      'def s3 : String := r##"sorry "# still raw axiom"##',
      "def c1 : Char := '\"'",
      "def c2 : Char := '\\''",
      "def c3 : Char := '\\x22'",
      "def ok (s' : Nat) : Nat := s' + 1",
    ].join("\n");

    assert.deepEqual(lexLeanAndFindForbiddenTokens(safeLean), []);
  });

  it("CATCHES forbidden tokens inside s!\"...{...}\" interpolated expressions WITHOUT blanking interpolations", () => {
    const sneakyInterp = `
      def bad : String := s!"hello {sorry} world"
      def badNested : String := s!"nested {let x := "safe"; native_decide}"
      def safeInterp : String := s!"sorry in static text {1 + 2} axiom in static text"
    `;
    const hits = lexLeanAndFindForbiddenTokens(sneakyInterp);
    assert.deepEqual(
      hits.map((h) => h.token),
      ["sorry", "native_decide"]
    );
  });

  it("CATCHES bare, qualified, and guillemet-escaped forbidden Lean tokens", () => {
    const sneakyCode = [
      "theorem t1 : True := sorry",
      "axiom cheat : False",
      "theorem t2 : 1 = 1 := by native_decide",
      "def f := Lean.ofReduceBool",
      "def g := sorryAx",
      "def h := trustCompiler",
      "def k := «sorry»",
    ].join("\n");
    const hits = lexLeanAndFindForbiddenTokens(sneakyCode);
    assert.deepEqual(
      hits.map((h) => h.token),
      ["sorry", "axiom", "native_decide", "ofReduceBool", "sorryAx", "trustCompiler", "sorry"]
    );
  });

  it("Finding #4: catches admit, example, whitespace s! \"...\", m! \"...\", and f!\"...\" interpolations in Lean lexer AND rejects private/opaque/example bypasses in Lean build & AxiomAudit", () => {
    const bypassLean = [
      "private theorem sneaky_private_admit : False := by admit",
      "opaque sneaky_opaque_admit : False := by admit",
      "example : False := by admit",
      'private def sneaky_s_space : String := s! "{(by sorry : Nat)}"',
      'private def sneaky_m_newline : String := m!\n"{(by admit : Nat)}"',
      'private def sneaky_f_interp : Std.Format := f!"{(by sorry : Nat)}"',
    ].join("\n");
    const hits = lexLeanAndFindForbiddenTokens(bypassLean);
    assert.deepEqual(
      hits.map((h) => h.token),
      ["admit", "admit", "example", "admit", "sorry", "admit", "sorry"]
    );

    // Live Lean 4.16.0 AxiomAudit & -DwarningAsError=true adversarial verification in isolated temp copy
    const lakeBin = path.join(process.env.HOME || "", ".elan", "bin", "lake");
    if (fs.existsSync(lakeBin)) {
      const leanSrc = path.join(REPO_ROOT, "formal", "lean");
      const tmpLean = fs.mkdtempSync(path.join(os.tmpdir(), "notebooklm-lean-audit-"));
      try {
        fs.cpSync(leanSrc, tmpLean, {
          recursive: true,
          filter: (src) => !src.includes(`${path.sep}.lake`),
        });

        const theoremsPath = path.join(tmpLean, "NotebooklmTables", "Theorems.lean");
        const origTheorems = fs.readFileSync(theoremsPath, "utf-8");

        // Probe A: anonymous `example : False := by admit` MUST fail `lake build` (-DwarningAsError=true)
        fs.writeFileSync(
          theoremsPath,
          `${origTheorems}\nexample : False := by admit\n`,
          "utf-8"
        );
        assert.throws(
          () => execFileSync(lakeBin, ["build"], { cwd: tmpLean, stdio: "pipe" }),
          "lake build with -DwarningAsError=true must reject anonymous example using admit/sorry"
        );

        // Probe B: clean `opaque` + `private theorem` using sorry MUST fail AxiomAudit even if compiled without warningAsError
        const lakefilePath = path.join(tmpLean, "lakefile.toml");
        fs.writeFileSync(
          lakefilePath,
          'name = "notebooklm_tables"\ndefaultTargets = ["NotebooklmTables"]\n\n[[lean_lib]]\nname = "NotebooklmTables"\n',
          "utf-8"
        );
        fs.writeFileSync(
          theoremsPath,
          [
            origTheorems,
            "private theorem sneaky_private_sorry : False := by admit",
            "opaque sneaky_opaque_val : Nat := 1",
            "end NotebooklmTables",
            "theorem sneaky_root_ns : False := by admit",
            "namespace NotebooklmTables",
          ].join("\n"),
          "utf-8"
        );
        // Strip the trailing `end NotebooklmTables` from origTheorems before appending cleanly
        const withoutEnd = origTheorems.replace(/end NotebooklmTables\s*$/, "");
        fs.writeFileSync(
          theoremsPath,
          [
            withoutEnd,
            "private theorem sneaky_private_sorry : False := by admit",
            "opaque sneaky_opaque_val : Nat := 1",
            "end NotebooklmTables",
            "theorem sneaky_root_ns : False := by admit",
          ].join("\n"),
          "utf-8"
        );
        execFileSync(lakeBin, ["build"], { cwd: tmpLean, stdio: "pipe" });
        let auditOutput = "";
        let auditFailed = false;
        try {
          execFileSync(lakeBin, ["env", "lean", "AxiomAudit.lean"], {
            cwd: tmpLean,
            stdio: "pipe",
            encoding: "utf-8",
          });
        } catch (err) {
          auditFailed = true;
          auditOutput = String(err.stdout || "") + String(err.stderr || "");
        }
        assert.equal(auditFailed, true, "AxiomAudit MUST reject private/opaque/root-namespace bypasses");
        assert.ok(auditOutput.includes("sneaky_private_sorry"), `Missing private theorem in audit output: ${auditOutput}`);
        assert.ok(auditOutput.includes("sneaky_opaque_val"), `Missing opaque decl in audit output: ${auditOutput}`);
        assert.ok(auditOutput.includes("sneaky_root_ns"), `Missing root-namespace theorem in audit output: ${auditOutput}`);
      } finally {
        fs.rmSync(tmpLean, { recursive: true, force: true });
      }
    }
  });

  it("passes cleanly across the entire live repository", () => {
    const result = runAllRatchets();
    assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
    assert.ok(result.stats.tsFilesChecked >= 30);
    assert.ok(result.stats.leanFilesChecked >= 4);
  });
});
