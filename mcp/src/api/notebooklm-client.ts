/**
 * NotebookLM API Client
 *
 * Direct API client for NotebookLM using the BatchExecute RPC.
 * Routes all network calls through primitives/http-safe.ts (`safePageFetch`)
 * and validates notebook IDs and source URLs via core/security-policy.ts.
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
import { safePageFetch } from "../primitives/http-safe.js";
import {
  isValidNotebookId,
  SECURITY_LIMITS,
  validateUrlForProfile,
} from "../core/security-policy.js";
import { getApiErrorPolicy } from "../core/auth-lifecycle.js";

interface WizWindow {
  WIZ_global_data?: {
    SNlM0e?: string;
    FdrFJe?: string;
    cfb2h?: string;
  };
}

/**
 * Pure BatchExecute response parser (exported for offline unit/property tests).
 */
export function parseBatchExecuteResponse(text: string): unknown {
  const cleaned = text.replace(/^\)\]\}'\s*\n/, "");
  const lines = cleaned.split("\n").filter((line) => line.trim().length > 0);
  const jsonChunks: unknown[] = [];

  for (const line of lines) {
    if (/^\d+$/.test(line.trim())) {
      continue;
    }
    try {
      jsonChunks.push(JSON.parse(line));
    } catch {
      // Ignore non-JSON framing line
    }
  }

  for (const chunk of jsonChunks) {
    if (Array.isArray(chunk)) {
      for (const item of chunk) {
        if (
          Array.isArray(item) &&
          item[0] === "wrb.fr" &&
          typeof item[2] === "string"
        ) {
          try {
            return JSON.parse(item[2]);
          } catch {
            return null;
          }
        }
      }
    }
  }

  return jsonChunks[0] ?? null;
}

