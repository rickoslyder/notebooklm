import type { Notebook, Source, AddSourceResult, SessionParams } from '../types';

export class NotebookLMClient {
  private baseURL = 'https://notebooklm.google.com';
  private batchExecuteURL = '/_/LabsTailwindUi/data/batchexecute';
  private sessionParams: SessionParams | null = null;
  private selectedAccount: string = ''; // For multi-account support

  async extractSessionParams(): Promise<SessionParams> {
    if (this.sessionParams) {
      return this.sessionParams;
    }

    try {
      const tabs = await chrome.tabs.query({
        url: 'https://notebooklm.google.com/*',
      });

      if (tabs.length === 0) {
        throw new Error('NotebookLM tab not found. Please open notebooklm.google.com in a tab first.');
      }

      const tab = tabs[0];
      let attempts = 0;
      let params: SessionParams | null = null;

      while (attempts < 3) {
        attempts++;

        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id! },
          world: 'MAIN',
          func: () => {
            const wizData = (window as any).WIZ_global_data || {};
            return {
              at: wizData.SNlM0e || '',
              sid: wizData.FdrFJe || '',
              bl: wizData.cfb2h || 'boq_labs-tailwind-frontend_20241030.03_p0',
              hasWizData: !!(window as any).WIZ_global_data,
              url: window.location.href,
            };
          },
        });

        params = results[0].result as SessionParams;

