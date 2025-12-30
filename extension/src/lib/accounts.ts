// Google Multi-Account Management
// Based on YouTube-to-NotebookLM extension implementation

export interface GoogleAccount {
  name: string;
  email: string;
  photoUrl?: string;
  index: string;
  id: string;
  isActive: boolean;
  isDefault: boolean;
}

export interface AccountListResponse {
  accounts: GoogleAccount[];
  error?: string;
}

/**
 * List all Google accounts available in the browser
 * Uses Google's ListAccounts endpoint to fetch account information
 */
export async function listGoogleAccounts(): Promise<AccountListResponse> {
  try {
    const response = await fetch(
      'https://accounts.google.com/ListAccounts?' +
      new URLSearchParams({
        json: 'standard',
        source: 'ogb',
        md: '1',
        cc: '1',
        mn: '1',
        mo: '1',
        gpsia: '1',
        fwput: '860',
        listPages: '1',
        origin: 'https://www.google.com',
      }),
      {
        method: 'GET',
        credentials: 'include',
      }
    );

    if (!response.ok) {
      return {
        accounts: [],
        error: 'Failed to fetch accounts',
      };
    }

    const text = await response.text();

    // Extract account data from postMessage format
    // Format: postMessage('DATA','https://...')
    const postMessageMatch = /postMessage\('(.+)',\s*'https:/gm.exec(text);

    if (!postMessageMatch || !postMessageMatch[1]) {
      return {
        accounts: [],
        error: 'No accounts found in response',
      };
    }

    // Unescape the JSON data
    let jsonStr = postMessageMatch[1]
      .replace(/\\x5b/g, '[')
      .replace(/\\x5d/g, ']')
      .replace(/\\x22/g, '"')
      .replace(/\\x27/g, "'")
      .replace(/\\x3a/g, ':')
      .replace(/\\x2c/g, ',')
      .replace(/\\x7b/g, '{')
      .replace(/\\x7d/g, '}');

    try {
      const data = JSON.parse(jsonStr);

      // Account list is in data[1]
      const accountsArray = data[1] || [];

      const accounts: GoogleAccount[] = accountsArray.map((account: any[]) => ({
        name: account[2] || '',
        email: account[3] || '',
        photoUrl: account[4] || undefined,
        isActive: account[5] === 1,
        isDefault: account[6] === 1,
        index: String(account[7] || '0'),
        id: account[10] || '',
      }));

      return {
        accounts,
      };
    } catch (parseError) {
      console.error('[Accounts] Failed to parse account data:', parseError);
      return {
        accounts: [],
        error: 'Failed to parse account data',
      };
    }
  } catch (error) {
    console.error('[Accounts] Failed to list accounts:', error);
    return {
      accounts: [],
      error: (error as Error).message,
    };
  }
}

/**
 * Get the currently selected account from storage
 */
export async function getSelectedAccount(): Promise<string | null> {
  try {
    const result = await chrome.storage.sync.get(['selected_account']);
    return result.selected_account || null;
  } catch {
    return null;
  }
}

/**
 * Set the selected account in storage
 */
export async function setSelectedAccount(accountIndex: string): Promise<void> {
  await chrome.storage.sync.set({ selected_account: accountIndex });
}

/**
 * Clear the selected account from storage
 */
export async function clearSelectedAccount(): Promise<void> {
  await chrome.storage.sync.remove(['selected_account']);
}

/**
 * Get NotebookLM URL with account parameter
 */
export function getNotebookLMURLWithAccount(
  path: string = '',
  accountIndex?: string
): string {
  const baseURL = 'https://notebooklm.google.com';
  const url = new URL(path, baseURL);

  if (accountIndex) {
    url.searchParams.set('authuser', accountIndex);
    url.searchParams.set('pageId', 'none');
  }

  return url.toString();
}

/**
 * Initialize account on extension startup
 * Loads the previously selected account and applies it to the API client
 */
export async function initializeAccount(apiClient: any): Promise<void> {
  const selectedAccount = await getSelectedAccount();

  if (selectedAccount) {
    apiClient.setAccount(selectedAccount);
    console.log('[Accounts] Initialized with account index:', selectedAccount);
  } else {
    console.log('[Accounts] No account selected, using default');
  }
}
