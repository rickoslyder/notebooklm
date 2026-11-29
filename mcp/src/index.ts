#!/usr/bin/env node

/**
 * NotebookLM MCP Server
 *
 * MCP Server for Google NotebookLM with hardened session lifecycle,
 * strict Zod runtime argument validation, atomic persistence, and secret redaction.
 */

import os from "node:os";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import { AuthManager } from "./auth/auth-manager.js";
import { SessionManager } from "./session/session-manager.js";
import { NotebookLibrary } from "./library/notebook-library.js";
import { ToolHandlers, buildToolDefinitions } from "./tools/index.js";
import {
  extractProgressToken,
  parseToolArgs,
} from "./tools/schemas.js";
import { ResourceHandlers } from "./resources/resource-handlers.js";
import { SettingsManager } from "./utils/settings-manager.js";
import { CliHandler } from "./utils/cli-handler.js";
import { CONFIG } from "./config.js";
import { log } from "./utils/logger.js";
import { sanitizeErrorMessage } from "./primitives/redact.js";

class NotebookLMMCPServer {
  private server: Server;
  private authManager: AuthManager;
  private sessionManager: SessionManager;
  private library: NotebookLibrary;
  private toolHandlers: ToolHandlers;
  private resourceHandlers: ResourceHandlers;
  private settingsManager: SettingsManager;
  private toolDefinitions: Tool[];

  constructor() {
    this.server = new Server(
      {
        name: "notebooklm-mcp-enhanced",
        version: "1.0.0",
      },
      {
        capabilities: {
          tools: {},
          resources: {},
          prompts: {},
          completions: {},
          logging: {},
        },
      }
    );

    this.authManager = new AuthManager();
    this.sessionManager = new SessionManager(this.authManager);
    this.library = new NotebookLibrary();
    this.settingsManager = new SettingsManager();

    this.toolHandlers = new ToolHandlers(
      this.sessionManager,
      this.authManager,
      this.library
    );
    this.resourceHandlers = new ResourceHandlers(this.library);

    const allTools = buildToolDefinitions(this.library);
    this.toolDefinitions = this.settingsManager.filterTools(allTools);

    this.setupHandlers();
    this.setupShutdownHandlers();

    const activeSettings = this.settingsManager.getEffectiveSettings();
    log.info("🚀 NotebookLM MCP Server (Enhanced) initialized");
    log.info(
      `  Profile: ${activeSettings.profile} (${this.toolDefinitions.length} tools active)`
    );
  }

