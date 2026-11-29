import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { JSDOM } from "jsdom";
import JSZip from "jszip";

import {
  sanitizeExportFilename,
  isHostExactOrSubdomain,
  isAllowedYouTubeHost,
  isSafeHttpUrl,
  isSafeHttpsUrl,
  isValidNotebookId,
  isAuthorizedRuntimeSender,
  isExtensionOriginSender,
  isActionAllowedForSender,
  readResponseTextWithCap,
} from "../src/lib/security";
import { generateSafeFilename, formatAllSources } from "../src/lib/formatters";
import { buildSourcesZip } from "../src/lib/export";
import {
  extractVideoId,
  isYouTubeVideo,
  isYouTubePlaylist,
  isYouTubeChannel,
  isYouTubeSearch,
} from "../src/lib/youtube";
import { hasParser, detectAndParse } from "../src/lib/parsers";
import { getNotebookLMURLWithAccount, listGoogleAccounts } from "../src/lib/accounts";
import { parseRSSFeed } from "../src/lib/bulkImport";
import { isValidURL, parseURLList } from "../src/lib/utils";
import { htmlToMarkdown } from "../src/lib/extraction";
import { getUsageStats, trackImport } from "../src/lib/analytics";
import { NotebookDropdown } from "../src/content-scripts/ui/dropdown";
import { NotebookLMButton } from "../src/content-scripts/ui/button";
import { stateManager } from "../src/content-scripts/utils/state";

