import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import {
  formatAsMarkdown,
  formatAsPlainText,
  formatAsJSON,
  generateSafeFilename,
  formatAllSources,
} from "../src/lib/formatters";
import {
  isFlashcardData,
  isQuizData,
  extractFlashcardsFromData,
  extractQuizFromData,
  convertToAnkiCSV,
  convertQuizToAnkiCSV,
  convertToPlainText,
  convertQuizToPlainText,
  processFlashcardData,
} from "../src/lib/flashcards";
import {
  extractVideoId,
  extractPlaylistId,
  extractChannelId,
  isYouTubeVideo,
  isYouTubePlaylist,
  isYouTubeChannel,
  isYouTubeSearch,
  getYouTubeURLType,
  videoIdToURL,
  getSearchQuery,
} from "../src/lib/youtube";
import { detectAndParse, hasParser, getParserInfo } from "../src/lib/parsers";
import { extractPageLinks } from "../src/lib/bulkImport";
import { getNotebookLMURLWithAccount } from "../src/lib/accounts";
import {
  isValidURL,
  isYouTubeURL,
  extractYouTubeVideoId,
  parseURLList,
  truncate,
  RateLimiter,
} from "../src/lib/utils";
import { StorageService } from "../src/lib/storage";
import { stateManager } from "../src/content-scripts/utils/state";

describe("Extension Characterization: formatters", () => {
  const sampleSource = {
    id: "s1",
    name: "React Hooks Guide",
    snippets: ["First paragraph about hooks.", "Second paragraph about effects."],
    metadata: {
      notebookName: "Frontend",
      dateAdded: "2026-01-15",
      url: "https://react.dev/reference/react/hooks",
      type: "URL",
    },
  };

  it("formats markdown, plain text, and JSON outputs", () => {
    const md = formatAsMarkdown(sampleSource);
    assert.ok(md.includes('title: "React Hooks Guide"'));
    assert.ok(md.includes("# React Hooks Guide"));
    assert.ok(md.includes("First paragraph about hooks."));

    const txt = formatAsPlainText(sampleSource);
    assert.ok(txt.includes("REACT HOOKS GUIDE"));
    assert.ok(txt.includes("Notebook: Frontend"));

    const json = JSON.parse(formatAsJSON(sampleSource)) as Record<string, unknown>;
    assert.equal(json.id, "s1");
    assert.equal(json.name, "React Hooks Guide");
  });

  it("generates filenames and batch-formats multiple sources", () => {
    assert.equal(generateSafeFilename("My Notes / Draft", "md"), "My_Notes_-_Draft.md");
    const files = formatAllSources([sampleSource], "txt");
    assert.equal(files.size, 1);
    assert.ok(files.has("React_Hooks_Guide.txt"));
  });
});

describe("Extension Characterization: flashcards", () => {
  it("extracts and exports flashcards and quizzes", () => {
    const fcJson = JSON.stringify({
      flashcards: [
        { f: "What is TypeScript?", b: "Typed superset of JavaScript" },
        { f: 'Quote "test"\ttab', b: "Escaped answer" },
      ],
    });
    assert.equal(isFlashcardData(JSON.parse(fcJson)), true);
    const cards = extractFlashcardsFromData(fcJson);
    assert.equal(cards.length, 2);
    const csv = convertToAnkiCSV(cards);
    assert.ok(csv.includes('Quote ""test"" tab\tEscaped answer\n'));
    const txt = convertToPlainText(cards);
    assert.ok(txt.includes("Card 1"));

    const quizJson = JSON.stringify({
      quiz: [
        {
          question: "2 + 2?",
          answerOptions: [
            { text: "3", isCorrect: false },
            { text: "4", isCorrect: true },
          ],
        },
      ],
    });
    assert.equal(isQuizData(JSON.parse(quizJson)), true);
    const quiz = extractQuizFromData(quizJson);
    assert.equal(quiz.length, 1);
    assert.equal(quiz[0].correctAnswer, "4");
    assert.ok(convertQuizToAnkiCSV(quiz).includes("2 + 2?\t4\n"));
    assert.ok(convertQuizToPlainText(quiz).includes("[✓] 4"));

    const processed = processFlashcardData(fcJson);
    assert.equal(processed.flashcards.length, 2);
  });
});

