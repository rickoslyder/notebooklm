import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import JSZip from "jszip";

import {
  sanitizeExportFilename,
  isHostExactOrSubdomain,
  isAllowedYouTubeHost,
  isSafeHttpUrl,
  isSafeHttpsUrl,
  isValidNotebookId,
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
import { getNotebookLMURLWithAccount } from "../src/lib/accounts";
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
});
