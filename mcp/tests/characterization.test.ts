import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate all XDG directories BEFORE importing any src module that reads env-paths
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nblm-mcp-char-"));
process.env.XDG_DATA_HOME = path.join(tmpRoot, "data");
process.env.XDG_CONFIG_HOME = path.join(tmpRoot, "config");
process.env.XDG_CACHE_HOME = path.join(tmpRoot, "cache");
process.env.XDG_STATE_HOME = path.join(tmpRoot, "state");

const { NotebookLibrary } = await import("../src/library/notebook-library.js");
const { SettingsManager } = await import("../src/utils/settings-manager.js");
const { buildToolDefinitions, ToolHandlers } = await import("../src/tools/index.js");
const { NotebookLMAPIClient } = await import("../src/api/notebooklm-client.js");
const { AuthManager } = await import("../src/auth/auth-manager.js");
const { SessionManager } = await import("../src/session/session-manager.js");
const { CleanupManager } = await import("../src/utils/cleanup-manager.js");
const yt = await import("../src/utils/youtube-parser.js");
const { logger } = await import("../src/utils/logger.js");

logger.setEnabled(false);

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("MCP Characterization: NotebookLibrary", () => {
  it("supports full CRUD, active selection, search, use counts, and stats", () => {
    const library = new NotebookLibrary();
    assert.deepEqual(library.listNotebooks(), []);
    assert.equal(library.getActiveNotebook(), null);

    const added = library.addNotebook({
      url: "https://notebooklm.google.com/notebook/abc-123",
      name: "TypeScript Handbook",
      description: "Core TypeScript language docs",
      topics: ["typescript", "types"],
      tags: ["lang"],
    });
    assert.equal(added.id, "typescript-handbook");
    assert.equal(library.getActiveNotebook()?.id, added.id);

    const second = library.addNotebook({
      url: "https://notebooklm.google.com/notebook/def-456",
      name: "TypeScript Handbook",
      description: "Second edition notes",
      topics: ["generics"],
    });
    assert.equal(second.id, "typescript-handbook-1");

    library.selectNotebook(second.id);
    assert.equal(library.getActiveNotebook()?.id, second.id);

    const updated = library.updateNotebook({
      id: second.id,
      description: "Updated second edition",
      tags: ["updated"],
    });
    assert.equal(updated.description, "Updated second edition");

    const incremented = library.incrementUseCount(second.id);
    assert.equal(incremented?.use_count, 1);

    const found = library.searchNotebooks("generics");
    assert.equal(found.length, 1);
    assert.equal(found[0].id, second.id);

    const stats = library.getStats();
    assert.equal(stats.total_notebooks, 2);
    assert.equal(stats.active_notebook, second.id);
    assert.equal(stats.most_used_notebook, second.id);
    assert.equal(stats.total_queries, 1);

    assert.equal(library.removeNotebook(second.id), true);
    assert.equal(library.getActiveNotebook()?.id, added.id);
    assert.equal(library.removeNotebook("nonexistent"), false);
  });
});

describe("MCP Characterization: SettingsManager & Tool Definitions", () => {
  it("builds all expected MCP tool definitions and filters by profile", () => {
    const library = new NotebookLibrary();
    const tools = buildToolDefinitions(library);
    const names = new Set(tools.map((t) => t.name));

    const expectedTools = [
      "ask_question",
      "add_notebook",
      "list_notebooks",
      "get_notebook",
      "select_notebook",
      "update_notebook",
      "remove_notebook",
      "search_notebooks",
      "get_library_stats",
      "list_sessions",
      "close_session",
      "reset_session",
      "get_health",
      "setup_auth",
      "re_auth",
      "cleanup_data",
      "create_notebook",
      "add_source",
      "add_sources_bulk",
      "list_notebook_sources",
      "list_all_notebooks",
      "import_youtube_playlist",
      "import_rss_feed",
      "delete_source",
      "delete_notebook_permanently",
      "generate_audio_overview",
      "get_audio_overview_status",
      "rename_notebook",
      "rename_source",
      "get_notebook_details",
      "download_audio_overview",
      "get_share_link",
      "export_chat_history",
      "create_note",
      "list_notes",
      "delete_note",
    ];
    for (const name of expectedTools) {
      assert.ok(names.has(name), `Missing expected tool definition: ${name}`);
    }

    const settingsManager = new SettingsManager();
    const fullTools = settingsManager.filterTools(tools);
    assert.equal(fullTools.length, tools.length);

    process.env.NOTEBOOKLM_PROFILE = "minimal";
    try {
      const minimalTools = settingsManager.filterTools(tools);
      assert.equal(minimalTools.length, 5);
      assert.ok(minimalTools.some((t) => t.name === "ask_question"));
    } finally {
      delete process.env.NOTEBOOKLM_PROFILE;
    }
  });
});