export class NotebookLMAPIClient {
  private readonly baseURL = "https://notebooklm.google.com";
  private readonly batchExecuteURL = "/_/LabsTailwindUi/data/batchexecute";
  private sessionParams: SessionParams | null = null;
  private page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async extractSessionParams(): Promise<SessionParams> {
    if (this.sessionParams) {
      return this.sessionParams;
    }

    log.info("📋 Extracting session parameters from page...");

    try {
      const params = await this.page.evaluate(() => {
        const win = window as unknown as WizWindow;
        const wizData = win.WIZ_global_data ?? {};
        return {
          at: typeof wizData.SNlM0e === "string" ? wizData.SNlM0e : "",
          sid: typeof wizData.FdrFJe === "string" ? wizData.FdrFJe : "",
          bl:
            typeof wizData.cfb2h === "string" && wizData.cfb2h.length > 0
              ? wizData.cfb2h
              : "boq_labs-tailwind-frontend_20241030.03_p0",
          hasWizData: Boolean(win.WIZ_global_data),
          url: window.location.href,
        };
      });

      log.info(
        `  📊 WIZ data: hasWizData=${params.hasWizData}, at=${params.at ? "present" : "missing"}, sid=${params.sid ? "present" : "missing"}`
      );

      if (!params.at || !params.sid) {
        throw new Error(
          `Session data not loaded. hasWizData=${params.hasWizData}, at=${Boolean(params.at)}, sid=${Boolean(params.sid)}`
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

  private buildBatchURL(rpcId: string, sourcePath: string, reqId = 1): string {
    if (!this.sessionParams) {
      throw new Error("Session params not initialized");
    }

    const { sid, bl } = this.sessionParams;
    const params = new URLSearchParams({
      rpcids: rpcId,
      "source-path": sourcePath,
      bl,
      "f.sid": sid,
      hl: "en",
      _reqid: String(reqId),
      rt: "c",
    });

    return `${this.batchExecuteURL}?${params}`;
  }

  private validateSourceInput(source: Source): void {
    if (source.type === "URL") {
      if (!source.url) throw new Error("URL is required for URL source");
      const check = validateUrlForProfile(source.url, "public_http_or_https");
      if (!check.ok) throw new Error(check.error || "Invalid URL source");
    } else if (source.type === "YOUTUBE") {
      if (!source.url) throw new Error("URL is required for YOUTUBE source");
      const check = validateUrlForProfile(source.url, "youtube");
      if (!check.ok) throw new Error(check.error || "Invalid YouTube URL");
    } else if (source.type === "TEXT") {
      if (!source.content) throw new Error("Content is required for TEXT source");
      if (source.content.length > SECURITY_LIMITS.maxTextSourceChars) {
        throw new Error(
          `Text content exceeds maximum length (${SECURITY_LIMITS.maxTextSourceChars} chars)`
        );
      }
    } else {
      throw new Error("Unknown source type");
    }
  }

  private async request(
    rpcId: string,
    data: unknown,
    sourcePath = "/",
    reqId = Math.floor(Math.random() * 1_000_000)
  ): Promise<unknown> {
    await this.extractSessionParams();

    if (!this.sessionParams) {
      throw new Error("Session params not initialized");
    }

    const { at } = this.sessionParams;
    const jsonData = JSON.stringify(data);
    const requestData = [[[rpcId, jsonData, null, "generic"]]];

    const bodyString = new URLSearchParams({
      "f.req": JSON.stringify(requestData),
      at,
    }).toString();

    const url = this.buildBatchURL(rpcId, sourcePath, reqId);
    log.info(`📡 Making RPC request: ${rpcId}`);

    const maxAttempts = 2;
    let lastError = "NotebookLM RPC request failed";

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const result = await safePageFetch(this.page, url, {
        profile: "notebooklm",
        baseOrigin: this.baseURL,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        },
        body: bodyString,
        credentials: "include",
        responseMode: "text",
      });

      if (result.success) {
        return parseBatchExecuteResponse(result.text ?? "");
      }

      lastError = result.error || "NotebookLM RPC request failed";
      const policy = result.errorKind ? getApiErrorPolicy(result.errorKind) : null;
      if (policy?.requiresReauth) {
        this.clearSession();
      }
      if (!policy || policy.terminalForRequest || !policy.retryable || attempt >= maxAttempts) {
        throw new Error(lastError);
      }
      log.warning(`  ↻ Retrying transient NotebookLM RPC ${rpcId} (attempt ${attempt + 1}/${maxAttempts})...`);
    }

    throw new Error(lastError);
  }

  async listNotebooks(): Promise<Notebook[]> {
    log.info("📚 Listing notebooks...");

    const data = [null, 1, null, [2]];
    const result = await this.request("wXbhsf", data, "/");

    if (Array.isArray(result) && Array.isArray(result[0])) {
      const notebooks = result[0] as unknown[];
      const parsed: Notebook[] = notebooks
        .filter((nb): nb is unknown[] => Array.isArray(nb) && typeof nb[2] === "string")
        .map((nb) => ({
          id: String(nb[2]),
          title: typeof nb[0] === "string" && nb[0].length > 0 ? nb[0] : "Untitled Notebook",
          emoji: typeof nb[3] === "string" ? nb[3] : "",
          raw: nb,
        }));
      log.success(`✅ Found ${parsed.length} notebooks`);
      return parsed;
    }

    return [];
  }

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

    if (Array.isArray(result) && result.length > 2 && typeof result[2] === "string") {
      const notebook: Notebook = {
        id: result[2],
        title: title || "Untitled Notebook",
        emoji: "",
      };
      log.success(`✅ Created notebook: ${notebook.id}`);
      return notebook;
    }

    throw new Error("Failed to create notebook");
  }

  async addSource(notebookId: string, source: Source): Promise<AddSourceResult> {
    if (!isValidNotebookId(notebookId)) {
      throw new Error("Invalid notebook ID");
    }
    this.validateSourceInput(source);

    log.info(`📎 Adding ${source.type} source to notebook ${notebookId}...`);

    let sourceData: unknown;
    const sourcePath = `/notebook/${encodeURIComponent(notebookId)}`;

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
    } else {
      sourceData = [
        [[null, null, null, null, null, null, null, [source.url]]],
        notebookId,
        [2],
        [1, null, null, null, null, null, null, null, null, null, [1]],
      ];
    }

    const result = await this.request("izAoDd", sourceData, sourcePath);

    if (
      Array.isArray(result) &&
      Array.isArray(result[0]) &&
      Array.isArray(result[0][0]) &&
      typeof result[0][0][0] === "string"
    ) {
      const addResult: AddSourceResult = {
        id: result[0][0][0],
        title:
          typeof result[0][1] === "string" && result[0][1].length > 0
            ? result[0][1]
            : source.title || source.url || "Source",
        status: "added",
      };
      log.success(`✅ Added source: ${addResult.id}`);
      return addResult;
    }

    throw new Error("Failed to add source");
  }

