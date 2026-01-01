/**
 * NotebookLM API Client
 *
 * Direct API client for NotebookLM using the reverse-engineered BatchExecute RPC.
 * Uses the browser context from the MCP session for authentication.
 *
 * Based on the Chrome extension implementation but adapted for MCP browser automation.
 *
 * RPC IDs:
 * - CCqFvf: Create notebook
 * - wXbhsf: List notebooks
 * - izAoDd: Add source (URL/Text/YouTube)
 * - gArtLc: List sources (legacy)
 * - rLM1Ne: Get notebook sources
 * - WWINqb: Delete notebook
 */

import type { Page } from "patchright";
import type {
  SessionParams,
  Notebook,
  Source,
  AddSourceResult,
  BulkSourceResult,
  NotebookSource,
} from "./types.js";
import { log } from "../utils/logger.js";

export class NotebookLMAPIClient {
  private baseURL = "https://notebooklm.google.com";
  private batchExecuteURL = "/_/LabsTailwindUi/data/batchexecute";
  private sessionParams: SessionParams | null = null;
  private page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  /**
   * Extract session parameters from the NotebookLM page
   */
  async extractSessionParams(): Promise<SessionParams> {
    if (this.sessionParams) {
      return this.sessionParams;
    }

    log.info("📋 Extracting session parameters from page...");

    try {
      const params = await this.page.evaluate(() => {
        const wizData = (window as any).WIZ_global_data || {};
        return {
          at: wizData.SNlM0e || "",
          sid: wizData.FdrFJe || "",
          bl: wizData.cfb2h || "boq_labs-tailwind-frontend_20241030.03_p0",
          hasWizData: !!(window as any).WIZ_global_data,
          url: window.location.href,
        };
      });

      log.info(`  📊 WIZ data: hasWizData=${params.hasWizData}, at=${params.at ? 'present' : 'missing'}, sid=${params.sid ? 'present' : 'missing'}, url=${params.url}`);

      if (!params.at || !params.sid) {
        throw new Error(
          `Session data not loaded. hasWizData=${params.hasWizData}, at=${!!params.at}, sid=${!!params.sid}`
        );
      }

      this.sessionParams = params;
      log.success("✅ Session parameters extracted");
      return this.sessionParams;
    } catch (error) {
      log.error(`❌ Failed to extract session params: ${error}`);
      throw error;
    }
  }

  /**
   * Build the BatchExecute URL with required parameters
   */
  private buildBatchURL(
    rpcId: string,
    sourcePath: string,
    reqId = 1
  ): string {
    if (!this.sessionParams) {
      throw new Error("Session params not initialized");
    }

    const { sid, bl } = this.sessionParams;
    const params = new URLSearchParams({
      rpcids: rpcId,
      "source-path": sourcePath,
      bl: bl,
      "f.sid": sid,
      hl: "en",
      _reqid: String(reqId),
      rt: "c",
    });

    return `${this.batchExecuteURL}?${params}`;
  }