  private setupHandlers(): void {
    this.resourceHandlers.registerHandlers(this.server);

    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      log.info("📋 [MCP] list_tools request received");
      return {
        tools: this.toolDefinitions,
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: rawArgs } = request.params;
      const progressToken = extractProgressToken(rawArgs);

      log.info(`🔧 [MCP] Tool call: ${name}`);

      const sendProgress = async (
        message: string,
        progress?: number,
        total?: number
      ) => {
        if (progressToken !== undefined) {
          await this.server.notification({
            method: "notifications/progress",
            params: {
              progressToken,
              message,
              ...(progress !== undefined && { progress }),
              ...(total !== undefined && { total }),
            },
          });
        }
      };

      try {
        let result: unknown;

        switch (name) {
          case "ask_question":
            result = await this.toolHandlers.handleAskQuestion(
              parseToolArgs("ask_question", rawArgs),
              sendProgress
            );
            break;

          case "add_notebook":
            result = await this.toolHandlers.handleAddNotebook(
              parseToolArgs("add_notebook", rawArgs)
            );
            break;

          case "list_notebooks":
            parseToolArgs("list_notebooks", rawArgs);
            result = await this.toolHandlers.handleListNotebooks();
            break;

          case "get_notebook":
            result = await this.toolHandlers.handleGetNotebook(
              parseToolArgs("get_notebook", rawArgs)
            );
            break;

          case "select_notebook":
            result = await this.toolHandlers.handleSelectNotebook(
              parseToolArgs("select_notebook", rawArgs)
            );
            break;

          case "update_notebook":
            result = await this.toolHandlers.handleUpdateNotebook(
              parseToolArgs("update_notebook", rawArgs)
            );
            break;

          case "remove_notebook":
            result = await this.toolHandlers.handleRemoveNotebook(
              parseToolArgs("remove_notebook", rawArgs)
            );
            break;

          case "search_notebooks":
            result = await this.toolHandlers.handleSearchNotebooks(
              parseToolArgs("search_notebooks", rawArgs)
            );
            break;

          case "get_library_stats":
            parseToolArgs("get_library_stats", rawArgs);
            result = await this.toolHandlers.handleGetLibraryStats();
            break;

          case "list_sessions":
            parseToolArgs("list_sessions", rawArgs);
            result = await this.toolHandlers.handleListSessions();
            break;

          case "close_session":
            result = await this.toolHandlers.handleCloseSession(
              parseToolArgs("close_session", rawArgs)
            );
            break;

          case "reset_session":
            result = await this.toolHandlers.handleResetSession(
              parseToolArgs("reset_session", rawArgs)
            );
            break;

          case "get_health":
            parseToolArgs("get_health", rawArgs);
            result = await this.toolHandlers.handleGetHealth();
            break;

          case "setup_auth":
            result = await this.toolHandlers.handleSetupAuth(
              parseToolArgs("setup_auth", rawArgs),
              sendProgress
            );
            break;

          case "re_auth":
            result = await this.toolHandlers.handleReAuth(
              parseToolArgs("re_auth", rawArgs),
              sendProgress
            );
            break;

          case "cleanup_data":
            result = await this.toolHandlers.handleCleanupData(
              parseToolArgs("cleanup_data", rawArgs)
            );
            break;

          case "create_notebook":
            result = await this.toolHandlers.handleCreateNotebook(
              parseToolArgs("create_notebook", rawArgs)
            );
            break;

          case "add_source":
            result = await this.toolHandlers.handleAddSource(
              parseToolArgs("add_source", rawArgs)
            );
            break;

          case "add_sources_bulk":
            result = await this.toolHandlers.handleAddSourcesBulk(
              parseToolArgs("add_sources_bulk", rawArgs)
            );
            break;

          case "list_notebook_sources":
            result = await this.toolHandlers.handleListNotebookSources(
              parseToolArgs("list_notebook_sources", rawArgs)
            );
            break;

          case "list_all_notebooks":
            parseToolArgs("list_all_notebooks", rawArgs);
            result = await this.toolHandlers.handleListAllNotebooks();
            break;

          case "import_youtube_playlist":
            result = await this.toolHandlers.handleImportYouTubePlaylist(
              parseToolArgs("import_youtube_playlist", rawArgs)
            );
            break;

          case "import_rss_feed":
            result = await this.toolHandlers.handleImportRSSFeed(
              parseToolArgs("import_rss_feed", rawArgs)
            );
            break;

          case "delete_source":
            result = await this.toolHandlers.handleDeleteSource(
              parseToolArgs("delete_source", rawArgs)
            );
            break;

          case "delete_notebook_permanently":
            result = await this.toolHandlers.handleDeleteNotebookPermanently(
              parseToolArgs("delete_notebook_permanently", rawArgs)
            );
            break;

          case "generate_audio_overview":
            result = await this.toolHandlers.handleGenerateAudioOverview(
              parseToolArgs("generate_audio_overview", rawArgs)
            );
            break;

          case "get_audio_overview_status":
            result = await this.toolHandlers.handleGetAudioOverviewStatus(
              parseToolArgs("get_audio_overview_status", rawArgs)
            );
            break;

          case "rename_notebook":
            result = await this.toolHandlers.handleRenameNotebook(
              parseToolArgs("rename_notebook", rawArgs)
            );
            break;

          case "rename_source":
            result = await this.toolHandlers.handleRenameSource(
              parseToolArgs("rename_source", rawArgs)
            );
            break;

          case "get_notebook_details":
            result = await this.toolHandlers.handleGetNotebookDetails(
              parseToolArgs("get_notebook_details", rawArgs)
            );
            break;

          case "download_audio_overview":
            result = await this.toolHandlers.handleDownloadAudioOverview(
              parseToolArgs("download_audio_overview", rawArgs)
            );
            break;

          case "get_share_link":
            result = await this.toolHandlers.handleGetShareLink(
              parseToolArgs("get_share_link", rawArgs)
            );
            break;

          case "export_chat_history":
            result = await this.toolHandlers.handleExportChatHistory(
              parseToolArgs("export_chat_history", rawArgs)
            );
            break;

          case "create_note":
            result = await this.toolHandlers.handleCreateNote(
              parseToolArgs("create_note", rawArgs)
            );
            break;

          case "list_notes":
            result = await this.toolHandlers.handleListNotes(
              parseToolArgs("list_notes", rawArgs)
            );
            break;

          case "delete_note":
            result = await this.toolHandlers.handleDeleteNote(
              parseToolArgs("delete_note", rawArgs)
            );
            break;

          default:
            log.error(`❌ [MCP] Unknown tool: ${name}`);
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      success: false,
                      error: `Unknown tool: ${name}`,
                    },
                    null,
                    2
                  ),
                },
              ],
            };
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        const safeMessage = sanitizeErrorMessage(error, os.homedir());
        log.error(`❌ [MCP] Tool execution error: ${safeMessage}`);

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  success: false,
                  error: safeMessage,
                },
                null,
                2
              ),
            },
          ],
        };
      }
    });
  }

  private setupShutdownHandlers(): void {
    let shuttingDown = false;

    const shutdown = async (signal: string) => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;

      log.info(`\n🛑 Received ${signal}, shutting down gracefully...`);

      try {
        await this.toolHandlers.cleanup();
        await this.server.close();
        log.success("✅ Shutdown complete");
        process.exit(0);
      } catch (error) {
        log.error(`❌ Error during shutdown: ${error}`);
        process.exit(1);
      }
    };

    const requestShutdown = (signal: string) => {
      void shutdown(signal);
    };

    process.on("SIGINT", () => requestShutdown("SIGINT"));
    process.on("SIGTERM", () => requestShutdown("SIGTERM"));

    process.on("uncaughtException", (error) => {
      log.error(`💥 Uncaught exception: ${error.message}`);
      requestShutdown("uncaughtException");
    });

    process.on("unhandledRejection", (reason) => {
      log.error(`💥 Unhandled rejection: ${String(reason)}`);
      requestShutdown("unhandledRejection");
    });
  }

  async start(): Promise<void> {
    log.info("🎯 Starting NotebookLM MCP Server...");
    log.info(`  Headless: ${CONFIG.headless}`);
    log.info(`  Max Sessions: ${CONFIG.maxSessions}`);
    log.info(`  Session Timeout: ${CONFIG.sessionTimeout}s`);
    log.info(`  Stealth: ${CONFIG.stealthEnabled}`);

    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    log.success("✅ MCP Server connected via stdio");
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 0 && args[0] === "config") {
    const cli = new CliHandler();
    await cli.handleCommand(args);
    process.exit(0);
  }

  try {
    const server = new NotebookLMMCPServer();
    await server.start();
  } catch (error) {
    log.error(`💥 Fatal error starting server: ${sanitizeErrorMessage(error, os.homedir())}`);
    process.exit(1);
  }
}

void main();