  async addSourcesBulk(
    notebookId: string,
    sources: Source[]
  ): Promise<BulkSourceResult> {
    if (!isValidNotebookId(notebookId)) {
      return { success: false, total: sources.length, errors: ["Invalid notebook ID"] };
    }
    if (sources.length === 0 || sources.length > SECURITY_LIMITS.maxBulkSources) {
      return {
        success: false,
        total: sources.length,
        errors: [`Bulk source count must be between 1 and ${SECURITY_LIMITS.maxBulkSources}`],
      };
    }

    for (const source of sources) {
      this.validateSourceInput(source);
    }

    log.info(`📎 Adding ${sources.length} sources in bulk to notebook ${notebookId}...`);

    const sourcePath = `/notebook/${encodeURIComponent(notebookId)}`;
    const sourcesArray = sources.map((source) => {
      if (source.type === "URL") {
        return [null, null, [source.url]];
      }
      if (source.type === "TEXT") {
        return [null, [source.title || "Pasted Text", source.content], null, 2];
      }
      return [null, null, null, null, null, null, null, [source.url]];
    });

    const sourceData = [
      sourcesArray,
      notebookId,
      [2],
      [1, null, null, null, null, null, null, null, null, null, [1]],
    ];

    try {
      const result = await this.request("izAoDd", sourceData, sourcePath);
      if (Array.isArray(result) && result[0]) {
        log.success(`✅ Added ${sources.length} sources in bulk`);
        return { success: true, total: sources.length };
      }
      throw new Error("Failed to add sources");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error(`❌ Bulk add failed: ${message}`);
      return {
        success: false,
        total: sources.length,
        errors: [message],
      };
    }
  }

  async getNotebookSources(notebookId: string): Promise<NotebookSource[]> {
    if (!isValidNotebookId(notebookId)) {
      throw new Error("Invalid notebook ID");
    }
    log.info(`📋 Getting sources for notebook ${notebookId}...`);

    const data = [notebookId, null, [2]];
    const sourcePath = `/notebook/${encodeURIComponent(notebookId)}`;
    const result = await this.request("rLM1Ne", data, sourcePath);

    if (Array.isArray(result) && Array.isArray(result[0]) && Array.isArray(result[0][1])) {
      const sources = result[0][1] as unknown[];
      const parsed: NotebookSource[] = sources
        .filter((s): s is unknown[] => Array.isArray(s))
        .map((source) => {
          const idArr = Array.isArray(source[0]) ? source[0] : [];
          return {
            id: typeof idArr[0] === "string" ? idArr[0] : "",
            name: typeof source[1] === "string" && source[1].length > 0 ? source[1] : "Untitled Source",
            type: this.determineSourceType(source),
            raw: source,
          };
        });
      log.success(`✅ Found ${parsed.length} sources`);
      return parsed;
    }

    return [];
  }

  private determineSourceType(source: unknown[]): "URL" | "TEXT" | "YOUTUBE" {
    if (source[7]) return "YOUTUBE";
    if (Array.isArray(source[0]) && source[0][2]) return "URL";
    if (typeof source[1] === "string" && source[1].length > 0) return "TEXT";
    return "URL";
  }

  async deleteNotebook(notebookId: string): Promise<boolean> {
    if (!isValidNotebookId(notebookId)) {
      throw new Error("Invalid notebook ID");
    }
    log.info(`🗑️ Deleting notebook ${notebookId}...`);

    const data = [[notebookId], [2]];
    const result = await this.request("WWINqb", data, "/");
    return result !== null && result !== undefined;
  }

  getNotebookURL(notebookId: string): string {
    if (!isValidNotebookId(notebookId)) {
      throw new Error("Invalid notebook ID");
    }
    return `${this.baseURL}/notebook/${encodeURIComponent(notebookId)}`;
  }

  clearSession(): void {
    this.sessionParams = null;
  }

  setPage(page: Page): void {
    this.page = page;
    this.sessionParams = null;
  }
}
