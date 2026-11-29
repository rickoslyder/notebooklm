import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  checkTypeScriptSource,
  lexLeanAndFindForbiddenTokens,
  runAllRatchets,
} from "./check_architecture_ratchets.mjs";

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

  it("passes cleanly across the entire live repository", () => {
    const result = runAllRatchets();
    assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
    assert.ok(result.stats.tsFilesChecked >= 30);
    assert.ok(result.stats.leanFilesChecked >= 4);
  });
});
