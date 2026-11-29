import type {
  Notebook,
  Source,
  AddSourceResult,
  SessionParams,
  SourceDetails,
} from '../types';
import {
  isAllowedYouTubeHost,
  isSafeHttpUrl,
  isValidNotebookId,
} from './security';

interface WizWindow {
  WIZ_global_data?: {
    SNlM0e?: string;
    FdrFJe?: string;
    cfb2h?: string;
  };
}

export function parseBatchResponse(text: string): unknown {
  const cleaned = text.replace(/^\)\]\}'\s*\n/, '');
  const lines = cleaned.split('\n').filter((line) => line.trim().length > 0);
  const jsonChunks: unknown[] = [];

  for (const line of lines) {
    if (/^\d+$/.test(line.trim())) {
      continue;
    }
    try {
      jsonChunks.push(JSON.parse(line));
    } catch {
      // Not JSON, skip
    }
  }

  for (const chunk of jsonChunks) {
    if (Array.isArray(chunk)) {
      for (const item of chunk) {
        if (Array.isArray(item) && item[0] === 'wrb.fr' && typeof item[2] === 'string') {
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

export class NotebookLMClient {
  private baseURL = 'https://notebooklm.google.com';
  private batchExecuteURL = '/_/LabsTailwindUi/data/batchexecute';
  private sessionParams: SessionParams | null = null;
  private selectedAccount: string = '';

  async extractSessionParams(): Promise<SessionParams> {
    if (this.sessionParams) {
      return this.sessionParams;
    }

    const tabs = await chrome.tabs.query({
      url: 'https://notebooklm.google.com/*',
    });

    if (tabs.length === 0 || tabs[0].id === undefined) {
      throw new Error(
        'NotebookLM tab not found. Please open notebooklm.google.com in a tab first.'
      );
    }

    const tabId = tabs[0].id;
    let attempts = 0;
    let params: SessionParams | null = null;

    while (attempts < 3) {
      attempts++;

      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: () => {
          const win = window as unknown as WizWindow;
          const wizData = win.WIZ_global_data || {};
          return {
            at: typeof wizData.SNlM0e === 'string' ? wizData.SNlM0e : '',
            sid: typeof wizData.FdrFJe === 'string' ? wizData.FdrFJe : '',
            bl:
              typeof wizData.cfb2h === 'string' && wizData.cfb2h.length > 0
                ? wizData.cfb2h
                : 'boq_labs-tailwind-frontend_20241030.03_p0',
            hasWizData: Boolean(win.WIZ_global_data),
            url: window.location.href,
          };
        },
      });

      params = (results[0]?.result as SessionParams | undefined) ?? null;
      if (params?.at && params?.sid) {
        break;
      }

      if (attempts < 3) {
        await new Promise((resolve) => setTimeout(resolve, attempts * 500));
      }
    }

    if (!params || !params.at || !params.sid) {
      throw new Error(
        'Session data not loaded yet. Please:\n' +
          '1. Open a notebook (not just the home page)\n' +
          '2. Wait for it to fully load\n' +
          '3. Try the extension again'
      );
    }

    this.sessionParams = params;
    return this.sessionParams;
  }

  private buildBatchURL(rpcId: string, sourcePath: string, reqId = 1): string {
    if (!this.sessionParams) {
      throw new Error('Session params not initialized');
    }

    const { sid, bl } = this.sessionParams;
    const params = new URLSearchParams({
      rpcids: rpcId,
      'source-path': sourcePath,
      bl,
      'f.sid': sid,
      hl: 'en',
      _reqid: String(reqId),
      rt: 'c',
    });

    if (this.selectedAccount && /^\d{1,3}$/.test(this.selectedAccount)) {
      params.append('authuser', this.selectedAccount);
    }

    return `${this.batchExecuteURL}?${params}`;
  }

  private validateSource(source: Source): void {
    if (source.type === 'URL') {
      if (!source.url || !isSafeHttpUrl(source.url)) {
        throw new Error('Invalid HTTP/HTTPS source URL');
      }
    } else if (source.type === 'YOUTUBE') {
      if (!source.url || !isSafeHttpUrl(source.url)) {
        throw new Error('Invalid YouTube URL');
      }
      const parsed = new URL(source.url);
      if (!isAllowedYouTubeHost(parsed.hostname)) {
        throw new Error('URL is not an allowlisted YouTube host');
      }
    } else if (source.type === 'TEXT') {
      if (!source.content || source.content.length === 0) {
        throw new Error('Text source content is required');
      }
    } else {
      throw new Error('Unknown source type');
    }
  }

  private async request(
    rpcId: string,
    data: unknown,
    sourcePath = '/',
    reqId = Math.floor(Math.random() * 1_000_000)
  ): Promise<unknown> {
    await this.extractSessionParams();

    if (!this.sessionParams) {
      throw new Error('Session params not initialized');
    }

    const { at } = this.sessionParams;
    const jsonData = JSON.stringify(data);
    const requestData = [[[rpcId, jsonData, null, 'generic']]];

    const body = new URLSearchParams({
      'f.req': JSON.stringify(requestData),
      at,
    });

    const url = this.buildBatchURL(rpcId, sourcePath, reqId);

    const tabs = await chrome.tabs.query({
      url: 'https://notebooklm.google.com/*',
    });

    if (tabs.length === 0 || tabs[0].id === undefined) {
      throw new Error('NotebookLM tab not found');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tabs[0].id },
      world: 'MAIN',
      func: async (reqUrl: string, bodyString: string) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30_000);
        try {
          const response = await fetch(reqUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            },
            body: bodyString,
            credentials: 'include',
            redirect: 'manual',
            signal: controller.signal,
          });

          if (!response.ok) {
            return {
              success: false,
              status: response.status,
              error: `Request failed: ${response.status}`,
            };
          }

          const text = await response.text();
          return {
            success: true,
            status: response.status,
            text,
          };
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : String(error),
          };
        } finally {
          clearTimeout(timer);
        }
      },
      args: [url, body.toString()],
    });

    const result = results[0]?.result as
      | { success: boolean; status?: number; text?: string; error?: string }
      | undefined;

    if (!result?.success) {
      if (result?.status === 401 || result?.status === 403) {
        this.clearSession();
      }
      throw new Error(result?.error || 'NotebookLM request failed');
    }

    return parseBatchResponse(result.text ?? '');
  }

  async listNotebooks(): Promise<Notebook[]> {
    const data = [null, 1, null, [2]];
    const result = await this.request('wXbhsf', data, '/');

    if (Array.isArray(result) && Array.isArray(result[0])) {
      const notebooks = result[0] as unknown[];
      return notebooks
        .filter((nb): nb is unknown[] => Array.isArray(nb) && typeof nb[2] === 'string')
        .map((nb) => ({
          id: String(nb[2]),
          title: typeof nb[0] === 'string' && nb[0].length > 0 ? nb[0] : 'Untitled Notebook',
          emoji: typeof nb[3] === 'string' ? nb[3] : '',
          raw: nb,
        }));
    }

    return [];
  }

  async createNotebook(title = ''): Promise<Notebook> {
    const data = [
      title,
      null,
      null,
      [2],
      [1, null, null, null, null, null, null, null, null, null, [1]],
    ];
    const result = await this.request('CCqFvf', data, '/');

    if (Array.isArray(result) && result.length > 2 && typeof result[2] === 'string') {
      return {
        id: result[2],
        title: title || 'Untitled Notebook',
        emoji: '',
      };
    }

    throw new Error('Failed to create notebook');
  }

  async addSource(notebookId: string, source: Source): Promise<AddSourceResult> {
    if (!isValidNotebookId(notebookId)) {
      throw new Error('Invalid notebook ID');
    }
    this.validateSource(source);

    let sourceData: unknown;
    const sourcePath = `/notebook/${encodeURIComponent(notebookId)}`;

    if (source.type === 'URL') {
      sourceData = [
        [[null, null, [source.url]]],
        notebookId,
        [2],
        [1, null, null, null, null, null, null, null, null, null, [1]],
      ];
    } else if (source.type === 'TEXT') {
      sourceData = [
        [[null, [source.title || 'Pasted Text', source.content], null, 2]],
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

    const result = await this.request('izAoDd', sourceData, sourcePath);

    if (
      Array.isArray(result) &&
      Array.isArray(result[0]) &&
      Array.isArray(result[0][0]) &&
      typeof result[0][0][0] === 'string'
    ) {
      return {
        id: result[0][0][0],
        title: typeof result[0][1] === 'string' ? result[0][1] : source.title || source.url || 'Source',
        status: 'added',
      };
    }

    throw new Error('Failed to add source');
  }

  async addSourcesBulk(
    notebookId: string,
    sources: Source[]
  ): Promise<{ success: boolean; total: number; errors?: string[] }> {
    if (!isValidNotebookId(notebookId)) {
      return { success: false, total: sources.length, errors: ['Invalid notebook ID'] };
    }
    if (sources.length === 0 || sources.length > 50) {
      return {
        success: false,
        total: sources.length,
        errors: ['Bulk source count must be between 1 and 50'],
      };
    }

    for (const source of sources) {
      this.validateSource(source);
    }

    const sourcePath = `/notebook/${encodeURIComponent(notebookId)}`;
    const sourcesArray = sources.map((source) => {
      if (source.type === 'URL') {
        return [null, null, [source.url]];
      }
      if (source.type === 'TEXT') {
        return [null, [source.title || 'Pasted Text', source.content], null, 2];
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
      const result = await this.request('izAoDd', sourceData, sourcePath);
      if (Array.isArray(result) && result[0]) {
        return { success: true, total: sources.length };
      }
      throw new Error('Failed to add sources');
    } catch (error) {
      return {
        success: false,
        total: sources.length,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }
  }

  getNotebookURL(notebookId: string): string {
    if (!isValidNotebookId(notebookId)) {
      throw new Error('Invalid notebook ID');
    }
    return `${this.baseURL}/notebook/${encodeURIComponent(notebookId)}`;
  }

  async deleteNotebook(notebookId: string): Promise<boolean> {
    if (!isValidNotebookId(notebookId)) {
      throw new Error('Invalid notebook ID');
    }
    const data = [[notebookId], [2]];
    const result = await this.request('WWINqb', data, '/');
    return result !== null && result !== undefined;
  }

  async getNotebookSources(notebookId: string): Promise<SourceDetails[]> {
    if (!isValidNotebookId(notebookId)) {
      throw new Error('Invalid notebook ID');
    }
    const data = [notebookId, null, [2]];
    const sourcePath = `/notebook/${encodeURIComponent(notebookId)}`;
    const result = await this.request('rLM1Ne', data, sourcePath);

    if (Array.isArray(result) && Array.isArray(result[0]) && Array.isArray(result[0][1])) {
      const sources = result[0][1] as unknown[];
      return sources
        .filter((source): source is unknown[] => Array.isArray(source))
        .map((source) => {
          const idArr = Array.isArray(source[0]) ? source[0] : [];
          return {
            id: typeof idArr[0] === 'string' ? idArr[0] : '',
            name:
              typeof source[1] === 'string' && source[1].length > 0
                ? source[1]
                : 'Untitled Source',
            type: this.determineSourceType(source),
            raw: source,
          };
        });
    }

    return [];
  }

  private determineSourceType(source: unknown[]): 'URL' | 'TEXT' | 'YOUTUBE' {
    if (source[7]) return 'YOUTUBE';
    if (Array.isArray(source[0]) && source[0][2]) return 'URL';
    if (typeof source[1] === 'string' && source[1].length > 0) return 'TEXT';
    return 'URL';
  }

  async pollNotebookStatus(notebookId: string): Promise<boolean> {
    if (!isValidNotebookId(notebookId)) return false;
    try {
      const data = [notebookId, null, [2]];
      const sourcePath = `/notebook/${encodeURIComponent(notebookId)}`;
      const result = await this.request('rLM1Ne', data, sourcePath);
      return Boolean(Array.isArray(result) && result[0]);
    } catch {
      return false;
    }
  }

  async getSourceLimit(): Promise<number> {
    try {
      const data = [[[[null, '1', 627], null, 1]]];
      const result = await this.request('ozz5Z', data, '/');
      const responseStr = JSON.stringify(result);
      const hasPlus = responseStr.includes('notebooklm_plus_icon');
      return hasPlus ? -1 : 300;
    } catch {
      return 300;
    }
  }

  setAccount(accountIndex: string): void {
    if (accountIndex === '' || /^\d{1,3}$/.test(accountIndex)) {
      this.selectedAccount = accountIndex;
    }
  }

  getAccount(): string {
    return this.selectedAccount;
  }

  async isLoggedIn(): Promise<boolean> {
    try {
      await this.extractSessionParams();
      return Boolean(this.sessionParams?.at && this.sessionParams?.sid);
    } catch {
      return false;
    }
  }

  clearSession(): void {
    this.sessionParams = null;
  }
}

export const notebookLMClient = new NotebookLMClient();