function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Extension Security & Chaos Hardening", () => {
  it("blocks JSZip zip-slip, Windows reserved names, control chars, and collisions across 100 fuzzed filenames", async () => {
    const rng = createRng(0xc0ffee42);
    const hostileNames = [
      "../../../etc/passwd",
      "..\\..\\windows\\system32\\cmd.exe",
      "/etc/shadow",
      "\\\\server\\share\\file",
      "CON",
      "con",
      "PRN",
      "AUX",
      "NUL",
      "COM1",
      "LPT9",
      "..",
      ".",
      ".hidden_dotfile",
      "a\0b\x01\x1fc",
      "same_name",
      "same_name",
      "same/name",
      "same\\name",
      "x".repeat(400),
    ];

    const alphabet = ["../", "..\\", "/", "\\", "\0", ".", "CON", "a", " ", "<", ">", ":", "|", "?", "*"];
    while (hostileNames.length < 100) {
      let s = "";
      const parts = 2 + Math.floor(rng() * 8);
      for (let i = 0; i < parts; i++) {
        s += alphabet[Math.floor(rng() * alphabet.length)];
      }
      hostileNames.push(s);
    }

    const sources = hostileNames.map((name, idx) => ({
      id: `src-${idx}`,
      name,
      snippets: [`Snippet body #${idx}`],
    }));

    const formatted = formatAllSources(sources, "md");
    assert.equal(formatted.size, sources.length, "All colliding filenames must deduplicate without loss");

    const { zip, zipFilename } = buildSourcesZip(sources, {
      format: "md",
      notebookName: "../../evil\\..\\notebook",
    });
    assert.ok(!zipFilename.includes("..") && !zipFilename.includes("/") && !zipFilename.includes("\\"));
    const zipBytes = await zip.generateAsync({ type: "uint8array" });
    const reopened = await JSZip.loadAsync(zipBytes);
    const entryNames = Object.keys(reopened.files);

    assert.equal(entryNames.length, sources.length + 1); // sources + README.txt
    const reservedWin = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
    for (const entry of entryNames) {
      assert.ok(!entry.includes(".."), `Zip-slip '..' found in entry: ${entry}`);
      assert.ok(!entry.includes("/"), `Path separator '/' found in entry: ${entry}`);
      assert.ok(!entry.includes("\\"), `Path separator '\\' found in entry: ${entry}`);
      assert.ok(!entry.startsWith("."), `Leading dot found in entry: ${entry}`);
      assert.ok(!/[\x00-\x1f\x7f]/.test(entry), `Control char found in entry: ${entry}`);
      const stem = entry.replace(/\.(md|txt)$/i, "");
      assert.ok(!reservedWin.test(stem), `Windows reserved device name leaked: ${entry}`);
    }

    const sanitized = sanitizeExportFilename("../evil/../../etc/passwd");
    assert.ok(!sanitized.includes("..") && !sanitized.includes("/") && !sanitized.includes("\\"));
    assert.ok(!generateSafeFilename("CON", "txt").toLowerCase().startsWith("con."));
  });

  it("prevents DOM XSS in NotebookDropdown & NotebookLMButton and cleans up listeners on destroy()", () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "https://chatgpt.com/c/test",
    });

    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevNode = globalThis.Node;
    const prevElement = globalThis.Element;
    const prevHTMLElement = globalThis.HTMLElement;
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;

    try {
      (globalThis as unknown as { window: unknown }).window = dom.window;
      (globalThis as unknown as { document: unknown }).document = dom.window.document;
      (globalThis as unknown as { Node: unknown }).Node = dom.window.Node;
      (globalThis as unknown as { Element: unknown }).Element = dom.window.Element;
      (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = dom.window.HTMLElement;
      (globalThis as unknown as { chrome: unknown }).chrome = {
        runtime: {
          sendMessage: async () => ({ success: true, notebooks: [] }),
        },
      };

      const dropdown = new NotebookDropdown({
        onCreateNew: async () => undefined,
        onSelectExisting: async () => undefined,
      });
      const el = dropdown.getElement();
      dom.window.document.body.appendChild(el);

      const xssPayloads = [
        {
          id: 'nb-1" onclick="window.__xss=1',
          title: '<img src=x onerror="window.__xss=2"><script>window.__xss=3</script>',
          emoji: '<svg onload="window.__xss=4">',
          sourceCount: 5,
        },
        {
          id: "nb-2",
          title: '"><iframe src="javascript:alert(1)"></iframe>',
          emoji: "📓",
          sourceCount: 1,
        },
      ];

      dropdown.setNotebooksForRender(xssPayloads);
      dropdown.open();

      // Verify ZERO injected executable elements or inline event handler attributes
      assert.equal(el.querySelectorAll("script, img, iframe").length, 0);
      for (const node of el.querySelectorAll("*")) {
        for (const attr of Array.from(node.attributes)) {
          assert.ok(
            !attr.name.toLowerCase().startsWith("on"),
            `Inline event attribute ${attr.name} found on <${node.tagName}>`
          );
        }
      }
      // Payload must appear strictly as inert text
      assert.ok(el.textContent?.includes('<img src=x onerror="window.__xss=2">'));

      // Trigger destroy() and verify clean removal + listener detach
      dropdown.destroy();
      assert.equal(dom.window.document.body.contains(el), false);
      // Clicking document after destroy must not throw or reopen
      dom.window.document.body.click();

      // Test NotebookLMButton pure DOM + destroy() unsubscription
      const button = new NotebookLMButton({
        onClick: () => undefined,
      });
      const btnEl = button.getElement();
      dom.window.document.body.appendChild(btnEl);

      stateManager.set("buttonState", "loading");
      stateManager.set("buttonState", "success");
      stateManager.set("buttonState", "error");
      assert.equal(btnEl.querySelectorAll("script, img, iframe").length, 0);
      assert.equal(btnEl.querySelectorAll("svg").length, 1);

      button.destroy();
      assert.equal(dom.window.document.body.contains(btnEl), false);
      stateManager.reset();
    } finally {
      (globalThis as unknown as { window: unknown }).window = prevWindow;
      (globalThis as unknown as { document: unknown }).document = prevDocument;
      (globalThis as unknown as { Node: unknown }).Node = prevNode;
      (globalThis as unknown as { Element: unknown }).Element = prevElement;
      (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = prevHTMLElement;
      (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });

  it("blocks host spoofing, dangerous URL schemes, account URL hijacking, HTML script injection, and prototype keys", async () => {
    // 1. Host exact/subdomain matching
    assert.equal(isHostExactOrSubdomain("notion.so", ["notion.so"]), true);
    assert.equal(isHostExactOrSubdomain("team.notion.so", ["notion.so"]), true);
    assert.equal(isHostExactOrSubdomain("evil-notion.so", ["notion.so"]), false);
    assert.equal(isHostExactOrSubdomain("notion.so.attacker.com", ["notion.so"]), false);

    assert.equal(isAllowedYouTubeHost("www.youtube.com"), true);
    assert.equal(isAllowedYouTubeHost("youtu.be"), true);
    assert.equal(isAllowedYouTubeHost("youtube.com.evil.com"), false);
    assert.equal(isAllowedYouTubeHost("evil-youtube.com"), false);

    // 2. Parsers reject spoofed domains
    assert.equal(hasParser("https://evil-notion.so/page"), false);
    assert.equal(hasParser("https://notion.so.evil.com/page"), false);
    assert.equal(hasParser("https://chatgpt.com.evil.org/c/1"), false);
    assert.equal(hasParser("javascript://chatgpt.com/%0aalert(1)"), false);
    const emptyDom = new JSDOM("<html><body><p>hi</p></body></html>");
    assert.equal(detectAndParse("https://evil-notion.so/page", emptyDom.window.document), null);

    // 3. YouTube parser rejects spoofed hosts & invalid IDs
    assert.equal(extractVideoId("https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ"), null);
    assert.equal(extractVideoId("javascript://youtube.com/watch?v=dQw4w9WgXcQ"), null);
    assert.equal(extractVideoId("https://youtu.be/short"), null);
    assert.equal(isYouTubeVideo("https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ"), false);
    assert.equal(isYouTubePlaylist("https://evil-youtube.com/playlist?list=PL123"), false);
    assert.equal(isYouTubeChannel("https://youtube.com.evil.com/@chan"), false);
    assert.equal(isYouTubeSearch("https://youtube.com.evil.com/results?search_query=a"), false);

    // 4. Scheme & ID validation
    assert.equal(isSafeHttpUrl("https://example.com"), true);
    assert.equal(isSafeHttpUrl("http://example.com"), true);
    assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
    assert.equal(isSafeHttpUrl("data:text/html,<script>alert(1)</script>"), false);
    assert.equal(isSafeHttpUrl("file:///etc/passwd"), false);
    assert.equal(isSafeHttpsUrl("http://example.com"), false);
    assert.equal(isValidURL("javascript:alert(1)"), false);
    assert.equal(isValidURL("file:///etc/passwd"), false);
    assert.deepEqual(
      parseURLList("https://ok.com\njavascript:alert(1)\nfile:///etc/passwd\nhttp://good.org"),
      ["https://ok.com", "http://good.org"]
    );
    assert.equal(isValidNotebookId("abc-123_XYZ"), true);
    assert.equal(isValidNotebookId("../etc/passwd"), false);
    assert.equal(isValidNotebookId("nb?evil=1"), false);

    // 5. Account URL origin pinning (strictly rejects cross-origin redirect attempts)
    assert.throws(
      () => getNotebookLMURLWithAccount("https://evil.com/phish", "0"),
      /notebooklm\.google\.com/i
    );
    assert.throws(
      () => getNotebookLMURLWithAccount("//evil.com/phish", "2"),
      /notebooklm\.google\.com/i
    );
    const pinned3 = getNotebookLMURLWithAccount("/notebook/nb1", "0&evil=1");
    assert.ok(pinned3.startsWith("https://notebooklm.google.com/notebook/nb1"));
    assert.ok(!pinned3.includes("evil=1"));

    // 6. Pure htmlToMarkdown strips script/style with zero innerHTML execution
    const md = htmlToMarkdown(
      '<script>alert("xss")</script><style>.a{color:red}</style><h1>Title</h1><p>Hello &amp; <strong>world</strong></p>'
    );
    assert.ok(!md.includes("alert("));
    assert.ok(!md.includes("color:red"));
    assert.ok(md.includes("# Title"));
    assert.ok(md.includes("Hello & **world**"));

    // 7. Analytics Object.prototype key safety
    const store = new Map<string, unknown>([
      [
        "usageStats",
        JSON.parse(
          '{"importCount":5,"exportCount":0,"notebooksCreated":1,"streakCurrent":1,"streakLongest":1,"dailyImports":{"__proto__":999,"constructor":999,"2026-01-01":3},"milestones":{"__proto__":true}}'
        ),
      ],
    ]);
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    try {
      const syncStore = new Map<string, unknown>();
      (globalThis as unknown as { chrome: unknown }).chrome = {
        storage: {
          local: {
            get: async (k: string) => (store.has(k) ? { [k]: store.get(k) } : {}),
            set: async (obj: Record<string, unknown>) => {
              for (const [k, v] of Object.entries(obj)) store.set(k, v);
            },
          },
          sync: {
            get: async (k: string) => (syncStore.has(k) ? { [k]: syncStore.get(k) } : {}),
            set: async (obj: Record<string, unknown>) => {
              for (const [k, v] of Object.entries(obj)) syncStore.set(k, v);
            },
          },
        },
      };
      const stats = await getUsageStats();
      assert.equal(stats.importCount, 5);
      assert.equal(Object.hasOwn(stats.dailyImports, "__proto__"), false);
      assert.equal(Object.hasOwn(stats.dailyImports, "constructor"), false);
      await trackImport(1);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
    } finally {
      (globalThis as unknown as { chrome: unknown }).chrome = prevChrome;
    }
  });

  it("Finding #1: emits classic self-contained MV3 content script bundle with ZERO ESM import/export statements", () => {
    const extRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(extRoot, "manifest.json"), "utf8")
    ) as { content_scripts?: Array<{ js?: string[]; css?: string[] }> };

    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "notebooklm-ext-content-"));
    try {
      const viteBin = path.join(extRoot, "node_modules", ".bin", "vite");
      execFileSync(
        viteBin,
        ["build", "--config", "vite.content.config.ts", "--outDir", tmpOut],
        { cwd: extRoot, stdio: "pipe" }
      );

      const scripts = (manifest.content_scripts ?? []).flatMap((cs) => cs.js ?? []);
      assert.ok(scripts.length >= 1, "manifest.json must declare at least one content script");

      const checkBundle = (bundlePath: string) => {
        assert.ok(fs.existsSync(bundlePath), `Missing built content script: ${bundlePath}`);
        const code = fs.readFileSync(bundlePath, "utf8");
        assert.ok(code.length > 100, "Built content script must be non-empty");

        // AST check: zero ESM import/export declarations or dynamic imports
        const sf = ts.createSourceFile(
          bundlePath,
          code,
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.JS
        );
        const esmHits: string[] = [];
        const walk = (node: ts.Node) => {
          if (
            ts.isImportDeclaration(node) ||
            ts.isExportDeclaration(node) ||
            ts.isExportAssignment(node)
          ) {
            esmHits.push(ts.SyntaxKind[node.kind]);
          }
          if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword
          ) {
            esmHits.push("DynamicImport");
          }
          ts.forEachChild(node, walk);
        };
        walk(sf);
        assert.deepEqual(esmHits, [], `Classic content script leaked ESM syntax: ${esmHits.join(", ")}`);

        // Parse as classic (non-module) V8 Script — throws SyntaxError if any top-level import/export exists
        assert.doesNotThrow(() => new vm.Script(code, { filename: bundlePath }));
      };

      for (const relJs of scripts) {
        checkBundle(path.join(tmpOut, relJs));
        const distPath = path.join(extRoot, "dist", relJs);
        if (fs.existsSync(distPath)) {
          checkBundle(distPath);
        }
      }

      const cssFiles = (manifest.content_scripts ?? []).flatMap((cs) => cs.css ?? []);
      for (const relCss of cssFiles) {
        assert.ok(
          fs.existsSync(path.join(tmpOut, relCss)),
          `Missing built content CSS: ${relCss}`
        );
      }
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it("Finding #8: fails closed on missing sender.id and gates privileged actions away from web-tab content scripts", () => {
    const extId = "abcdefghijklmnopabcdefghijklmnop";
    const extBase = `chrome-extension://${extId}/`;

    // Fail-closed on missing sender.id or missing runtimeId
    assert.equal(isAuthorizedRuntimeSender({}, extId), false);
    assert.equal(isAuthorizedRuntimeSender({ id: undefined }, extId), false);
    assert.equal(isAuthorizedRuntimeSender({ id: "" }, extId), false);
    assert.equal(isAuthorizedRuntimeSender({ id: "other-ext" }, extId), false);
    assert.equal(isAuthorizedRuntimeSender({ id: extId }, undefined), false);
    assert.equal(isAuthorizedRuntimeSender({ id: extId }, ""), false);
    assert.equal(isAuthorizedRuntimeSender({ id: extId }, extId), true);

    // Extension popup origin (no tab, chrome-extension:// URL)
    const popupSender = { id: extId, url: `${extBase}popup.html` };
    assert.equal(isExtensionOriginSender(popupSender, extId, extBase), true);
    assert.equal(isActionAllowedForSender("getAllTabs", popupSender, extId, extBase), true);
    assert.equal(isActionAllowedForSender("deleteNotebook", popupSender, extId, extBase), true);
    assert.equal(isActionAllowedForSender("updateSettings", popupSender, extId, extBase), true);

    // Web-tab content script sender (has tab, https:// URL)
    const tabSender = { id: extId, tab: { id: 42 }, url: "https://evil.example/page" };
    assert.equal(isExtensionOriginSender(tabSender, extId, extBase), false);
    // Allowed content-script actions
    for (const allowed of [
      "listNotebooks",
      "createNotebook",
      "addSource",
      "elementPicked",
      "trackImport",
      "trackNotebookCreated",
    ]) {
      assert.equal(
        isActionAllowedForSender(allowed, tabSender, extId, extBase),
        true,
        `Content script should be allowed to call ${allowed}`
      );
    }
    // Blocked privileged actions from content scripts
    for (const privileged of [
      "getAllTabs",
      "deleteNotebook",
      "updateSettings",
      "getSettings",
      "getNotebookSources",
      "pollNotebookStatus",
      "extractContent",
      "extractSelection",
      "startElementPicker",
      "getPendingSelection",
      "getPendingElement",
    ]) {
      assert.equal(
        isActionAllowedForSender(privileged, tabSender, extId, extBase),
        false,
        `Content script must NOT invoke privileged action ${privileged}`
      );
    }
    // Missing sender.id cannot invoke ANY action (not even content-script actions)
    assert.equal(
      isActionAllowedForSender("listNotebooks", { url: `${extBase}popup.html` }, extId, extBase),
      false
    );
  });

  it("Finding #9: blocks Windows reserved stems with extensions/spaces, enforces surrogate-safe <=255 UTF-8 bytes, and prevents README.txt ZIP overwrite", async () => {
    const reservedWin = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
    for (const [raw, ext] of [
      ["CON.txt", undefined],
      ["CON.txt", "md"],
      ["NUL.foo", "md"],
      ["CON .txt", undefined],
      ["CON .txt", "md"],
      ["COM1.backup", "txt"],
      ["LPT9 . ", "json"],
    ] as const) {
      const sanitized = sanitizeExportFilename(raw, ext);
      const firstStem = sanitized.split(".")[0];
      assert.ok(
        !reservedWin.test(firstStem),
        `Windows reserved device stem leaked for (${raw}, ${ext}) -> ${sanitized}`
      );
    }

    // UTF-8 byte length <= 255 for multi-byte CJK & emoji
    const cjk = sanitizeExportFilename("中".repeat(100), "md");
    assert.ok(Buffer.byteLength(cjk, "utf8") <= 255, `CJK filename exceeded 255 UTF-8 bytes: ${Buffer.byteLength(cjk, "utf8")}`);

    const emoji = sanitizeExportFilename(`a${"😀".repeat(60)}`, "md");
    assert.ok(Buffer.byteLength(emoji, "utf8") <= 255, `Emoji filename exceeded 255 UTF-8 bytes: ${Buffer.byteLength(emoji, "utf8")}`);
    // Verify ZERO lone surrogates in resulting UTF-16 string
    for (let i = 0; i < emoji.length; i++) {
      const code = emoji.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = emoji.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, `Unpaired high surrogate at index ${i}`);
        i++;
      } else {
        assert.ok(!(code >= 0xdc00 && code <= 0xdfff), `Unpaired low surrogate at index ${i}`);
      }
    }

    // README.txt collision in buildSourcesZip must NOT overwrite user's README source
    const { zip, entryNames } = buildSourcesZip(
      [{ id: "1", name: "README", snippets: ["important user notes"] }],
      { format: "txt", notebookName: "TestNB" }
    );
    assert.equal(new Set(entryNames).size, entryNames.length, "ZIP entry names must be unique");
    assert.ok(entryNames.includes("README.txt"));
    assert.ok(entryNames.includes("README_2.txt"));
    const reopened = await JSZip.loadAsync(await zip.generateAsync({ type: "uint8array" }));
    const userNotes = await reopened.file("README_2.txt")?.async("string");
    const manifestTxt = await reopened.file("README.txt")?.async("string");
    assert.ok(userNotes?.includes("important user notes"));
    assert.ok(manifestTxt?.includes("NotebookLM Export"));
  });

  it("Finding #15 & #20: rejects trailing-dot/multi-dot hostnames and enforces manual redirects + byte caps in accounts/bulkImport", async () => {
    assert.equal(isAllowedYouTubeHost("www.youtube.com."), false);
    assert.equal(isHostExactOrSubdomain("chatgpt.com.", ["chatgpt.com"]), false);
    assert.equal(isSafeHttpsUrl("https://notebooklm.google.com."), false);
    assert.equal(isSafeHttpUrl("http://example.com."), false);
    assert.equal(isSafeHttpUrl("http://localhost../"), false);

    // Streaming byte cap cancels oversized chunked reader
    let cancelled = false;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64).fill(65));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fakeOversizedResp = new Response(oversizedStream, { status: 200 });
    await assert.rejects(
      () => readResponseTextWithCap(fakeOversizedResp, 100),
      /exceeded maximum allowed size/i
    );
    assert.equal(cancelled, true);

    // Verify accounts.ts and bulkImport.ts enforce redirect: 'manual' and reject 302 redirects
    const prevFetch = globalThis.fetch;
    const seenRedirects: Array<string | undefined> = [];
    try {
      (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
        _input: RequestInfo | URL,
        init?: RequestInit
      ) => {
        seenRedirects.push(init?.redirect);
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/redirect" },
        });
      }) as typeof fetch;

      const acctRes = await listGoogleAccounts();
      assert.equal(acctRes.accounts.length, 0);
      assert.ok(acctRes.error?.toLowerCase().includes("redirect"));

      await assert.rejects(
        () => parseRSSFeed("https://example.com/feed.xml"),
        /redirect/i
      );

      assert.deepEqual(seenRedirects, ["manual", "manual"]);
    } finally {
      (globalThis as unknown as { fetch: typeof fetch }).fetch = prevFetch;
    }
  });
});