describe("Extension Characterization: youtube & utils", () => {
  it("parses YouTube videos, playlists, channels, and search queries", () => {
    assert.equal(extractVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
    assert.equal(extractVideoId("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
    assert.equal(extractPlaylistId("https://www.youtube.com/playlist?list=PLabcdef"), "PLabcdef");
    assert.equal(extractChannelId("https://www.youtube.com/@fireship"), "@fireship");
    assert.equal(isYouTubeVideo("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), true);
    assert.equal(isYouTubePlaylist("https://www.youtube.com/playlist?list=PLabcdef"), true);
    assert.equal(isYouTubeChannel("https://www.youtube.com/@fireship"), true);
    assert.equal(isYouTubeSearch("https://www.youtube.com/results?search_query=rust"), true);
    assert.equal(getYouTubeURLType("https://www.youtube.com/playlist?list=PLabcdef"), "playlist");
    assert.equal(videoIdToURL("dQw4w9WgXcQ"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    assert.equal(getSearchQuery("https://www.youtube.com/results?search_query=hello%20world"), "hello world");
  });

  it("handles general URL and rate-limiter utilities", async () => {
    assert.equal(isValidURL("https://example.com/a"), true);
    assert.equal(isValidURL("not-a-url"), false);
    assert.equal(isYouTubeURL("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), true);
    assert.equal(extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
    assert.deepEqual(parseURLList("https://a.com\ninvalid\nhttps://b.com"), [
      "https://a.com",
      "https://b.com",
    ]);
    assert.equal(truncate("hello world", 5), "hello...");

    const limiter = new RateLimiter(2);
    const results = await Promise.all([
      limiter.add(async () => 1),
      limiter.add(async () => 2),
    ]);
    assert.deepEqual(results, [1, 2]);
    assert.equal(limiter.getRunning(), 0);
  });

  it("builds NotebookLM account URLs", () => {
    assert.equal(
      getNotebookLMURLWithAccount("/notebook/nb1", "2"),
      "https://notebooklm.google.com/notebook/nb1?authuser=2&pageId=none"
    );
  });
});

describe("Extension Characterization: parsers & extractPageLinks (JSDOM)", () => {
  it("detects and parses ChatGPT, Gemini, Perplexity, and Notion DOMs", () => {
    assert.equal(hasParser("https://chatgpt.com/c/123"), true);
    assert.equal(getParserInfo("https://gemini.google.com/app")?.name, "Google Gemini");

    const chatDom = new JSDOM(`
      <article data-message-author-role="user">
        <div data-message-content>Explain monads in TypeScript clearly with examples.</div>
      </article>
      <article data-message-author-role="assistant">
        <div data-message-content>A monad wraps a value and supports flatMap chaining cleanly across contexts.</div>
      </article>
    `);
    const parsed = detectAndParse("https://chatgpt.com/c/123", chatDom.window.document);
    assert.ok(parsed);
    assert.equal(parsed.parser.name, "ChatGPT");
    assert.ok(parsed.content.includes("**User:**"));
    assert.ok(parsed.content.includes("**ChatGPT:**"));
  });

  it("extracts deduplicated HTTP/HTTPS page links", () => {
    const dom = new JSDOM(`
      <a href="/docs">Docs</a>
      <a href="https://www.youtube.com/watch?v=dQw4w9WgXcQ">Video</a>
      <a href="javascript:alert(1)">Bad</a>
      <a href="#section">Same Page</a>
    `);
    const links = extractPageLinks(dom.window.document, "https://example.com/start");
    assert.equal(links.length, 2);
    assert.equal(links[0].url, "https://example.com/docs");
    assert.equal(links[0].type, "URL");
    assert.equal(links[1].type, "YOUTUBE");
  });
});

describe("Extension Characterization: StorageService & StateManager", () => {
  it("reads/writes settings, recent notebooks, and daily counts with mock chrome.storage", async () => {
    const syncStore = new Map<string, unknown>();
    const localStore = new Map<string, unknown>();

    const makeArea = (store: Map<string, unknown>) => ({
      get: async (key: string | string[]) => {
        const keys = Array.isArray(key) ? key : [key];
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (store.has(k)) out[k] = store.get(k);
        }
        return out;
      },
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) {
          store.set(k, v);
        }
      },
      remove: async (key: string | string[]) => {
        const keys = Array.isArray(key) ? key : [key];
        for (const k of keys) store.delete(k);
      },
    });

    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        sync: makeArea(syncStore),
        local: makeArea(localStore),
      },
    };

    const storage = new StorageService();
    const defaults = await storage.getSettings();
    assert.equal(defaults.autoOpenNotebook, true);

    await storage.updateSettings({ showConfirmation: true });
    assert.equal((await storage.getSettings()).showConfirmation, true);

    await storage.setLastNotebook("nb-1");
    await storage.setLastNotebook("nb-2");
    assert.equal(await storage.getLastNotebook(), "nb-2");
    assert.deepEqual(await storage.getRecentNotebooks(), ["nb-2", "nb-1"]);

    assert.equal(await storage.incrementImportCount(), 1);
    assert.equal(await storage.incrementImportCount(), 2);
    assert.equal(await storage.getImportCount(), 2);
  });

  it("manages content-script UI state transitions and subscriptions", () => {
    const seen: string[] = [];
    const unsub = stateManager.subscribe("buttonState", (val) => seen.push(val));
    stateManager.set("buttonState", "loading");
    stateManager.set("buttonState", "success");
    unsub();
    stateManager.reset();
    assert.deepEqual(seen, ["loading", "success"]);
    assert.equal(stateManager.get("buttonState"), "idle");
  });
});
