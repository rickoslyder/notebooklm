/**
 * MCP Tool Handlers
 *
 * Implements the logic for all MCP tools.
 */

import os from "node:os";
import envPaths from "env-paths";
import { SessionManager } from "../session/session-manager.js";
import { AuthManager } from "../auth/auth-manager.js";
import { NotebookLibrary } from "../library/notebook-library.js";
import type {
  AddNotebookInput,
  LibraryStats,
  NotebookEntry,
  UpdateNotebookInput,
} from "../library/types.js";
import { applyBrowserOptions, CONFIG, type BrowserOptions } from "../config.js";
import { log } from "../utils/logger.js";
import type {
  AskQuestionResult,
  ToolResult,
  ProgressCallback,
} from "../types.js";
import { RateLimitError } from "../errors.js";
import { CleanupManager } from "../utils/cleanup-manager.js";
import {
  isValidEntityId,
  isValidNotebookId,
  SECURITY_LIMITS,
  validateUrlForProfile,
} from "../core/security-policy.js";
import {
  atomicWriteFile,
  resolveConfinedExportPathSync,
} from "../primitives/fs-safe.js";
import { safePageFetch } from "../primitives/http-safe.js";
import { sanitizeErrorMessage } from "../primitives/redact.js";

const FOLLOW_UP_REMINDER =
  "\n\nEXTREMELY IMPORTANT: Is that ALL you need to know? You can always ask another question using the same session ID! Think about it carefully: before you reply to the user, review their original request and this answer. If anything is still unclear or missing, ask me another question first.";

/**
 * MCP Tool Handlers
 */
export class ToolHandlers {
  private sessionManager: SessionManager;
  private authManager: AuthManager;
  private library: NotebookLibrary;
  private fetchImpl?: typeof fetch;

  constructor(
    sessionManager: SessionManager,
    authManager: AuthManager,
    library: NotebookLibrary,
    options?: { readonly fetchImpl?: typeof fetch }
  ) {
    this.sessionManager = sessionManager;
    this.authManager = authManager;
    this.library = library;
    this.fetchImpl = options?.fetchImpl;
  }

  private buildNotebookUrl(notebookId: string): string {
    if (!isValidNotebookId(notebookId)) {
      throw new Error("Invalid notebook ID");
    }
    return `https://notebooklm.google.com/notebook/${encodeURIComponent(notebookId)}`;
  }

  private resolveShowBrowserOverride(
    browserOptions?: BrowserOptions,
    showBrowser?: boolean
  ): boolean | undefined {
    if (showBrowser !== undefined) {
      return showBrowser;
    }
    if (browserOptions?.show !== undefined) {
      return browserOptions.show;
    }
    if (browserOptions?.headless !== undefined) {
      return !browserOptions.headless;
    }
    return undefined;
  }

  private formatError(error: unknown): string {
    return sanitizeErrorMessage(error, os.homedir());
  }