        if (params.at && params.sid) {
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
    } catch (error) {
      console.error('[API] Session extraction failed:', error);
      throw error;
    }
  }

  private buildBatchURL(rpcId: string, sourcePath: string, reqId = 1): string {
    if (!this.sessionParams) {
      throw new Error('Session params not initialized');
    }

    const { sid, bl } = this.sessionParams;
    const params = new URLSearchParams({
      rpcids: rpcId,
      'source-path': sourcePath,
      bl: bl,
      'f.sid': sid,
      hl: 'en',
      _reqid: String(reqId),
      rt: 'c',
    });

    // Add authuser if multi-account is configured
    if (this.selectedAccount) {
      params.append('authuser', this.selectedAccount);
    }

    return `${this.batchExecuteURL}?${params}`;
  }

  private parseResponse(text: string): any {
    let cleaned = text.replace(/^\)\]\}'\s*\n/, '');
    const lines = cleaned.split('\n').filter((line) => line.trim());
    const jsonChunks: any[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\d+$/.test(line)) {
        continue;
      }

      try {
        const parsed = JSON.parse(line);
        jsonChunks.push(parsed);
      } catch (e) {
        // Not JSON, skip
      }
    }

    for (const chunk of jsonChunks) {
      if (Array.isArray(chunk)) {
        for (const item of chunk) {
          if (Array.isArray(item) && item[0] === 'wrb.fr' && item[2]) {
            return JSON.parse(item[2]);
          }
        }
      }
    }

    return jsonChunks[0] || null;
  }

  private async request(
    rpcId: string,
    data: any,
    sourcePath = '/',
    reqId = Math.floor(Math.random() * 1000000)
  ): Promise<any> {
    await this.extractSessionParams();

    if (!this.sessionParams) {
      throw new Error('Session params not initialized');
    }

    const { at } = this.sessionParams;
    const jsonData = JSON.stringify(data);
    const requestData = [[[rpcId, jsonData, null, 'generic']]];

    const body = new URLSearchParams({
      'f.req': JSON.stringify(requestData),
      at: at,
    });

    const url = this.buildBatchURL(rpcId, sourcePath, reqId);

    const tabs = await chrome.tabs.query({
      url: 'https://notebooklm.google.com/*',
    });

    if (tabs.length === 0) {
      throw new Error('NotebookLM tab not found');
    }

    const tab = tabs[0];

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id! },
      world: 'MAIN',
      func: async (url: string, bodyString: string) => {
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            },
            body: bodyString,
            credentials: 'include',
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
      args: [url, body.toString()],
    });

    const result = results[0].result as { success: boolean; text?: string; error?: string };

    if (!result.success) {
      throw new Error(result.error);
    }

    return this.parseResponse(result.text!);
  }

  async listNotebooks(): Promise<Notebook[]> {
    const data = [null, 1, null, [2]];
    const result = await this.request('wXbhsf', data, '/');

    if (result && result[0] && Array.isArray(result[0])) {
      const notebooks = result[0];
      return notebooks.map((nb: any) => ({
        id: nb[2],
        title: nb[0] || 'Untitled Notebook',
        emoji: nb[3] || '',
        raw: nb,
      }));
    }

    return [];
  }

  async createNotebook(title = ''): Promise<Notebook> {
    const data = [title, null, null, [2], [1, null, null, null, null, null, null, null, null, null, [1]]];
    const result = await this.request('CCqFvf', data, '/');

    if (result && result.length > 2) {
      return {
        id: result[2],
        title: title || 'Untitled Notebook',
        emoji: '',
      };
    }

    throw new Error('Failed to create notebook');
  }

  async addSource(notebookId: string, source: Source): Promise<AddSourceResult> {
    let sourceData: any;
    const sourcePath = `/notebook/${notebookId}`;

    // Use proven formats from YouTube-to-NotebookLM extension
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
    } else if (source.type === 'YOUTUBE') {
      // YouTube uses special format with 8 elements
      sourceData = [
        [[null, null, null, null, null, null, null, [source.url]]],
        notebookId,
        [2],
        [1, null, null, null, null, null, null, null, null, null, [1]],
      ];
    } else {
      throw new Error('Unknown source type');
    }

    const result = await this.request('izAoDd', sourceData, sourcePath);

    if (result && result[0] && result[0][0]) {
      return {
        id: result[0][0][0],
        title: result[0][1],
        status: 'added',
      };
    }

    throw new Error('Failed to add source');
  }

  /**
   * Add multiple sources in a single batch request (much faster for bulk imports)
   * This is how YouTube-to-NotebookLM does it - all sources in one API call
   */
  async addSourcesBulk(notebookId: string, sources: Source[]): Promise<{ success: boolean; total: number; errors?: string[] }> {
    const sourcePath = `/notebook/${notebookId}`;

    // Build sources array
    const sourcesArray = sources.map(source => {
      if (source.type === 'URL') {
        return [null, null, [source.url]];
      } else if (source.type === 'TEXT') {
        return [null, [source.title || 'Pasted Text', source.content], null, 2];
      } else if (source.type === 'YOUTUBE') {
        // YouTube uses special format with 8 elements
        return [null, null, null, null, null, null, null, [source.url]];
      } else {
        throw new Error('Unknown source type');
      }
    });

    const sourceData = [
      sourcesArray,
      notebookId,
      [2],
      [1, null, null, null, null, null, null, null, null, null, [1]],
    ];

    try {
      const result = await this.request('izAoDd', sourceData, sourcePath);

      // Check if request succeeded
      if (result && result[0]) {
        return {
          success: true,
          total: sources.length
        };
      }

      throw new Error('Failed to add sources');
    } catch (error) {
      return {
        success: false,
        total: sources.length,
        errors: [(error as Error).message]
      };
    }
  }

  getNotebookURL(notebookId: string): string {
    return `${this.baseURL}/notebook/${notebookId}`;
  }

  async deleteNotebook(notebookId: string): Promise<boolean> {
    try {
      const data = [[notebookId], [2]];
      const result = await this.request('WWINqb', data, '/');

      console.log('[API] Delete notebook result:', result);

      // Check for success indicators in the response
      // Result structure may vary, but typically returns success data
      return result !== null && result !== undefined;
    } catch (error) {
      console.error('[API] Failed to delete notebook:', error);
      throw error;
    }
  }

  async getNotebookSources(notebookId: string): Promise<any[]> {
    const data = [notebookId, null, [2]];
    const sourcePath = `/notebook/${notebookId}`;
    const result = await this.request('rLM1Ne', data, sourcePath);

    if (result && result[0] && Array.isArray(result[0][1])) {
      const sources = result[0][1];
      return sources.map((source: any) => ({
        id: source[0]?.[0],
        name: source[1] || 'Untitled Source',
        type: this.determineSourceType(source),
        raw: source,
      }));
    }

    return [];
  }

  private determineSourceType(source: any): 'URL' | 'TEXT' | 'YOUTUBE' {
    // This is a best-effort attempt to determine type from the source data
    // May need adjustment based on actual API responses
    if (source[7]) return 'YOUTUBE';
    if (source[0]?.[2]) return 'URL';
    if (source[1]) return 'TEXT';
    return 'URL';
  }

  /**
   * Poll notebook status to check if sources are done processing
   * Returns true if ready, false if still processing
   */
  async pollNotebookStatus(notebookId: string): Promise<boolean> {
    try {
      const data = [notebookId, null, [2]];
      const sourcePath = `/notebook/${notebookId}`;
      const result = await this.request('rLM1Ne', data, sourcePath);

      // If we get a valid response with sources, notebook is ready
      return !!(result && result[0]);
    } catch {
      return false;
    }
  }

  /**
   * Get source limit for current account
   * Returns -1 for Plus tier, 300 for Free tier
   */
  async getSourceLimit(): Promise<number> {
    try {
      const data = [[[[null, '1', 627], null, 1]]];
      const result = await this.request('ozz5Z', data, '/');

      // Check response for Plus icon indicator
      const responseStr = JSON.stringify(result);
      const hasPlus = responseStr.includes('notebooklm_plus_icon');

      return hasPlus ? -1 : 300; // -1 means unlimited (Plus), 300 is free tier limit
    } catch {
      return 300; // Default to free tier limit on error
    }
  }

  /**
   * Set the account index for multi-account support
   */
  setAccount(accountIndex: string): void {
    this.selectedAccount = accountIndex;
  }

  /**
   * Get current selected account index
   */
  getAccount(): string {
    return this.selectedAccount;
  }

  async isLoggedIn(): Promise<boolean> {
    try {
      await this.extractSessionParams();
      return !!(this.sessionParams?.at && this.sessionParams?.sid);
    } catch {
      return false;
    }
  }

  clearSession(): void {
    this.sessionParams = null;
  }
}

export const notebookLMClient = new NotebookLMClient();