  /**
   * Parse BatchExecute response
   */
  private parseResponse(text: string): any {
    const cleaned = text.replace(/^\)\]\}'\s*\n/, "");
    const lines = cleaned.split("\n").filter((line) => line.trim());
    const jsonChunks: any[] = [];

    for (const line of lines) {
      if (/^\d+$/.test(line)) {
        continue;
      }

      try {
        const parsed = JSON.parse(line);
        jsonChunks.push(parsed);
      } catch {
        // Not JSON, skip
      }
    }

    for (const chunk of jsonChunks) {
      if (Array.isArray(chunk)) {
        for (const item of chunk) {
          if (Array.isArray(item) && item[0] === "wrb.fr" && item[2]) {
            return JSON.parse(item[2]);
          }
        }
      }
    }

    return jsonChunks[0] || null;
  }

  /**
   * Make a BatchExecute RPC request using the browser context
   */
  private async request(
    rpcId: string,
    data: any,
    sourcePath = "/",
    reqId = Math.floor(Math.random() * 1000000)
  ): Promise<any> {
    await this.extractSessionParams();

    if (!this.sessionParams) {
      throw new Error("Session params not initialized");
    }

    const { at } = this.sessionParams;
    const jsonData = JSON.stringify(data);
    const requestData = [[[rpcId, jsonData, null, "generic"]]];

    const bodyString = new URLSearchParams({
      "f.req": JSON.stringify(requestData),
      at: at,
    }).toString();

    const url = this.buildBatchURL(rpcId, sourcePath, reqId);

    log.info(`📡 Making RPC request: ${rpcId}`);

    // Execute fetch in the browser context with credentials
    const result = await this.page.evaluate(
      async ({ url, bodyString }: { url: string; bodyString: string }) => {
        try {
          const response = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
            },
            body: bodyString,
            credentials: "include",
          });

          if (!response.ok) {
            return {
              success: false,
              error: `Request failed: ${response.status}`,
            };
          }

          const text = await response.text();
          return {
            success: true,
            text: text,
          };
        } catch (error) {
          return {
            success: false,
            error: (error as Error).message,
          };
        }
      },
      { url, bodyString }
    );

    if (!result.success) {
      throw new Error(result.error);
    }

    return this.parseResponse(result.text!);
  }

  /**
   * List all notebooks
   */
  async listNotebooks(): Promise<Notebook[]> {
    log.info("📚 Listing notebooks...");

    const data = [null, 1, null, [2]];
    const result = await this.request("wXbhsf", data, "/");

    if (result && result[0] && Array.isArray(result[0])) {
      const notebooks = result[0];
      const parsed = notebooks.map((nb: any) => ({
        id: nb[2],
        title: nb[0] || "Untitled Notebook",
        emoji: nb[3] || "",
        raw: nb,
      }));
      log.success(`✅ Found ${parsed.length} notebooks`);
      return parsed;
    }

    return [];
  }

  /**
   * Create a new notebook
   */
  async createNotebook(title = ""): Promise<Notebook> {
    log.info(`📔 Creating notebook: "${title || "Untitled"}"...`);

    const data = [
      title,
      null,
      null,
      [2],
      [1, null, null, null, null, null, null, null, null, null, [1]],
    ];
    const result = await this.request("CCqFvf", data, "/");

    if (result && result.length > 2) {
      const notebook = {
        id: result[2],
        title: title || "Untitled Notebook",
        emoji: "",
      };
      log.success(`✅ Created notebook: ${notebook.id}`);
      return notebook;
    }

    throw new Error("Failed to create notebook");
  }

  /**
   * Add a source to a notebook
   */
  async addSource(notebookId: string, source: Source): Promise<AddSourceResult> {
    log.info(`📎 Adding ${source.type} source to notebook ${notebookId}...`);

    let sourceData: any;
    const sourcePath = `/notebook/${notebookId}`;

    if (source.type === "URL") {
      sourceData = [
        [[null, null, [source.url]]],
        notebookId,
        [2],
        [1, null, null, null, null, null, null, null, null, null, [1]],
      ];
    } else if (source.type === "TEXT") {
      sourceData = [
        [[null, [source.title || "Pasted Text", source.content], null, 2]],
        notebookId,
        [2],
        [1, null, null, null, null, null, null, null, null, null, [1]],
      ];
    } else if (source.type === "YOUTUBE") {
      sourceData = [
        [[null, null, null, null, null, null, null, [source.url]]],
        notebookId,
        [2],
        [1, null, null, null, null, null, null, null, null, null, [1]],
      ];
    } else {
      throw new Error("Unknown source type");
    }

    const result = await this.request("izAoDd", sourceData, sourcePath);

    if (result && result[0] && result[0][0]) {
      const addResult = {
        id: result[0][0][0],
        title: result[0][1] || source.title || source.url || "Source",
        status: "added" as const,
      };
      log.success(`✅ Added source: ${addResult.id}`);
      return addResult;
    }

    throw new Error("Failed to add source");
  }

  /**
   * Add multiple sources in a single batch request
   */
  async addSourcesBulk(
    notebookId: string,
    sources: Source[]
  ): Promise<BulkSourceResult> {
    log.info(`📎 Adding ${sources.length} sources in bulk to notebook ${notebookId}...`);

    const sourcePath = `/notebook/${notebookId}`;

    const sourcesArray = sources.map((source) => {
      if (source.type === "URL") {
        return [null, null, [source.url]];
      } else if (source.type === "TEXT") {
        return [null, [source.title || "Pasted Text", source.content], null, 2];
      } else if (source.type === "YOUTUBE") {
        return [null, null, null, null, null, null, null, [source.url]];
      } else {
        throw new Error("Unknown source type");
      }
    });

    const sourceData = [
      sourcesArray,
      notebookId,
      [2],
      [1, null, null, null, null, null, null, null, null, null, [1]],
    ];

    try {
      const result = await this.request("izAoDd", sourceData, sourcePath);

      if (result && result[0]) {
        log.success(`✅ Added ${sources.length} sources in bulk`);
        return {
          success: true,
          total: sources.length,
        };
      }

      throw new Error("Failed to add sources");
    } catch (error) {
      log.error(`❌ Bulk add failed: ${error}`);
      return {
        success: false,
        total: sources.length,
        errors: [(error as Error).message],
      };
    }
  }

  /**
   * Get sources in a notebook
   */
  async getNotebookSources(notebookId: string): Promise<NotebookSource[]> {
    log.info(`📋 Getting sources for notebook ${notebookId}...`);

    const data = [notebookId, null, [2]];
    const sourcePath = `/notebook/${notebookId}`;
    const result = await this.request("rLM1Ne", data, sourcePath);

    if (result && result[0] && Array.isArray(result[0][1])) {
      const sources = result[0][1];
      const parsed = sources.map((source: any) => ({
        id: source[0]?.[0],
        name: source[1] || "Untitled Source",
        type: this.determineSourceType(source),
        raw: source,
      }));
      log.success(`✅ Found ${parsed.length} sources`);
      return parsed;
    }

    return [];
  }

  /**
   * Determine source type from raw API data
   */
  private determineSourceType(source: any): "URL" | "TEXT" | "YOUTUBE" {
    if (source[7]) return "YOUTUBE";
    if (source[0]?.[2]) return "URL";
    if (source[1]) return "TEXT";
    return "URL";
  }

  /**
   * Delete a notebook
   */
  async deleteNotebook(notebookId: string): Promise<boolean> {
    log.info(`🗑️ Deleting notebook ${notebookId}...`);

    try {
      const data = [[notebookId], [2]];
      const result = await this.request("WWINqb", data, "/");

      const success = result !== null && result !== undefined;
      if (success) {
        log.success(`✅ Deleted notebook ${notebookId}`);
      }
      return success;
    } catch (error) {
      log.error(`❌ Failed to delete notebook: ${error}`);
      throw error;
    }
  }

  /**
   * Get notebook URL
   */
  getNotebookURL(notebookId: string): string {
    return `${this.baseURL}/notebook/${notebookId}`;
  }

  /**
   * Clear cached session params (call when session changes)
   */
  clearSession(): void {
    this.sessionParams = null;
  }

  /**
   * Update the page reference (call when page changes)
   */
  setPage(page: Page): void {
    this.page = page;
    this.sessionParams = null;
  }
}