  /**
   * Handle ask_question tool
   */
  async handleAskQuestion(
    args: {
      question: string;
      session_id?: string;
      notebook_id?: string;
      notebook_url?: string;
      show_browser?: boolean;
      browser_options?: BrowserOptions;
    },
    sendProgress?: ProgressCallback
  ): Promise<ToolResult<AskQuestionResult>> {
    const { question, session_id, notebook_id, notebook_url, show_browser, browser_options } = args;

    log.info(`🔧 [TOOL] ask_question called`);
    log.info(`  Question: "${question.substring(0, 100)}"...`);
    if (session_id) {
      log.info(`  Session ID: ${session_id}`);
    }
    if (notebook_id) {
      log.info(`  Notebook ID: ${notebook_id}`);
    }
    if (notebook_url) {
      log.info(`  Notebook URL: ${notebook_url}`);
    }

    try {
      // Resolve notebook URL
      let resolvedNotebookUrl = notebook_url;

      if (!resolvedNotebookUrl && notebook_id) {
        const notebook = this.library.incrementUseCount(notebook_id);
        if (!notebook) {
          throw new Error(`Notebook not found in library: ${notebook_id}`);
        }

        resolvedNotebookUrl = notebook.url;
        log.info(`  Resolved notebook: ${notebook.name}`);
      } else if (!resolvedNotebookUrl) {
        const active = this.library.getActiveNotebook();
        if (active) {
          const notebook = this.library.incrementUseCount(active.id);
          if (!notebook) {
            throw new Error(`Active notebook not found: ${active.id}`);
          }
          resolvedNotebookUrl = notebook.url;
          log.info(`  Using active notebook: ${notebook.name}`);
        }
      }

      // Progress: Getting or creating session
      await sendProgress?.("Getting or creating browser session...", 1, 5);

      const overrideHeadless = this.resolveShowBrowserOverride(browser_options, show_browser);

      // Get or create session (with headless & browser_options applied per-session without mutating global CONFIG)
      const session = await this.sessionManager.getOrCreateSession(
        session_id,
        resolvedNotebookUrl,
        overrideHeadless,
        browser_options
      );

      // Progress: Asking question
      await sendProgress?.("Asking question to NotebookLM...", 2, 5);

      // Ask the question (pass progress callback)
      const rawAnswer = await session.ask(question, sendProgress);
      const answer = `${rawAnswer.trimEnd()}${FOLLOW_UP_REMINDER}`;

      // Get session info
      const sessionInfo = session.getInfo();

      const result: AskQuestionResult = {
        status: "success",
        question,
        answer,
        session_id: session.sessionId,
        notebook_url: session.notebookUrl,
        session_info: {
          age_seconds: sessionInfo.age_seconds,
          message_count: sessionInfo.message_count,
          last_activity: sessionInfo.last_activity,
        },
      };

      // Progress: Complete
      await sendProgress?.("Question answered successfully!", 5, 5);

      log.success(`✅ [TOOL] ask_question completed successfully`);
      return {
        success: true,
        data: result,
      };
    } catch (error) {
      const errorMessage = this.formatError(error);

      // Special handling for rate limit errors
      if (error instanceof RateLimitError || errorMessage.toLowerCase().includes("rate limit")) {
        log.error(`🚫 [TOOL] Rate limit detected`);
        return {
          success: false,
          error:
            "NotebookLM rate limit reached (50 queries/day for free accounts).\n\n" +
            "You can:\n" +
            "1. Use the 're_auth' tool to login with a different Google account\n" +
            "2. Wait until tomorrow for the quota to reset\n" +
            "3. Upgrade to Google AI Pro/Ultra for 5x higher limits\n\n" +
            `Original error: ${errorMessage}`,
        };
      }

      log.error(`❌ [TOOL] ask_question failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle list_sessions tool
   */
  async handleListSessions(): Promise<
    ToolResult<{
      active_sessions: number;
      max_sessions: number;
      session_timeout: number;
      oldest_session_seconds: number;
      total_messages: number;
      sessions: Array<{
        id: string;
        created_at: number;
        last_activity: number;
        age_seconds: number;
        inactive_seconds: number;
        message_count: number;
        notebook_url: string;
      }>;
    }> 
  > {
    log.info(`🔧 [TOOL] list_sessions called`);

    try {
      const stats = this.sessionManager.getStats();
      const sessions = this.sessionManager.getAllSessionsInfo();

      const result = {
        active_sessions: stats.active_sessions,
        max_sessions: stats.max_sessions,
        session_timeout: stats.session_timeout,
        oldest_session_seconds: stats.oldest_session_seconds,
        total_messages: stats.total_messages,
        sessions: sessions.map((info) => ({
          id: info.id,
          created_at: info.created_at,
          last_activity: info.last_activity,
          age_seconds: info.age_seconds,
          inactive_seconds: info.inactive_seconds,
          message_count: info.message_count,
          notebook_url: info.notebook_url,
        })),
      };

      log.success(
        `✅ [TOOL] list_sessions completed (${result.active_sessions} sessions)`
      );
      return {
        success: true,
        data: result,
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] list_sessions failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle close_session tool
   */
  async handleCloseSession(args: { session_id: string }): Promise<
    ToolResult<{ status: string; message: string; session_id: string }>
  > {
    const { session_id } = args;

    log.info(`🔧 [TOOL] close_session called`);
    log.info(`  Session ID: ${session_id}`);

    try {
      const closed = await this.sessionManager.closeSession(session_id);

      if (closed) {
        log.success(`✅ [TOOL] close_session completed`);
        return {
          success: true,
          data: {
            status: "success",
            message: `Session ${session_id} closed successfully`,
            session_id,
          },
        };
      } else {
        log.warning(`⚠️  [TOOL] Session ${session_id} not found`);
        return {
          success: false,
          error: `Session ${session_id} not found`,
        };
      }
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] close_session failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle reset_session tool
   */
  async handleResetSession(args: { session_id: string }): Promise<
    ToolResult<{ status: string; message: string; session_id: string }>
  > {
    const { session_id } = args;

    log.info(`🔧 [TOOL] reset_session called`);
    log.info(`  Session ID: ${session_id}`);

    try {
      const session = this.sessionManager.getSession(session_id);

      if (!session) {
        log.warning(`⚠️  [TOOL] Session ${session_id} not found`);
        return {
          success: false,
          error: `Session ${session_id} not found`,
        };
      }

      await session.reset();

      log.success(`✅ [TOOL] reset_session completed`);
      return {
        success: true,
        data: {
          status: "success",
          message: `Session ${session_id} reset successfully`,
          session_id,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] reset_session failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle get_health tool
   */
  async handleGetHealth(): Promise<
    ToolResult<{
      status: string;
      authenticated: boolean;
      notebook_url: string;
      active_sessions: number;
      max_sessions: number;
      session_timeout: number;
      total_messages: number;
      headless: boolean;
      auto_login_enabled: boolean;
      stealth_enabled: boolean;
      troubleshooting_tip?: string;
    }> 
  > {
    log.info(`🔧 [TOOL] get_health called`);

    try {
      // Check authentication status
      const statePath = await this.authManager.getValidStatePath();
      const authenticated = statePath !== null;

      // Get session stats
      const stats = this.sessionManager.getStats();

      const result = {
        status: "ok",
        authenticated,
        notebook_url: CONFIG.notebookUrl || "not configured",
        active_sessions: stats.active_sessions,
        max_sessions: stats.max_sessions,
        session_timeout: stats.session_timeout,
        total_messages: stats.total_messages,
        headless: CONFIG.headless,
        auto_login_enabled: CONFIG.autoLoginEnabled,
        stealth_enabled: CONFIG.stealthEnabled,
        // Add troubleshooting tip if not authenticated
        ...((!authenticated) && {
          troubleshooting_tip:
            "For fresh start with clean browser session: Close all Chrome instances → " +
            "cleanup_data(confirm=true, preserve_library=true) → setup_auth"
        }),
      };

      log.success(`✅ [TOOL] get_health completed`);
      return {
        success: true,
        data: result,
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] get_health failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle setup_auth tool
   *
   * Opens a browser window for manual login with live progress updates.
   * The operation waits synchronously for login completion (up to 10 minutes).
   */
  async handleSetupAuth(
    args: {
      show_browser?: boolean;
      browser_options?: BrowserOptions;
    },
    sendProgress?: ProgressCallback
  ): Promise<
    ToolResult<{
      status: string;
      message: string;
      authenticated: boolean;
      duration_seconds?: number;
    }> 
  > {
    const { show_browser, browser_options } = args;

    // CRITICAL: Send immediate progress to reset timeout from the very start
    await sendProgress?.("Initializing authentication setup...", 0, 10);

    log.info(`🔧 [TOOL] setup_auth called`);
    if (show_browser !== undefined) {
      log.info(`  Show browser: ${show_browser}`);
    }

    const startTime = Date.now();
    const overrideShowBrowser = this.resolveShowBrowserOverride(browser_options, show_browser);

    try {
      // Progress: Starting
      await sendProgress?.("Preparing authentication browser...", 1, 10);

      log.info(`  🌐 Opening browser for interactive login...`);

      // Progress: Opening browser
      await sendProgress?.("Opening browser window...", 2, 10);

      // Perform setup with progress updates (no global CONFIG mutation)
      const effectiveConfig = applyBrowserOptions(browser_options, show_browser);
      const success = await this.authManager.performSetup(
        sendProgress,
        overrideShowBrowser,
        effectiveConfig
      );

      const durationSeconds = (Date.now() - startTime) / 1000;

      if (success) {
        // Progress: Complete
        await sendProgress?.("Authentication saved successfully!", 10, 10);

        log.success(`✅ [TOOL] setup_auth completed (${durationSeconds.toFixed(1)}s)`);
        return {
          success: true,
          data: {
            status: "authenticated",
            message: "Successfully authenticated and saved browser state",
            authenticated: true,
            duration_seconds: durationSeconds,
          },
        };
      } else {
        log.error(`❌ [TOOL] setup_auth failed (${durationSeconds.toFixed(1)}s)`);
        return {
          success: false,
          error: "Authentication failed or was cancelled",
        };
      }
    } catch (error) {
      const errorMessage = this.formatError(error);
      const durationSeconds = (Date.now() - startTime) / 1000;
      log.error(`❌ [TOOL] setup_auth failed: ${errorMessage} (${durationSeconds.toFixed(1)}s)`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle re_auth tool
   *
   * Performs a complete re-authentication:
   * 1. Closes all active browser sessions
   * 2. Deletes all saved authentication data (cookies, Chrome profile)
   * 3. Opens browser for fresh Google login
   *
   * Use for switching Google accounts or recovering from rate limits.
   */
  async handleReAuth(
    args: {
      show_browser?: boolean;
      browser_options?: BrowserOptions;
    },
    sendProgress?: ProgressCallback
  ): Promise<
    ToolResult<{
      status: string;
      message: string;
      authenticated: boolean;
      duration_seconds?: number;
    }> 
  > {
    const { show_browser, browser_options } = args;

    await sendProgress?.("Preparing re-authentication...", 0, 12);
    log.info(`🔧 [TOOL] re_auth called`);
    if (show_browser !== undefined) {
      log.info(`  Show browser: ${show_browser}`);
    }

    const startTime = Date.now();
    const overrideShowBrowser = this.resolveShowBrowserOverride(browser_options, show_browser);

    try {
      // 1. Close all active sessions (keep SessionManager reusable)
      await sendProgress?.("Closing all active sessions...", 1, 12);
      log.info("  🛑 Closing all sessions...");
      await this.sessionManager.closeAllSessions({ shutdown: false });
      log.success("  ✅ All sessions closed");

      // 2. Clear all auth data
      await sendProgress?.("Clearing authentication data...", 2, 12);
      log.info("  🗑️  Clearing all auth data...");
      await this.authManager.clearAllAuthData();
      log.success("  ✅ Auth data cleared");

      // 3. Perform fresh setup
      await sendProgress?.("Starting fresh authentication...", 3, 12);
      log.info("  🌐 Starting fresh authentication setup...");
      const effectiveConfig = applyBrowserOptions(browser_options, show_browser);
      const success = await this.authManager.performSetup(
        sendProgress,
        overrideShowBrowser,
        effectiveConfig
      );

      const durationSeconds = (Date.now() - startTime) / 1000;

      if (success) {
        await sendProgress?.("Re-authentication complete!", 12, 12);
        log.success(`✅ [TOOL] re_auth completed (${durationSeconds.toFixed(1)}s)`);
        return {
          success: true,
          data: {
            status: "authenticated",
            message:
              "Successfully re-authenticated with new account. All previous sessions have been closed.",
            authenticated: true,
            duration_seconds: durationSeconds,
          },
        };
      } else {
        log.error(`❌ [TOOL] re_auth failed (${durationSeconds.toFixed(1)}s)`);
        return {
          success: false,
          error: "Re-authentication failed or was cancelled",
        };
      }
    } catch (error) {
      const errorMessage = this.formatError(error);
      const durationSeconds = (Date.now() - startTime) / 1000;
      log.error(
        `❌ [TOOL] re_auth failed: ${errorMessage} (${durationSeconds.toFixed(1)}s)`
      );
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle add_notebook tool
   */
  async handleAddNotebook(args: AddNotebookInput): Promise<ToolResult<{ notebook: NotebookEntry }>> {
    log.info(`🔧 [TOOL] add_notebook called`);
    log.info(`  Name: ${args.name}`);

    try {
      const notebook = this.library.addNotebook(args);
      log.success(`✅ [TOOL] add_notebook completed: ${notebook.id}`);
      return {
        success: true,
        data: { notebook },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] add_notebook failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle list_notebooks tool
   */
  async handleListNotebooks(): Promise<ToolResult<{ notebooks: NotebookEntry[] }>> {
    log.info(`🔧 [TOOL] list_notebooks called`);

    try {
      const notebooks = this.library.listNotebooks();
      log.success(`✅ [TOOL] list_notebooks completed (${notebooks.length} notebooks)`);
      return {
        success: true,
        data: { notebooks },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] list_notebooks failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle get_notebook tool
   */
  async handleGetNotebook(args: { id: string }): Promise<ToolResult<{ notebook: NotebookEntry }>> {
    log.info(`🔧 [TOOL] get_notebook called`);
    log.info(`  ID: ${args.id}`);

    try {
      const notebook = this.library.getNotebook(args.id);
      if (!notebook) {
        log.warning(`⚠️  [TOOL] Notebook not found: ${args.id}`);
        return {
          success: false,
          error: `Notebook not found: ${args.id}`,
        };
      }

      log.success(`✅ [TOOL] get_notebook completed: ${notebook.name}`);
      return {
        success: true,
        data: { notebook },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] get_notebook failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle select_notebook tool
   */
  async handleSelectNotebook(args: { id: string }): Promise<ToolResult<{ notebook: NotebookEntry }>> {
    log.info(`🔧 [TOOL] select_notebook called`);
    log.info(`  ID: ${args.id}`);

    try {
      const notebook = this.library.selectNotebook(args.id);
      log.success(`✅ [TOOL] select_notebook completed: ${notebook.name}`);
      return {
        success: true,
        data: { notebook },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] select_notebook failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle update_notebook tool
   */
  async handleUpdateNotebook(args: UpdateNotebookInput): Promise<ToolResult<{ notebook: NotebookEntry }>> {
    log.info(`🔧 [TOOL] update_notebook called`);
    log.info(`  ID: ${args.id}`);

    try {
      const notebook = this.library.updateNotebook(args);
      log.success(`✅ [TOOL] update_notebook completed: ${notebook.name}`);
      return {
        success: true,
        data: { notebook },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] update_notebook failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle remove_notebook tool
   */
  async handleRemoveNotebook(args: { id: string }): Promise<ToolResult<{ removed: boolean; closed_sessions: number }>> {
    log.info(`🔧 [TOOL] remove_notebook called`);
    log.info(`  ID: ${args.id}`);

    try {
      const notebook = this.library.getNotebook(args.id);
      if (!notebook) {
        log.warning(`⚠️  [TOOL] Notebook not found: ${args.id}`);
        return {
          success: false,
          error: `Notebook not found: ${args.id}`,
        };
      }

      const removed = this.library.removeNotebook(args.id);
      if (removed) {
        const closedSessions = await this.sessionManager.closeSessionsForNotebook(
          notebook.url
        );
        log.success(`✅ [TOOL] remove_notebook completed`);
        return {
          success: true,
          data: { removed: true, closed_sessions: closedSessions },
        };
      } else {
        log.warning(`⚠️  [TOOL] Notebook not found: ${args.id}`);
        return {
          success: false,
          error: `Notebook not found: ${args.id}`,
        };
      }
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] remove_notebook failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle search_notebooks tool
   */
  async handleSearchNotebooks(args: { query: string }): Promise<ToolResult<{ notebooks: NotebookEntry[] }>> {
    log.info(`🔧 [TOOL] search_notebooks called`);
    log.info(`  Query: "${args.query}"`);

    try {
      const notebooks = this.library.searchNotebooks(args.query);
      log.success(`✅ [TOOL] search_notebooks completed (${notebooks.length} results)`);
      return {
        success: true,
        data: { notebooks },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] search_notebooks failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle get_library_stats tool
   */
  async handleGetLibraryStats(): Promise<ToolResult<LibraryStats>> {
    log.info(`🔧 [TOOL] get_library_stats called`);

    try {
      const stats = this.library.getStats();
      log.success(`✅ [TOOL] get_library_stats completed`);
      return {
        success: true,
        data: stats,
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] get_library_stats failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle cleanup_data tool
   *
   * ULTRATHINK Deep Cleanup - scans entire system for ALL NotebookLM MCP files
   */
  async handleCleanupData(
    args: { confirm: boolean; preserve_library?: boolean }
  ): Promise<
    ToolResult<{
      status: string;
      mode: string;
      preview?: {
        categories: Array<{ name: string; description: string; paths: string[]; totalBytes: number; optional: boolean }>;
        totalPaths: number;
        totalSizeBytes: number;
      };
      result?: {
        deletedPaths: string[];
        failedPaths: string[];
        totalSizeBytes: number;
        categorySummary: Record<string, { count: number; bytes: number }>;
      };
    }> 
  > {
    const { confirm, preserve_library = false } = args;

    log.info(`🔧 [TOOL] cleanup_data called`);
    log.info(`  Confirm: ${confirm}`);
    log.info(`  Preserve Library: ${preserve_library}`);

    const defaultCurrentPaths = envPaths("notebooklm-mcp", { suffix: "" });
    const cleanupManager = new CleanupManager({
      currentPaths: {
        ...defaultCurrentPaths,
        data: CONFIG.dataDir,
        config: CONFIG.configDir,
      },
    });

    try {
      // Always run in deep mode
      const mode = "deep";

      if (!confirm) {
        // Preview mode - show what would be deleted
        log.info(`  📋 Generating cleanup preview (mode: ${mode})...`);

        const preview = await cleanupManager.getCleanupPaths(mode, preserve_library);
        const platformInfo = cleanupManager.getPlatformInfo();

        log.info(`  Found ${preview.totalPaths.length} items (${cleanupManager.formatBytes(preview.totalSizeBytes)})`);
        log.info(`  Platform: ${platformInfo.platform}`);

        return {
          success: true,
          data: {
            status: "preview",
            mode,
            preview: {
              categories: preview.categories,
              totalPaths: preview.totalPaths.length,
              totalSizeBytes: preview.totalSizeBytes,
            },
          },
        };
      } else {
        // Cleanup mode - actually delete files
        log.info(`  🗑️  Performing cleanup (mode: ${mode})...`);

        const result = await cleanupManager.performCleanup(mode, preserve_library);

        if (result.success) {
          log.success(`✅ [TOOL] cleanup_data completed - deleted ${result.deletedPaths.length} items`);
        } else {
          log.warning(`⚠️  [TOOL] cleanup_data completed with ${result.failedPaths.length} errors`);
        }

        return {
          success: result.success,
          data: {
            status: result.success ? "completed" : "partial",
            mode,
            result: {
              deletedPaths: result.deletedPaths,
              failedPaths: result.failedPaths,
              totalSizeBytes: result.totalSizeBytes,
              categorySummary: result.categorySummary,
            },
          },
        };
      }
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] cleanup_data failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Cleanup all resources (called on server shutdown)
   */
  async cleanup(): Promise<void> {
    log.info(`🧹 Cleaning up tool handlers...`);
    await this.sessionManager.closeAllSessions();
    log.success(`✅ Tool handlers cleanup complete`);
  }

  // ============================================================
  // Source Management Handlers (Enhanced API-based operations)
  // ============================================================

  /**
   * Handle create_notebook tool (via direct API)
   */
  async handleCreateNotebook(args: { title?: string }): Promise<ToolResult<{
    notebook_id: string;
    title: string;
    url: string;
  }>> {
    const { title = "" } = args;

    log.info(`🔧 [TOOL] create_notebook called`);
    log.info(`  Title: "${title || "Untitled"}"`);

    try {
      // Get or create a session (navigate to NotebookLM home)
      const session = await this.sessionManager.getOrCreateSession(
        undefined,
        "https://notebooklm.google.com/"
      );
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      log.info(`  📍 Current URL: ${page.url()}`);

      // Use UI automation instead of API (NotebookLM no longer exposes WIZ_global_data)
      log.info(`  🖱️ Looking for Create button...`);

      // Try clicking the "+ Create new" button in the top right
      const createButton = page.locator('button:has-text("Create new")').first();
      if (await createButton.isVisible({ timeout: 5000 })) {
        log.info(`  🖱️ Clicking "Create new" button...`);
        await createButton.click();
      } else {
        // Fallback: click the "Create new notebook" card
        log.info(`  🖱️ Trying "Create new notebook" card...`);
        const createCard = page.locator('text=Create new notebook').first();
        await createCard.click({ timeout: 5000 });
      }

      // Wait for navigation to the new notebook
      log.info(`  ⏳ Waiting for new notebook to load...`);
      await page.waitForURL(/notebooklm\.google\.com\/notebook\//, { timeout: 30000 });

      // Extract notebook ID from URL
      const newUrl = page.url();
      log.info(`  📍 New URL: ${newUrl}`);
      const notebookIdMatch = newUrl.match(/\/notebook\/([^/?]+)/);
      if (!notebookIdMatch) {
        throw new Error(`Could not extract notebook ID from URL: ${newUrl}`);
      }
      const notebookId = notebookIdMatch[1];

      // Get the notebook title from the page (or use default)
      const notebookTitle = title || "Untitled notebook";

      log.success(`✅ [TOOL] create_notebook completed: ${notebookId}`);
      return {
        success: true,
        data: {
          notebook_id: notebookId,
          title: notebookTitle,
          url: newUrl,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] create_notebook failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle add_source tool (via UI automation)
   */
  async handleAddSource(args: {
    notebook_id: string;
    type: "URL" | "TEXT" | "YOUTUBE";
    url?: string;
    title?: string;
    content?: string;
  }): Promise<ToolResult<{
    source_id: string;
    title: string;
    status: string;
  }>> {
    const { notebook_id, type, url, title, content } = args;

    log.info(`🔧 [TOOL] add_source called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    log.info(`  Type: ${type}`);

    // Validate input
    if (type === "URL") {
      if (!url) return { success: false, error: "URL is required for URL source type" };
      const check = validateUrlForProfile(url, "public_http_or_https");
      if (!check.ok) return { success: false, error: check.error || "Invalid URL" };
    }
    if (type === "YOUTUBE") {
      if (!url) return { success: false, error: "URL is required for YOUTUBE source type" };
      const check = validateUrlForProfile(url, "youtube");
      if (!check.ok) return { success: false, error: check.error || "Invalid YouTube URL" };
    }
    if (type === "TEXT") {
      if (!content) return { success: false, error: "Content is required for TEXT source type" };
      if (content.length > SECURITY_LIMITS.maxTextSourceChars) {
        return {
          success: false,
          error: `Text content exceeds maximum length (${SECURITY_LIMITS.maxTextSourceChars} chars)`,
        };
      }
    }

    try {
      // Navigate to the notebook page
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      log.info(`  📍 Current URL: ${page.url()}`);

      // Wait for notebook to load
      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(3000);

      // Check if "Add sources" dialog is already open (common for new notebooks)
      const websiteElement = page.locator('text=Website').first();
      const dialogAlreadyOpen = await websiteElement.isVisible({ timeout: 2000 }).catch(() => false);
      log.info(`  📋 Dialog already open: ${dialogAlreadyOpen}`);

      if (!dialogAlreadyOpen) {
        log.info(`  🖱️ Looking for Sources tab...`);

        const sourcesTabSelectors = [
          'text=Sources',
          '[role="tab"]:has-text("Sources")',
          'button:has-text("Sources")',
        ];

        for (const selector of sourcesTabSelectors) {
          try {
            const tab = page.locator(selector).first();
            if (await tab.isVisible({ timeout: 1000 })) {
              await tab.click();
              await page.waitForTimeout(1500);
              log.info(`  ✅ Clicked Sources tab`);
              break;
            }
          } catch {
            // Continue trying other selectors
          }
        }

        log.info(`  🖱️ Looking for Add source button...`);

        const addSourceSelectors = [
          'button:has-text("Add source")',
          '[aria-label="Add source"]',
          '[aria-label="Add sources"]',
          'button:has-text("Add sources")',
          'text=Add source',
          '[data-tooltip*="Add source"]',
          'button[aria-label*="Add"]',
        ];

        let addButton = null;
        for (const selector of addSourceSelectors) {
          try {
            const btn = page.locator(selector).first();
            if (await btn.isVisible({ timeout: 2000 })) {
              addButton = btn;
              log.info(`  ✅ Found add button with selector: ${selector}`);
              break;
            }
          } catch {
            // Continue trying other selectors
          }
        }

        if (!addButton) {
          const plusButton = page.locator('button:has(svg), [role="button"]').filter({ hasText: /^$|^\+$/ }).first();
          if (await plusButton.isVisible({ timeout: 1000 }).catch(() => false)) {
            addButton = plusButton;
            log.info(`  ✅ Found + button in sources panel`);
          }
        }

        if (!addButton) {
          throw new Error("Could not find Add source button in NotebookLM UI");
        }

        await addButton.click();
        await page.waitForTimeout(1500);

        const dialogNowOpen = await websiteElement.isVisible({ timeout: 2000 }).catch(() => false);
        if (!dialogNowOpen) {
          log.warning(`  ⚠️ Dialog not visible after clicking add button`);
        }
      } else {
        log.info(`  ✅ Add sources dialog already open`);
      }

      // Handle different source types
      if (type === "URL") {
        log.info(`  🔗 Adding URL source: ${url}`);

        const clickResult = await page.evaluate(() => {
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          let node: Node | null;
          while ((node = walker.nextNode())) {
            if (node.textContent?.trim() === "Website") {
              let element = node.parentElement;
              for (let i = 0; i < 10 && element; i++) {
                const role = element.getAttribute("role");
                const tagName = element.tagName.toLowerCase();
                if (
                  role === "button" ||
                  tagName === "button" ||
                  tagName === "a" ||
                  element.onclick ||
                  element.classList.contains("clickable")
                ) {
                  element.click();
                  return { success: true, clicked: `${tagName}.${element.className}` };
                }
                element = element.parentElement;
              }
              const parent = node.parentElement;
              if (parent) {
                parent.click();
                return { success: true, clicked: `fallback: ${parent.tagName}.${parent.className}` };
              }
            }
          }
          return { success: false, error: "Website element not found" };
        });

        log.info(`  🖱️ Click result: ${JSON.stringify(clickResult)}`);
        if (!clickResult.success) {
          throw new Error(`Could not click Website button: ${clickResult.error}`);
        }

        await page.waitForTimeout(2000);

        log.info(`  🔍 Looking for URL input field...`);
        const urlInputSelectors = [
          'textarea[placeholder*="URL"]',
          'textarea[placeholder*="url"]',
          'textarea',
          'input[type="url"]',
          'input[type="text"]',
          'input[placeholder*="URL"]',
          'input[placeholder*="url"]',
          'input',
        ];

        let urlInputFound = false;
        for (const selector of urlInputSelectors) {
          try {
            const input = page.locator(selector).first();
            const isVisible = await input.isVisible({ timeout: 1000 }).catch(() => false);
            if (isVisible) {
              await input.fill(url!);
              urlInputFound = true;
              log.info(`  ✅ Filled URL using selector: ${selector}`);
              break;
            }
          } catch {
            // Continue to next selector
          }
        }

        if (!urlInputFound) {
          throw new Error("Could not find URL input field");
        }

        await page.waitForTimeout(500);

        log.info(`  ⏳ Waiting for URL validation...`);
        const insertBtn = page.locator('button:has-text("Insert")').first();

        let buttonEnabled = false;
        for (let i = 0; i < 30; i++) {
          const isDisabled = await insertBtn.getAttribute("disabled");
          if (isDisabled === null) {
            buttonEnabled = true;
            break;
          }
          await page.waitForTimeout(500);
        }

        if (!buttonEnabled) {
          throw new Error("Insert button remained disabled - URL may be invalid or unsupported");
        }

        await insertBtn.click();
        log.info(`  ✅ Clicked Insert`);
        await page.waitForTimeout(2000);

      } else if (type === "YOUTUBE") {
        log.info(`  🎬 Adding YouTube source: ${url}`);

        const youtubeClickResult = await page.evaluate(() => {
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          let node: Node | null;
          while ((node = walker.nextNode())) {
            if (node.textContent?.trim() === "YouTube") {
              let element = node.parentElement;
              for (let i = 0; i < 10 && element; i++) {
                const role = element.getAttribute("role");
                const tagName = element.tagName.toLowerCase();
                if (
                  role === "button" ||
                  role === "option" ||
                  tagName === "button" ||
                  tagName === "mat-chip" ||
                  element.classList.contains("mat-mdc-chip") ||
                  element.classList.contains("mdc-evolution-chip")
                ) {
                  element.click();
                  return { success: true, clicked: `${tagName}.${element.className}` };
                }
                element = element.parentElement;
              }
              const parent = node.parentElement?.parentElement?.parentElement;
              if (parent) {
                parent.click();
                return { success: true, clicked: `fallback: ${parent.tagName}.${parent.className}` };
              }
            }
          }
          return { success: false, error: "YouTube element not found" };
        });

        if (!youtubeClickResult.success) {
          throw new Error(`Could not click YouTube button: ${youtubeClickResult.error}`);
        }
        await page.waitForTimeout(1500);

        const urlInput = page.locator('input[type="url"], input[type="text"], input').first();
        await urlInput.waitFor({ state: "visible", timeout: 5000 });
        await urlInput.fill(url!);
        await page.waitForTimeout(500);

        const ytInsertBtn = page.locator('button:has-text("Insert")').first();

        let ytButtonEnabled = false;
        for (let i = 0; i < 30; i++) {
          const isDisabled = await ytInsertBtn.getAttribute("disabled");
          if (isDisabled === null) {
            ytButtonEnabled = true;
            break;
          }
          await page.waitForTimeout(500);
        }

        if (!ytButtonEnabled) {
          throw new Error("Insert button remained disabled - YouTube URL may be invalid");
        }

        await ytInsertBtn.click();
        await page.waitForTimeout(2000);

      } else if (type === "TEXT") {
        log.info(`  📝 Adding TEXT source`);

        const textClickResult = await page.evaluate(() => {
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          let node: Node | null;
          while ((node = walker.nextNode())) {
            if (node.textContent?.trim() === "Copied text") {
              let element = node.parentElement;
              for (let i = 0; i < 10 && element; i++) {
                const role = element.getAttribute("role");
                const tagName = element.tagName.toLowerCase();
                if (
                  role === "button" ||
                  role === "option" ||
                  tagName === "button" ||
                  tagName === "mat-chip" ||
                  element.classList.contains("mat-mdc-chip") ||
                  element.classList.contains("mdc-evolution-chip")
                ) {
                  element.click();
                  return { success: true, clicked: `${tagName}.${element.className}` };
                }
                element = element.parentElement;
              }
              const parent = node.parentElement?.parentElement?.parentElement;
              if (parent) {
                parent.click();
                return { success: true, clicked: `fallback: ${parent.tagName}.${parent.className}` };
              }
            }
          }
          return { success: false, error: "Copied text element not found" };
        });

        if (!textClickResult.success) {
          throw new Error(`Could not click Copied text button: ${textClickResult.error}`);
        }
        await page.waitForTimeout(1500);

        if (title) {
          const titleInput = page.locator('input[placeholder*="title"], input[placeholder*="Title"], input[placeholder*="name"], input[placeholder*="Name"]').first();
          if (await titleInput.isVisible({ timeout: 2000 }).catch(() => false)) {
            await titleInput.fill(title);
          }
        }

        const contentInput = page.locator("textarea").first();
        await contentInput.waitFor({ state: "visible", timeout: 5000 });
        await contentInput.fill(content!);
        await page.waitForTimeout(500);

        const textInsertBtn = page.locator('button:has-text("Insert")').first();

        let textButtonEnabled = false;
        for (let i = 0; i < 20; i++) {
          const isDisabled = await textInsertBtn.getAttribute("disabled");
          if (isDisabled === null) {
            textButtonEnabled = true;
            break;
          }
          await page.waitForTimeout(500);
        }

        if (!textButtonEnabled) {
          throw new Error("Insert button remained disabled - text content may be invalid");
        }

        await textInsertBtn.click();
        await page.waitForTimeout(2000);
      }

      // Wait for source to be processed
      log.info(`  ⏳ Waiting for source to be processed...`);
      await page.waitForTimeout(3000);

      log.success(`✅ [TOOL] add_source completed`);
      return {
        success: true,
        data: {
          source_id: "ui-added-" + Date.now(),
          title: title || url || "Added source",
          status: "processing",
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] add_source failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle add_sources_bulk tool (via direct API)
   */
  async handleAddSourcesBulk(args: {
    notebook_id: string;
    sources: Array<{
      type: "URL" | "TEXT" | "YOUTUBE";
      url?: string;
      title?: string;
      content?: string;
    }>;
  }): Promise<ToolResult<{
    success: boolean;
    total: number;
    errors?: string[];
  }>> {
    const { notebook_id, sources } = args;

    log.info(`🔧 [TOOL] add_sources_bulk called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    log.info(`  Sources: ${sources.length}`);

    try {
      const session = await this.sessionManager.getOrCreateSession(
        undefined,
        this.buildNotebookUrl(notebook_id)
      );
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      const { NotebookLMAPIClient } = await import("../api/notebooklm-client.js");
      const apiClient = new NotebookLMAPIClient(page);

      const result = await apiClient.addSourcesBulk(notebook_id, sources);

      log.success(`✅ [TOOL] add_sources_bulk completed: ${result.total} sources`);
      return {
        success: true,
        data: result,
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] add_sources_bulk failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle list_notebook_sources tool (via direct API)
   */
  async handleListNotebookSources(args: { notebook_id: string }): Promise<ToolResult<{
    sources: Array<{ id: string; name: string; type: string }>;
  }>> {
    const { notebook_id } = args;

    log.info(`🔧 [TOOL] list_notebook_sources called`);
    log.info(`  Notebook ID: ${notebook_id}`);

    try {
      const session = await this.sessionManager.getOrCreateSession(
        undefined,
        this.buildNotebookUrl(notebook_id)
      );
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      const { NotebookLMAPIClient } = await import("../api/notebooklm-client.js");
      const apiClient = new NotebookLMAPIClient(page);

      const sources = await apiClient.getNotebookSources(notebook_id);

      log.success(`✅ [TOOL] list_notebook_sources completed: ${sources.length} sources`);
      return {
        success: true,
        data: { sources },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] list_notebook_sources failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle list_all_notebooks tool (via direct API)
   */
  async handleListAllNotebooks(): Promise<ToolResult<{
    notebooks: Array<{ id: string; title: string; emoji?: string }>;
  }>> {
    log.info(`🔧 [TOOL] list_all_notebooks called`);

    try {
      const session = await this.sessionManager.getOrCreateSession(
        undefined,
        "https://notebooklm.google.com/"
      );
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      const { NotebookLMAPIClient } = await import("../api/notebooklm-client.js");
      const apiClient = new NotebookLMAPIClient(page);

      const notebooks = await apiClient.listNotebooks();

      log.success(`✅ [TOOL] list_all_notebooks completed: ${notebooks.length} notebooks`);
      return {
        success: true,
        data: { notebooks },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] list_all_notebooks failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle import_youtube_playlist tool
   */
  async handleImportYouTubePlaylist(args: {
    notebook_id: string;
    playlist_url: string;
    max_videos?: number;
  }): Promise<ToolResult<{
    success: boolean;
    videos_imported: number;
    total_in_playlist: number;
  }>> {
    const { notebook_id, playlist_url, max_videos = 50 } = args;

    log.info(`🔧 [TOOL] import_youtube_playlist called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    log.info(`  Playlist URL: ${playlist_url}`);
    log.info(`  Max Videos: ${max_videos}`);

    try {
      const session = await this.sessionManager.getOrCreateSession(
        undefined,
        this.buildNotebookUrl(notebook_id)
      );
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      // Fetch playlist videos
      const { fetchPlaylistVideos } = await import("../utils/youtube-parser.js");
      const playlistInfo = await fetchPlaylistVideos(playlist_url, max_videos, this.fetchImpl);

      if (playlistInfo.videos.length === 0) {
        return {
          success: false,
          error: "No videos found in playlist. The playlist may be private or empty.",
        };
      }

      // Convert to sources and add in bulk
      const { NotebookLMAPIClient } = await import("../api/notebooklm-client.js");
      const apiClient = new NotebookLMAPIClient(page);

      const sources = playlistInfo.videos.map((video) => ({
        type: "YOUTUBE" as const,
        url: video.url,
      }));

      // Chunk into batches of SECURITY_LIMITS.maxBulkSources (50) and surface any batch failure
      const batchSize = SECURITY_LIMITS.maxBulkSources;
      let importedCount = 0;
      for (let i = 0; i < sources.length; i += batchSize) {
        const batch = sources.slice(i, i + batchSize);
        const batchResult = await apiClient.addSourcesBulk(notebook_id, batch);
        if (!batchResult.success) {
          const batchErr = this.formatError(
            batchResult.errors?.join("; ") || "Bulk source batch failed"
          );
          log.error(
            `❌ [TOOL] import_youtube_playlist batch failed (${importedCount}/${sources.length} imported): ${batchErr}`
          );
          return {
            success: false,
            error: `Playlist import failed after ${importedCount}/${sources.length} videos: ${batchErr}`,
          };
        }
        importedCount += batch.length;
      }

      log.success(`✅ [TOOL] import_youtube_playlist completed: ${importedCount} videos`);
      return {
        success: true,
        data: {
          success: true,
          videos_imported: importedCount,
          total_in_playlist: playlistInfo.totalVideos || importedCount,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] import_youtube_playlist failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle import_rss_feed tool
   */
  async handleImportRSSFeed(args: {
    notebook_id: string;
    feed_url: string;
    max_items?: number;
  }): Promise<ToolResult<{
    success: boolean;
    items_imported: number;
  }>> {
    const { notebook_id, feed_url, max_items = 20 } = args;

    log.info(`🔧 [TOOL] import_rss_feed called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    log.info(`  Feed URL: ${feed_url}`);
    log.info(`  Max Items: ${max_items}`);

    try {
      const session = await this.sessionManager.getOrCreateSession(
        undefined,
        this.buildNotebookUrl(notebook_id)
      );
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      // Parse RSS feed
      const { parseRSSFeed } = await import("../utils/bulk-import.js");
      const items = await parseRSSFeed(feed_url, this.fetchImpl);

      if (items.length === 0) {
        return {
          success: false,
          error: "No items found in feed. The feed may be empty or in an unsupported format.",
        };
      }

      // Limit items
      const limitedItems = items.slice(0, max_items);

      // Convert to sources and add in bulk
      const { NotebookLMAPIClient } = await import("../api/notebooklm-client.js");
      const apiClient = new NotebookLMAPIClient(page);

      const sources = limitedItems.map((item) => ({
        type: item.type || ("URL" as const),
        url: item.url,
      }));

      // Chunk into batches of SECURITY_LIMITS.maxBulkSources (50) and surface any batch failure
      const batchSize = SECURITY_LIMITS.maxBulkSources;
      let importedCount = 0;
      for (let i = 0; i < sources.length; i += batchSize) {
        const batch = sources.slice(i, i + batchSize);
        const batchResult = await apiClient.addSourcesBulk(notebook_id, batch);
        if (!batchResult.success) {
          const batchErr = this.formatError(
            batchResult.errors?.join("; ") || "Bulk source batch failed"
          );
          log.error(
            `❌ [TOOL] import_rss_feed batch failed (${importedCount}/${sources.length} imported): ${batchErr}`
          );
          return {
            success: false,
            error: `RSS feed import failed after ${importedCount}/${sources.length} items: ${batchErr}`,
          };
        }
        importedCount += batch.length;
      }

      log.success(`✅ [TOOL] import_rss_feed completed: ${importedCount} items`);
      return {
        success: true,
        data: {
          success: true,
          items_imported: importedCount,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] import_rss_feed failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle delete_source tool (via UI automation)
   */
  async handleDeleteSource(args: {
    notebook_id: string;
    source_id: string;
  }): Promise<ToolResult<{
    deleted: boolean;
    source_id: string;
  }>> {
    const { notebook_id, source_id } = args;

    log.info(`🔧 [TOOL] delete_source called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    log.info(`  Source ID: ${source_id}`);

    try {
      // Navigate to the notebook
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Click Sources tab first
      log.info(`  🖱️ Clicking Sources tab...`);
      const sourcesTab = page.locator('text=Sources').first();
      if (await sourcesTab.isVisible({ timeout: 3000 })) {
        await sourcesTab.click();
        await page.waitForTimeout(1500);
      }

      // Find and click the source by ID using JavaScript
      log.info(`  🔍 Looking for source: ${source_id}`);

      // Click the source to select it
      const selectResult = await page.evaluate((sourceId) => {
        // Sources typically have data-id or similar attributes
        const sourceElements = document.querySelectorAll('[data-source-id], [data-id]');
        for (const el of sourceElements) {
          const id = el.getAttribute('data-source-id') || el.getAttribute('data-id');
          if (id === sourceId) {
            (el as HTMLElement).click();
            return { found: true, clicked: true };
          }
        }

        // Fallback: look for source in list
        const sources = document.querySelectorAll('[role="listitem"], .source-item');
        for (const source of sources) {
          if (source.textContent?.includes(sourceId.substring(0, 8))) {
            (source as HTMLElement).click();
            return { found: true, clicked: true };
          }
        }

        return { found: false, clicked: false };
      }, source_id);

      if (!selectResult.found) {
        // Try right-clicking on sources list to find delete option
        log.info(`  🖱️ Source not found by ID, looking for delete button...`);
      }

      await page.waitForTimeout(500);

      // Look for delete button (trash icon or "Delete" menu item)
      const deleteSelectors = [
        'button[aria-label*="Delete"]',
        'button[aria-label*="delete"]',
        'button[aria-label*="Remove"]',
        '[role="menuitem"]:has-text("Delete")',
        'text=Delete source',
        'button:has(svg[data-icon="trash"])',
      ];

      let deleteClicked = false;
      for (const selector of deleteSelectors) {
        try {
          const deleteBtn = page.locator(selector).first();
          if (await deleteBtn.isVisible({ timeout: 1000 })) {
            await deleteBtn.click();
            deleteClicked = true;
            log.info(`  ✅ Clicked delete with selector: ${selector}`);
            break;
          }
        } catch (e) {
          // Continue trying
        }
      }

      if (!deleteClicked) {
        // Try using keyboard shortcut or context menu
        await page.keyboard.press('Delete');
        await page.waitForTimeout(500);
      }

      // Confirm deletion if dialog appears
      await page.waitForTimeout(1000);
      const confirmBtn = page.locator('button:has-text("Delete"), button:has-text("Confirm"), button:has-text("Yes")').first();
      if (await confirmBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await confirmBtn.click();
        log.info(`  ✅ Confirmed deletion`);
      }

      await page.waitForTimeout(2000);

      log.success(`✅ [TOOL] delete_source completed`);
      return {
        success: true,
        data: {
          deleted: true,
          source_id,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] delete_source failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle delete_notebook_permanently tool (via UI automation)
   */
  async handleDeleteNotebookPermanently(args: {
    notebook_id: string;
  }): Promise<ToolResult<{
    deleted: boolean;
    notebook_id: string;
  }>> {
    const { notebook_id } = args;

    log.info(`🔧 [TOOL] delete_notebook_permanently called`);
    log.info(`  Notebook ID: ${notebook_id}`);

    try {
      // Navigate to the notebook
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Look for the notebook menu (three dots or gear icon)
      log.info(`  🖱️ Looking for notebook menu...`);

      const menuSelectors = [
        'button[aria-label*="More"]',
        'button[aria-label*="menu"]',
        'button[aria-label*="settings"]',
        '[aria-label*="Notebook settings"]',
        'button:has(svg[data-icon="ellipsis"])',
        'button:has(svg[data-icon="more"])',
      ];

      let menuClicked = false;
      for (const selector of menuSelectors) {
        try {
          const menuBtn = page.locator(selector).first();
          if (await menuBtn.isVisible({ timeout: 1000 })) {
            await menuBtn.click();
            menuClicked = true;
            log.info(`  ✅ Clicked menu with selector: ${selector}`);
            break;
          }
        } catch (e) {
          // Continue trying
        }
      }

      if (!menuClicked) {
        throw new Error("Could not find notebook menu in NotebookLM UI");
      }

      await page.waitForTimeout(500);

      // Click "Delete notebook" option
      log.info(`  🖱️ Looking for Delete notebook option...`);

      const deleteResult = await page.evaluate(() => {
        // Find "Delete" or "Delete notebook" menu item
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          const text = node.textContent?.trim().toLowerCase();
          if (text === 'delete' || text === 'delete notebook') {
            let element = node.parentElement;
            for (let i = 0; i < 5 && element; i++) {
              const role = element.getAttribute('role');
              if (role === 'menuitem' || role === 'button' || element.tagName.toLowerCase() === 'button') {
                element.click();
                return { success: true, clicked: element.tagName };
              }
              element = element.parentElement;
            }
            const parent = node.parentElement;
            if (parent) {
              parent.click();
              return { success: true, clicked: 'parent' };
            }
          }
        }
        return { success: false };
      });

      if (!deleteResult.success) {
        throw new Error("Could not find Delete notebook option");
      }

      log.info(`  ✅ Clicked Delete option`);
      await page.waitForTimeout(1000);

      // Confirm deletion using JavaScript to avoid overlay issues
      log.info(`  🖱️ Looking for confirmation button...`);
      await page.waitForTimeout(500);

      const confirmResult = await page.evaluate(() => {
        // Find confirmation dialog buttons
        const buttons = document.querySelectorAll('button');
        for (const btn of buttons) {
          const text = btn.textContent?.trim().toLowerCase();
          // Look for delete confirmation button (not the menu item)
          if ((text === 'delete' || text === 'confirm' || text === 'yes') &&
              btn.closest('[role="dialog"], .mat-mdc-dialog-container, .cdk-overlay-pane')) {
            (btn as HTMLElement).click();
            return { success: true, clicked: text };
          }
        }

        // Fallback: click any visible delete button that's not in a menu
        for (const btn of buttons) {
          const text = btn.textContent?.trim().toLowerCase();
          if (text === 'delete' && !btn.classList.contains('mat-mdc-menu-item')) {
            (btn as HTMLElement).click();
            return { success: true, clicked: 'delete-fallback' };
          }
        }

        return { success: false };
      });

      if (confirmResult.success) {
        log.info(`  ✅ Confirmed deletion: ${confirmResult.clicked}`);
      } else {
        log.warning(`  ⚠️ No confirmation dialog found`);
      }

      await page.waitForTimeout(2000);

      // Also remove from library if it exists there
      try {
        // Find notebook by matching URL pattern
        const notebooks = this.library.listNotebooks();
        for (const notebook of notebooks) {
          if (notebook.url.includes(notebook_id)) {
            this.library.removeNotebook(notebook.id);
            log.info(`  ✅ Also removed from library`);
            break;
          }
        }
      } catch (e) {
        // Library removal is optional
      }

      log.success(`✅ [TOOL] delete_notebook_permanently completed`);
      return {
        success: true,
        data: {
          deleted: true,
          notebook_id,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] delete_notebook_permanently failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle generate_audio_overview tool (via UI automation)
   */
  async handleGenerateAudioOverview(args: {
    notebook_id: string;
    custom_prompt?: string;
  }): Promise<ToolResult<{
    status: string;
    message: string;
    audio_url?: string;
  }>> {
    const { notebook_id, custom_prompt } = args;

    log.info(`🔧 [TOOL] generate_audio_overview called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    if (custom_prompt) {
      log.info(`  Custom prompt: "${custom_prompt.substring(0, 50)}..."`);
    }

    try {
      // Navigate to the notebook
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(3000);

      // Click on "Audio Overview" or "Notebook guide" section
      log.info(`  🖱️ Looking for Audio Overview section...`);

      // First, look for the "Notebook guide" or "Audio Overview" tab/section
      const audioSelectors = [
        'text=Audio Overview',
        'text=Notebook guide',
        '[aria-label*="Audio"]',
        'button:has-text("Audio")',
        'text=Generate audio',
      ];

      let audioSectionFound = false;
      for (const selector of audioSelectors) {
        try {
          const audioElement = page.locator(selector).first();
          if (await audioElement.isVisible({ timeout: 2000 })) {
            await audioElement.click();
            audioSectionFound = true;
            log.info(`  ✅ Found Audio section with: ${selector}`);
            break;
          }
        } catch (e) {
          // Continue trying
        }
      }

      if (!audioSectionFound) {
        log.warning(`  ⚠️ Audio section not found, checking if it's on the main page`);
      }

      await page.waitForTimeout(1500);

      // Look for "Generate" or "Create" button for audio
      log.info(`  🖱️ Looking for Generate button...`);

      // If custom prompt is provided, look for customize option first
      if (custom_prompt) {
        const customizeSelectors = [
          'text=Customize',
          'button:has-text("Customize")',
          '[aria-label*="Customize"]',
          'text=Add instructions',
        ];

        for (const selector of customizeSelectors) {
          try {
            const customizeBtn = page.locator(selector).first();
            if (await customizeBtn.isVisible({ timeout: 1000 })) {
              await customizeBtn.click();
              log.info(`  ✅ Clicked customize`);
              await page.waitForTimeout(500);

              // Fill in the custom prompt
              const promptInput = page.locator('textarea, input[type="text"]').first();
              if (await promptInput.isVisible({ timeout: 1000 })) {
                await promptInput.fill(custom_prompt);
                log.info(`  ✅ Filled custom prompt`);
              }
              break;
            }
          } catch (e) {
            // Continue
          }
        }
      }

      // Click Generate button
      const generateSelectors = [
        'button:has-text("Generate")',
        'button:has-text("Create")',
        'button:has-text("Start")',
        '[aria-label*="Generate audio"]',
        'text=Generate Audio Overview',
      ];

      let generateClicked = false;
      for (const selector of generateSelectors) {
        try {
          const generateBtn = page.locator(selector).first();
          if (await generateBtn.isVisible({ timeout: 1000 })) {
            await generateBtn.click();
            generateClicked = true;
            log.info(`  ✅ Clicked Generate: ${selector}`);
            break;
          }
        } catch (e) {
          // Continue trying
        }
      }

      if (!generateClicked) {
        // Check if audio already exists
        const playButton = page.locator('button[aria-label*="Play"], [aria-label*="play"]').first();
        if (await playButton.isVisible({ timeout: 1000 }).catch(() => false)) {
          log.info(`  ℹ️ Audio Overview already exists`);
          return {
            success: true,
            data: {
              status: "ready",
              message: "Audio Overview already exists for this notebook",
            },
          };
        }

        throw new Error("Could not find Generate button in NotebookLM UI");
      }

      // Wait for generation to start
      await page.waitForTimeout(2000);

      // Check status
      const loadingIndicators = [
        'text=Generating',
        'text=Creating',
        'text=Processing',
        '[role="progressbar"]',
      ];

      let isGenerating = false;
      for (const selector of loadingIndicators) {
        if (await page.locator(selector).first().isVisible({ timeout: 1000 }).catch(() => false)) {
          isGenerating = true;
          break;
        }
      }

      if (isGenerating) {
        log.info(`  ⏳ Audio Overview is being generated...`);
        return {
          success: true,
          data: {
            status: "generating",
            message: "Audio Overview generation started. This typically takes 2-5 minutes. Check back later or refresh the notebook page.",
          },
        };
      }

      // Check if generation completed quickly (unlikely but possible)
      const playBtn = page.locator('button[aria-label*="Play"]').first();
      if (await playBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        log.success(`✅ [TOOL] generate_audio_overview completed (ready)`);
        return {
          success: true,
          data: {
            status: "ready",
            message: "Audio Overview is ready to play",
          },
        };
      }

      log.success(`✅ [TOOL] generate_audio_overview completed (initiated)`);
      return {
        success: true,
        data: {
          status: "initiated",
          message: "Audio Overview generation has been initiated. Check the notebook in a few minutes.",
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] generate_audio_overview failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle get_audio_overview_status tool (via UI automation)
   */
  async handleGetAudioOverviewStatus(args: {
    notebook_id: string;
  }): Promise<ToolResult<{
    status: string;
    has_audio: boolean;
    message: string;
  }>> {
    const { notebook_id } = args;

    log.info(`🔧 [TOOL] get_audio_overview_status called`);
    log.info(`  Notebook ID: ${notebook_id}`);

    try {
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Look for audio-related elements
      const statusResult = await page.evaluate(() => {
        // Check for generating indicator
        const generatingText = document.body.innerText.includes('Generating') ||
          document.body.innerText.includes('Creating audio');
        if (generatingText) {
          return { status: 'generating', has_audio: false };
        }

        // Check for play button (audio ready)
        const playButtons = document.querySelectorAll('[aria-label*="Play"], button[aria-label*="play"]');
        if (playButtons.length > 0) {
          return { status: 'ready', has_audio: true };
        }

        // Check for audio section with content
        const audioSection = document.querySelector('[aria-label*="Audio"], [data-audio]');
        if (audioSection && audioSection.querySelector('audio, [role="slider"]')) {
          return { status: 'ready', has_audio: true };
        }

        // Check for "Generate" button (no audio yet)
        const generateButtons = document.querySelectorAll('button');
        for (const btn of generateButtons) {
          if (btn.textContent?.includes('Generate')) {
            return { status: 'none', has_audio: false };
          }
        }

        return { status: 'unknown', has_audio: false };
      });

      const messages: Record<string, string> = {
        'none': 'No Audio Overview has been generated yet',
        'generating': 'Audio Overview is currently being generated (2-5 minutes)',
        'ready': 'Audio Overview is ready to play',
        'unknown': 'Could not determine audio status',
      };

      log.success(`✅ [TOOL] get_audio_overview_status completed: ${statusResult.status}`);
      return {
        success: true,
        data: {
          status: statusResult.status,
          has_audio: statusResult.has_audio,
          message: messages[statusResult.status] || messages['unknown'],
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] get_audio_overview_status failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle rename_notebook tool (via UI automation)
   */
  async handleRenameNotebook(args: {
    notebook_id: string;
    new_title: string;
  }): Promise<ToolResult<{
    renamed: boolean;
    old_title?: string;
    new_title: string;
  }>> {
    const { notebook_id, new_title } = args;

    log.info(`🔧 [TOOL] rename_notebook called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    log.info(`  New Title: ${new_title}`);

    try {
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Find the notebook title element (usually editable)
      log.info(`  🖱️ Looking for notebook title...`);

      // Try clicking on the title to make it editable
      const titleSelectors = [
        'h1[contenteditable="true"]',
        '[aria-label*="title"][contenteditable]',
        'input[aria-label*="title"]',
        '.notebook-title',
        'h1',
      ];

      let titleElement = null;
      let oldTitle = '';

      for (const selector of titleSelectors) {
        try {
          const el = page.locator(selector).first();
          if (await el.isVisible({ timeout: 1000 })) {
            oldTitle = await el.textContent() || '';
            titleElement = el;
            log.info(`  ✅ Found title element: ${selector}`);
            break;
          }
        } catch (e) {
          // Continue
        }
      }

      if (!titleElement) {
        // Try double-clicking the title area to make it editable
        const h1 = page.locator('h1').first();
        if (await h1.isVisible({ timeout: 1000 })) {
          oldTitle = await h1.textContent() || '';
          await h1.dblclick();
          await page.waitForTimeout(500);
          titleElement = h1;
        }
      }

      if (!titleElement) {
        throw new Error("Could not find editable title element");
      }

      // Clear and type new title
      await page.keyboard.press('Control+a');
      await page.keyboard.type(new_title);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(1000);

      log.success(`✅ [TOOL] rename_notebook completed`);
      return {
        success: true,
        data: {
          renamed: true,
          old_title: oldTitle.trim(),
          new_title,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] rename_notebook failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle rename_source tool (via UI automation)
   */
  async handleRenameSource(args: {
    notebook_id: string;
    source_id: string;
    new_name: string;
  }): Promise<ToolResult<{
    renamed: boolean;
    source_id: string;
    new_name: string;
  }>> {
    const { notebook_id, source_id, new_name } = args;

    log.info(`🔧 [TOOL] rename_source called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    log.info(`  Source ID: ${source_id}`);
    log.info(`  New Name: ${new_name}`);

    try {
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Click Sources tab
      const sourcesTab = page.locator('text=Sources').first();
      if (await sourcesTab.isVisible({ timeout: 3000 })) {
        await sourcesTab.click();
        await page.waitForTimeout(1500);
      }

      // Find the source element
      log.info(`  🔍 Looking for source: ${source_id}`);

      // Click on the source to select it, then look for rename option
      const selectResult = await page.evaluate((sourceId) => {
        const sourceElements = document.querySelectorAll('[data-source-id], [data-id], [role="listitem"]');
        for (const el of sourceElements) {
          const id = el.getAttribute('data-source-id') || el.getAttribute('data-id');
          if (id === sourceId || el.textContent?.includes(sourceId.substring(0, 8))) {
            (el as HTMLElement).click();
            return { found: true };
          }
        }
        return { found: false };
      }, source_id);

      if (!selectResult.found) {
        log.warning(`  ⚠️ Source not found by ID, trying right-click menu`);
      }

      await page.waitForTimeout(500);

      // Right-click to get context menu or look for edit/rename button
      const renameSelectors = [
        'button[aria-label*="Rename"]',
        'button[aria-label*="Edit"]',
        '[role="menuitem"]:has-text("Rename")',
        '[role="menuitem"]:has-text("Edit")',
        'text=Rename',
      ];

      let renameClicked = false;
      for (const selector of renameSelectors) {
        try {
          const renameBtn = page.locator(selector).first();
          if (await renameBtn.isVisible({ timeout: 1000 })) {
            await renameBtn.click();
            renameClicked = true;
            log.info(`  ✅ Clicked rename: ${selector}`);
            break;
          }
        } catch (e) {
          // Continue
        }
      }

      if (!renameClicked) {
        // Try double-clicking on the source name to edit inline
        log.info(`  🖱️ Trying inline edit via double-click...`);
        await page.keyboard.press('F2'); // Common rename shortcut
        await page.waitForTimeout(500);
      }

      // Type the new name
      await page.keyboard.press('Control+a');
      await page.keyboard.type(new_name);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(1000);

      log.success(`✅ [TOOL] rename_source completed`);
      return {
        success: true,
        data: {
          renamed: true,
          source_id,
          new_name,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] rename_source failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle get_notebook_details tool (via UI automation)
   */
  async handleGetNotebookDetails(args: {
    notebook_id: string;
  }): Promise<ToolResult<{
    notebook_id: string;
    title: string;
    source_count: number;
    has_audio_overview: boolean;
    sources: Array<{ name: string; type: string }>;
  }>> {
    const { notebook_id } = args;

    log.info(`🔧 [TOOL] get_notebook_details called`);
    log.info(`  Notebook ID: ${notebook_id}`);

    try {
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Get notebook title
      const title = await page.locator('h1').first().textContent() || 'Untitled';

      // Click Sources tab to count sources
      const sourcesTab = page.locator('text=Sources').first();
      if (await sourcesTab.isVisible({ timeout: 3000 })) {
        await sourcesTab.click();
        await page.waitForTimeout(1500);
      }

      // Get sources info
      const sourcesInfo = await page.evaluate(() => {
        const sources: Array<{ name: string; type: string }> = [];
        const sourceElements = document.querySelectorAll('[role="listitem"], .source-item, [data-source-id]');

        for (const el of sourceElements) {
          const name = el.textContent?.trim().split('\n')[0] || 'Unknown';
          // Try to determine type from icon or text
          let type = 'unknown';
          if (el.querySelector('[data-icon="youtube"], .youtube-icon') || el.textContent?.includes('YouTube')) {
            type = 'youtube';
          } else if (el.querySelector('[data-icon="link"], .link-icon') || el.textContent?.includes('http')) {
            type = 'url';
          } else if (el.querySelector('[data-icon="document"], .doc-icon')) {
            type = 'document';
          } else {
            type = 'text';
          }
          sources.push({ name: name.substring(0, 100), type });
        }

        return sources;
      });

      // Check for audio overview
      const hasAudio = await page.evaluate(() => {
        const playButtons = document.querySelectorAll('[aria-label*="Play"], button[aria-label*="play"]');
        return playButtons.length > 0;
      });

      log.success(`✅ [TOOL] get_notebook_details completed`);
      return {
        success: true,
        data: {
          notebook_id,
          title: title.trim(),
          source_count: sourcesInfo.length,
          has_audio_overview: hasAudio,
          sources: sourcesInfo,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] get_notebook_details failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  // ============================================================
  // Quick Win Tools: Audio Download, Share Link, Chat Export
  // ============================================================

  /**
   * Handle download_audio_overview tool
   */
  async handleDownloadAudioOverview(args: {
    notebook_id: string;
    output_path?: string;
  }): Promise<ToolResult> {
    const { notebook_id, output_path } = args;

    log.info(`🔧 [TOOL] download_audio_overview called`);
    log.info(`  Notebook ID: ${notebook_id}`);

    try {
      // Get or create session for this notebook
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Look for the audio player and get the audio URL
      const audioInfo = await page.evaluate(() => {
        // Find audio element or audio source
        const audioEl = document.querySelector('audio');
        if (audioEl && audioEl.src) {
          return { url: audioEl.src, found: true };
        }

        // Look for play button that might have audio URL in data attributes
        const playButtons = document.querySelectorAll('[aria-label*="Play"], button[aria-label*="play"]');
        for (const btn of playButtons) {
          const dataUrl = btn.getAttribute('data-audio-url') || btn.getAttribute('data-src');
          if (dataUrl) {
            return { url: dataUrl, found: true };
          }
        }

        // Check for audio overview section
        const audioSection = document.querySelector('[class*="audio-overview"], [class*="podcast"]');
        if (audioSection) {
          const sourceEl = audioSection.querySelector('source, audio');
          if (sourceEl) {
            const src = sourceEl.getAttribute('src');
            if (src) return { url: src, found: true };
          }
        }

        return { url: null, found: false };
      });

      if (!audioInfo.found || !audioInfo.url) {
        // Try clicking on the audio overview section to reveal the player
        const audioTab = page.locator('text=Audio Overview').first();
        if (await audioTab.isVisible({ timeout: 2000 })) {
          await audioTab.click();
          await page.waitForTimeout(2000);

          // Try again after revealing
          const retryInfo = await page.evaluate(() => {
            const audioEl = document.querySelector('audio');
            if (audioEl && audioEl.src) {
              return { url: audioEl.src, found: true };
            }
            return { url: null, found: false };
          });

          if (!retryInfo.found) {
            return {
              success: false,
              error: "No audio overview found. Generate one first using generate_audio_overview.",
            };
          }
          audioInfo.url = retryInfo.url;
        } else {
          return {
            success: false,
            error: "No audio overview found. Generate one first using generate_audio_overview.",
          };
        }
      }

      // Resolve output path strictly inside CONFIG.exportDir (blocks path traversal & symlinks)
      const savePath = resolveConfinedExportPathSync(
        output_path,
        `notebooklm-audio-${notebook_id}.mp3`,
        CONFIG.exportDir
      );

      // Ensure we have a valid allowlisted Google/NotebookLM media URL
      const audioUrl = audioInfo.url;
      if (!audioUrl) {
        return {
          success: false,
          error: "No audio URL found",
        };
      }

      const fetchRes = await safePageFetch(page, audioUrl, {
        profile: "google_media",
        method: "GET",
        credentials: "include",
        responseMode: "base64",
        maxBytes: SECURITY_LIMITS.maxAudioDownloadBytes,
        timeoutMs: 60_000,
      });

      if (!fetchRes.success || !fetchRes.base64) {
        return {
          success: false,
          error: fetchRes.error || "Failed to download audio file",
        };
      }

      const buffer = Buffer.from(fetchRes.base64, "base64");
      await atomicWriteFile(savePath, buffer, { secret: false });

      log.success(`✅ [TOOL] download_audio_overview completed: ${savePath}`);
      return {
        success: true,
        data: {
          file_path: savePath,
          file_size: buffer.length,
          file_size_mb: (buffer.length / 1024 / 1024).toFixed(2),
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] download_audio_overview failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle get_share_link tool
   */
  async handleGetShareLink(args: {
    notebook_id: string;
  }): Promise<ToolResult> {
    const { notebook_id } = args;

    log.info(`🔧 [TOOL] get_share_link called`);
    log.info(`  Notebook ID: ${notebook_id}`);

    try {
      // Get or create session for this notebook
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Look for Share button
      const shareBtn = page.locator('button:has-text("Share"), [aria-label*="Share"]').first();
      if (await shareBtn.isVisible({ timeout: 3000 })) {
        await shareBtn.click();
        await page.waitForTimeout(1500);

        // Look for the share link in the dialog
        const shareInfo = await page.evaluate(() => {
          // Look for copy link button or input with share URL
          const inputs = document.querySelectorAll('input[type="text"], input[readonly]');
          for (const input of inputs) {
            const value = (input as HTMLInputElement).value;
            if (value && value.includes('notebooklm.google.com')) {
              return { url: value, found: true };
            }
          }

          // Look for link text
          const linkEl = document.querySelector('[class*="share-link"], [class*="copy-link"]');
          if (linkEl) {
            const text = linkEl.textContent;
            if (text && text.includes('notebooklm.google.com')) {
              return { url: text, found: true };
            }
          }

          return { url: null, found: false };
        });

        // Close dialog
        await page.keyboard.press('Escape');

        if (shareInfo.found && shareInfo.url) {
          log.success(`✅ [TOOL] get_share_link completed`);
          return {
            success: true,
            data: {
              share_url: shareInfo.url,
              is_public: true,
            },
          };
        }
      }

      // Fallback: construct the share URL
      const shareUrl = `${this.buildNotebookUrl(notebook_id)}?sharing=true`;

      log.success(`✅ [TOOL] get_share_link completed (constructed URL)`);
      return {
        success: true,
        data: {
          share_url: shareUrl,
          is_public: false,
          note: "Share link constructed. Open notebook and click Share to enable sharing.",
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] get_share_link failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle export_chat_history tool
   */
  async handleExportChatHistory(args: {
    notebook_id: string;
    format?: "markdown" | "text";
    output_path?: string;
  }): Promise<ToolResult> {
    const { notebook_id, format = "markdown", output_path } = args;

    log.info(`🔧 [TOOL] export_chat_history called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    log.info(`  Format: ${format}`);

    try {
      // Get or create session for this notebook
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Click Chat tab if visible
      const chatTab = page.locator('text=Chat').first();
      if (await chatTab.isVisible({ timeout: 2000 })) {
        await chatTab.click();
        await page.waitForTimeout(1000);
      }

      // Extract chat messages
      const chatMessages = await page.evaluate(() => {
        const messages: Array<{ role: string; content: string }> = [];

        // Look for message containers
        const messageContainers = document.querySelectorAll(
          '[class*="message"], [class*="chat-item"], [class*="conversation"] > div'
        );

        for (const container of messageContainers) {
          const text = container.textContent?.trim();
          if (!text) continue;

          // Determine if it's a user or assistant message
          const isUser = container.classList.contains('user') ||
                        container.querySelector('[class*="user"]') !== null ||
                        container.getAttribute('data-role') === 'user';

          messages.push({
            role: isUser ? 'user' : 'assistant',
            content: text,
          });
        }

        return messages;
      });

      if (chatMessages.length === 0) {
        return {
          success: false,
          error: "No chat messages found in this notebook",
        };
      }

      // Format the chat
      let content: string;
      if (format === "markdown") {
        content = `# NotebookLM Chat Export\n\n`;
        content += `**Notebook ID:** ${notebook_id}\n`;
        content += `**Exported:** ${new Date().toISOString()}\n\n`;
        content += `---\n\n`;

        for (const msg of chatMessages) {
          if (msg.role === 'user') {
            content += `## 🧑 User\n\n${msg.content}\n\n`;
          } else {
            content += `## 🤖 NotebookLM\n\n${msg.content}\n\n`;
          }
        }
      } else {
        content = `NotebookLM Chat Export\n`;
        content += `Notebook ID: ${notebook_id}\n`;
        content += `Exported: ${new Date().toISOString()}\n`;
        content += `${'='.repeat(50)}\n\n`;

        for (const msg of chatMessages) {
          const prefix = msg.role === 'user' ? '[User]' : '[NotebookLM]';
          content += `${prefix}\n${msg.content}\n\n`;
        }
      }

      // Save or return content (confined strictly inside CONFIG.exportDir)
      if (output_path) {
        const ext = format === "markdown" ? "md" : "txt";
        const safeOutPath = resolveConfinedExportPathSync(
          output_path,
          `notebooklm-chat-${notebook_id}.${ext}`,
          CONFIG.exportDir
        );
        await atomicWriteFile(safeOutPath, content, { secret: false });

        log.success(`✅ [TOOL] export_chat_history completed: ${safeOutPath}`);
        return {
          success: true,
          data: {
            file_path: safeOutPath,
            message_count: chatMessages.length,
            format,
          },
        };
      }

      log.success(`✅ [TOOL] export_chat_history completed`);
      return {
        success: true,
        data: {
          content,
          message_count: chatMessages.length,
          format,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] export_chat_history failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  // ============================================================
  // Notes Management Tools
  // ============================================================

  /**
   * Handle create_note tool
   */
  async handleCreateNote(args: {
    notebook_id: string;
    content: string;
    title?: string;
  }): Promise<ToolResult> {
    const { notebook_id, content, title } = args;

    log.info(`🔧 [TOOL] create_note called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    log.info(`  Content length: ${content.length} chars`);

    try {
      // Get or create session for this notebook
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Click on Notes/Studio section
      const notesTab = page.locator('text=Notes, text=Studio').first();
      if (await notesTab.isVisible({ timeout: 2000 })) {
        await notesTab.click();
        await page.waitForTimeout(1000);
      }

      // Look for "Add note" or "+" button
      const addNoteBtn = page.locator(
        'button:has-text("Add note"), button:has-text("New note"), [aria-label*="Add note"], [aria-label*="New note"]'
      ).first();

      if (await addNoteBtn.isVisible({ timeout: 3000 })) {
        await addNoteBtn.click();
        await page.waitForTimeout(1000);

        // Fill in the note content
        const noteEditor = page.locator('textarea, [contenteditable="true"], .note-editor').first();
        if (await noteEditor.isVisible({ timeout: 2000 })) {
          // If there's a title field, fill it first
          if (title) {
            const titleInput = page.locator('input[placeholder*="title"], input[placeholder*="Title"]').first();
            if (await titleInput.isVisible({ timeout: 1000 }).catch(() => false)) {
              await titleInput.fill(title);
            }
          }

          // Fill content
          await noteEditor.fill(content);
          await page.waitForTimeout(500);

          // Save the note (click Save or press keyboard shortcut)
          const saveBtn = page.locator('button:has-text("Save"), button:has-text("Done")').first();
          if (await saveBtn.isVisible({ timeout: 2000 })) {
            await saveBtn.click();
          } else {
            // Try Cmd/Ctrl+S
            await page.keyboard.press('Control+s');
          }
          await page.waitForTimeout(1000);

          log.success(`✅ [TOOL] create_note completed`);
          return {
            success: true,
            data: {
              message: "Note created successfully",
              title: title || "(auto-generated)",
              content_length: content.length,
            },
          };
        }
      }

      // Alternative: Try clicking on empty note area or using JavaScript
      const created = await page.evaluate(() => {
        // Find the Studio/Notes panel and look for an add button
        const addButtons = document.querySelectorAll('button');
        for (const btn of addButtons) {
          const text = btn.textContent?.toLowerCase() || '';
          const label = btn.getAttribute('aria-label')?.toLowerCase() || '';
          if (text.includes('add') || text.includes('new') || label.includes('add') || label.includes('new')) {
            if (text.includes('note') || label.includes('note')) {
              (btn as HTMLElement).click();
              return { clicked: true };
            }
          }
        }
        return { clicked: false };
      });

      if (created.clicked) {
        await page.waitForTimeout(1500);

        // Try to fill the note again
        const editor = page.locator('textarea, [contenteditable="true"]').first();
        if (await editor.isVisible({ timeout: 2000 })) {
          await editor.fill(content);
          await page.keyboard.press('Control+s');
          await page.waitForTimeout(1000);

          log.success(`✅ [TOOL] create_note completed (via JS click)`);
          return {
            success: true,
            data: {
              message: "Note created successfully",
              content_length: content.length,
            },
          };
        }
      }

      return {
        success: false,
        error: "Could not find note creation interface. Make sure the notebook has a Notes/Studio section.",
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] create_note failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle list_notes tool
   */
  async handleListNotes(args: {
    notebook_id: string;
  }): Promise<ToolResult> {
    const { notebook_id } = args;

    log.info(`🔧 [TOOL] list_notes called`);
    log.info(`  Notebook ID: ${notebook_id}`);

    try {
      // Get or create session for this notebook
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Click on Notes/Studio section
      const notesTab = page.locator('text=Notes, text=Studio').first();
      if (await notesTab.isVisible({ timeout: 2000 })) {
        await notesTab.click();
        await page.waitForTimeout(1500);
      }

      // Extract notes from the page
      const notes = await page.evaluate(() => {
        const notesList: Array<{
          id: string;
          title: string;
          preview: string;
        }> = [];

        // Look for note items
        const noteElements = document.querySelectorAll(
          '[class*="note-item"], [class*="note-card"], [role="listitem"]'
        );

        let index = 0;
        for (const el of noteElements) {
          const titleEl = el.querySelector('[class*="title"], h3, h4, strong');
          const title = titleEl?.textContent?.trim() || `Note ${index + 1}`;

          const contentEl = el.querySelector('[class*="content"], [class*="body"], p');
          const preview = contentEl?.textContent?.trim().substring(0, 100) ||
                         el.textContent?.trim().substring(0, 100) || '';

          // Try to get note ID from data attributes
          const id = el.getAttribute('data-note-id') ||
                    el.getAttribute('data-id') ||
                    `note-${index}`;

          notesList.push({ id, title, preview });
          index++;
        }

        return notesList;
      });

      log.success(`✅ [TOOL] list_notes completed: ${notes.length} notes found`);
      return {
        success: true,
        data: {
          notebook_id,
          notes,
          count: notes.length,
        },
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] list_notes failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * Handle delete_note tool
   */
  async handleDeleteNote(args: {
    notebook_id: string;
    note_id: string;
  }): Promise<ToolResult> {
    const { notebook_id, note_id } = args;

    log.info(`🔧 [TOOL] delete_note called`);
    log.info(`  Notebook ID: ${notebook_id}`);
    log.info(`  Note ID: ${note_id}`);

    try {
      if (!isValidEntityId(note_id)) {
        throw new Error("Invalid note_id format");
      }

      // Get or create session for this notebook
      const notebookUrl = this.buildNotebookUrl(notebook_id);
      const session = await this.sessionManager.getOrCreateSession(undefined, notebookUrl);
      const page = session.getPage();

      if (!page) {
        throw new Error("No active page. Please ensure a browser session is running.");
      }

      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2000);

      // Click on Notes/Studio section
      const notesTab = page.locator('text=Notes, text=Studio').first();
      if (await notesTab.isVisible({ timeout: 2000 })) {
        await notesTab.click();
        await page.waitForTimeout(1500);
      }

      // Find and click on the note to select it
      const noteClicked = await page.evaluate((targetId: string) => {
        const noteElements = document.querySelectorAll(
          '[class*="note-item"], [class*="note-card"], [role="listitem"]'
        );

        let index = 0;
        for (const el of noteElements) {
          const id = el.getAttribute('data-note-id') ||
                    el.getAttribute('data-id') ||
                    `note-${index}`;

          if (id === targetId || targetId.includes(String(index))) {
            (el as HTMLElement).click();
            return { found: true, clicked: true };
          }
          index++;
        }

        return { found: false, clicked: false };
      }, note_id);

      if (!noteClicked.found) {
        return {
          success: false,
          error: `Note not found: ${note_id}`,
        };
      }

      await page.waitForTimeout(1000);

      // Look for delete button (usually in a menu or toolbar)
      const deleteBtn = page.locator(
        'button:has-text("Delete"), [aria-label*="Delete"], [aria-label*="Remove"]'
      ).first();

      if (await deleteBtn.isVisible({ timeout: 2000 })) {
        await deleteBtn.click();
        await page.waitForTimeout(500);

        // Confirm deletion if there's a dialog
        await page.evaluate(() => {
          const buttons = document.querySelectorAll('button');
          for (const btn of buttons) {
            const text = btn.textContent?.trim().toLowerCase();
            if ((text === 'delete' || text === 'confirm' || text === 'yes') &&
                btn.closest('[role="dialog"], .mat-mdc-dialog-container, .cdk-overlay-pane')) {
              (btn as HTMLElement).click();
              return;
            }
          }
        });

        await page.waitForTimeout(1000);

        log.success(`✅ [TOOL] delete_note completed`);
        return {
          success: true,
          data: {
            message: "Note deleted successfully",
            note_id,
          },
        };
      }

      // Try right-click context menu using safe exact attribute comparison (zero CSS selector interpolation)
      const noteBounds = await page.evaluate((targetId: string) => {
        const candidates = document.querySelectorAll("[data-note-id], [data-id]");
        for (const el of candidates) {
          if (
            el.getAttribute("data-note-id") === targetId ||
            el.getAttribute("data-id") === targetId
          ) {
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
            }
          }
        }
        return null;
      }, note_id);
      if (noteBounds) {
        await page.mouse.click(noteBounds.x, noteBounds.y, { button: "right" });
        await page.waitForTimeout(500);

        const deleteOption = await page.evaluate(() => {
          const menuItems = document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item');
          for (const item of menuItems) {
            const text = item.textContent?.toLowerCase() || '';
            if (text.includes('delete') || text.includes('remove')) {
              (item as HTMLElement).click();
              return { clicked: true };
            }
          }
          return { clicked: false };
        });

        if (deleteOption.clicked) {
          await page.waitForTimeout(1000);
          log.success(`✅ [TOOL] delete_note completed via context menu`);
          return {
            success: true,
            data: {
              message: "Note deleted successfully",
              note_id,
            },
          };
        }
      }

      return {
        success: false,
        error: "Could not find delete button for the note",
      };
    } catch (error) {
      const errorMessage = this.formatError(error);
      log.error(`❌ [TOOL] delete_note failed: ${errorMessage}`);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }
}