describe("MCP Characterization: ToolHandlers & SessionManager (offline)", () => {
  it("handles library, health, and session tools cleanly without launching a browser", async () => {
    const authManager = new AuthManager();
    const sessionManager = new SessionManager(authManager);
    const library = new NotebookLibrary();
    const handlers = new ToolHandlers(sessionManager, authManager, library);

    try {
      const health = await handlers.handleGetHealth();
      assert.equal(health.success, true);
      assert.equal(health.data?.status, "ok");
      assert.equal(health.data?.authenticated, false);

      const sessions = await handlers.handleListSessions();
      assert.equal(sessions.success, true);
      assert.equal(sessions.data?.active_sessions, 0);

      const closeMissing = await handlers.handleCloseSession({ session_id: "missing" });
      assert.equal(closeMissing.success, false);

      const resetMissing = await handlers.handleResetSession({ session_id: "missing" });
      assert.equal(resetMissing.success, false);

      const addResult = await handlers.handleAddNotebook({
        url: "https://notebooklm.google.com/notebook/nb-1",
        name: "Char Notebook",
        description: "Test description",
        topics: ["testing"],
      });
      assert.equal(addResult.success, true);

      const listResult = await handlers.handleListNotebooks();
      assert.equal(listResult.success, true);
      assert.ok((listResult.data?.notebooks.length ?? 0) >= 1);
    } finally {
      await sessionManager.closeAllSessions();
    }
  });
});

describe("MCP Characterization: AuthManager", () => {
  it("validates cookies expiry accurately with mock BrowserContext", async () => {
    const authManager = new AuthManager();
    assert.equal(await authManager.hasSavedState(), false);
    assert.equal(authManager.getStatePath(), null);
    assert.equal(await authManager.isStateExpired(), true);

    const futureEpoch = Math.floor(Date.now() / 1000) + 3600;
    const pastEpoch = Math.floor(Date.now() / 1000) - 3600;

    const validContext = {
      cookies: async () => [
        { name: "SID", value: "v1", domain: ".google.com", expires: futureEpoch },
        { name: "OSID", value: "v2", domain: "notebooklm.google.com", expires: -1 },
      ],
    };
    assert.equal(await authManager.validateCookiesExpiry(validContext as never), true);
    assert.equal(await authManager.validateState(validContext as never), true);

    const expiredContext = {
      cookies: async () => [
        { name: "SID", value: "v1", domain: ".google.com", expires: pastEpoch },
      ],
    };
    assert.equal(await authManager.validateCookiesExpiry(expiredContext as never), false);
    assert.equal(await authManager.validateState(expiredContext as never), false);
  });
});

describe("MCP Characterization: NotebookLMAPIClient", () => {
  it("extracts WIZ params and parses BatchExecute RPC responses with mock Page", async () => {
    let callIndex = 0;
    const mockPage = {
      evaluate: async (_fn: unknown, arg?: unknown) => {
        callIndex++;
        if (callIndex === 1) {
          return {
            at: "test-at-token",
            sid: "test-sid-123",
            bl: "boq_labs-tailwind-frontend_test",
            hasWizData: true,
            url: "https://notebooklm.google.com/",
          };
        }
        const payload = arg as { url: string; bodyString: string };
        if (payload.url.includes("rpcids=wXbhsf")) {
          const inner = JSON.stringify([[["My Notebook", null, "nb-42", "📘"]]]);
          const body = `)]}'\n100\n${JSON.stringify([["wrb.fr", "wXbhsf", inner]])}`;
          return { success: true, text: body };
        }
        if (payload.url.includes("rpcids=izAoDd")) {
          const inner = JSON.stringify([[["src-1"], "Example Title"]]);
          const body = `)]}'\n100\n${JSON.stringify([["wrb.fr", "izAoDd", inner]])}`;
          return { success: true, text: body };
        }
        return { success: false, error: "Unexpected RPC" };
      },
    };

    const client = new NotebookLMAPIClient(mockPage as never);
    const notebooks = await client.listNotebooks();
    assert.equal(notebooks.length, 1);
    assert.equal(notebooks[0].id, "nb-42");
    assert.equal(notebooks[0].title, "My Notebook");
    assert.equal(notebooks[0].emoji, "📘");

    const added = await client.addSource("nb-42", {
      type: "URL",
      url: "https://example.com/article",
    });
    assert.equal(added.id, "src-1");
    assert.equal(added.status, "added");
    assert.equal(client.getNotebookURL("nb-42"), "https://notebooklm.google.com/notebook/nb-42");
  });
});

describe("MCP Characterization: YouTube parser & CleanupManager helpers", () => {
  it("parses standard YouTube URLs and builds canonical watch URLs", () => {
    assert.equal(yt.extractVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
    assert.equal(yt.extractVideoId("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
    assert.equal(yt.extractVideoId("https://www.youtube.com/shorts/abc123XYZ_-"), "abc123XYZ_-");
    assert.equal(yt.extractVideoId("https://www.youtube.com/embed/abc123XYZ_-"), "abc123XYZ_-");
    assert.equal(yt.extractPlaylistId("https://www.youtube.com/playlist?list=PL123456"), "PL123456");
    assert.equal(yt.isYouTubeVideo("https://youtu.be/dQw4w9WgXcQ"), true);
    assert.equal(yt.isYouTubePlaylist("https://www.youtube.com/playlist?list=PL123456"), true);
    assert.equal(yt.videoIdToURL("dQw4w9WgXcQ"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  });

  it("formats byte sizes and reports platform metadata", () => {
    const cleanup = new CleanupManager();
    assert.equal(cleanup.formatBytes(0), "0 Bytes");
    assert.equal(cleanup.formatBytes(1024), "1 KB");
    assert.equal(cleanup.formatBytes(1024 * 1024), "1 MB");
    const info = cleanup.getPlatformInfo();
    assert.ok(info.platform.length > 0);
  });
});
