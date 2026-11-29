// Google Multi-Account Management

import { isSafeHttpsUrl, readResponseTextWithCap } from './security';

const MAX_ACCOUNTS_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB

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

export interface AccountAwareClient {
  setAccount: (accountIndex: string) => void;
}

const NOTEBOOKLM_ORIGIN = 'https://notebooklm.google.com';

export async function listGoogleAccounts(): Promise<AccountListResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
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
        redirect: 'manual',
        signal: controller.signal,
      }
    );

    if (
      response.type === 'opaqueredirect' ||
      (response.status >= 300 && response.status < 400)
    ) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel error
      }
      return { accounts: [], error: 'Unexpected redirect while fetching accounts' };
    }

    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel error
      }
      return { accounts: [], error: 'Failed to fetch accounts' };
    }

    const text = await readResponseTextWithCap(response, MAX_ACCOUNTS_RESPONSE_BYTES);
    const postMessageMatch = /postMessage\('(.+)',\s*'https:/gm.exec(text);

    if (!postMessageMatch || !postMessageMatch[1]) {
      return { accounts: [], error: 'No accounts found in response' };
    }

    const jsonStr = postMessageMatch[1]
      .replace(/\\x5b/g, '[')
      .replace(/\\x5d/g, ']')
      .replace(/\\x22/g, '"')
      .replace(/\\x27/g, "'")
      .replace(/\\x3a/g, ':')
      .replace(/\\x2c/g, ',')
      .replace(/\\x7b/g, '{')
      .replace(/\\x7d/g, '}');

    try {
      const data = JSON.parse(jsonStr) as unknown;
      const accountsArray =
        Array.isArray(data) && Array.isArray(data[1]) ? (data[1] as unknown[]) : [];

      const accounts: GoogleAccount[] = accountsArray
        .filter((account): account is unknown[] => Array.isArray(account))
        .map((account) => {
          const rawPhoto = typeof account[4] === 'string' ? account[4] : undefined;
          return {
            name: typeof account[2] === 'string' ? account[2] : '',
            email: typeof account[3] === 'string' ? account[3] : '',
            photoUrl: rawPhoto && isSafeHttpsUrl(rawPhoto) ? rawPhoto : undefined,
            isActive: account[5] === 1,
            isDefault: account[6] === 1,
            index: String(account[7] ?? '0'),
            id: typeof account[10] === 'string' ? account[10] : '',
          };
        });

      return { accounts };
    } catch (parseError) {
      console.error('[Accounts] Failed to parse account data:', parseError);
      return { accounts: [], error: 'Failed to parse account data' };
    }
  } catch (error) {
    console.error('[Accounts] Failed to list accounts:', error);
    return {
      accounts: [],
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function getSelectedAccount(): Promise<string | null> {
  try {
    const result = await chrome.storage.sync.get(['selected_account']);
    return typeof result.selected_account === 'string' && result.selected_account.length > 0
      ? result.selected_account
      : null;
  } catch {
    return null;
  }
}

export async function setSelectedAccount(accountIndex: string): Promise<void> {
  if (!/^\d{1,3}$/.test(accountIndex)) {
    throw new Error('Invalid account index');
  }
  await chrome.storage.sync.set({ selected_account: accountIndex });
}

export async function clearSelectedAccount(): Promise<void> {
  await chrome.storage.sync.remove(['selected_account']);
}

/**
 * Get NotebookLM URL with account parameter, strictly pinned to https://notebooklm.google.com.
 */
export function getNotebookLMURLWithAccount(
  path: string = '',
  accountIndex?: string
): string {
  const trimmed = path.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//')) {
    throw new Error('Path cannot redirect outside notebooklm.google.com');
  }
  const safePath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const url = new URL(safePath, NOTEBOOKLM_ORIGIN);
  if (url.origin !== NOTEBOOKLM_ORIGIN) {
    throw new Error('Path cannot redirect outside notebooklm.google.com');
  }

  if (accountIndex && /^\d{1,3}$/.test(accountIndex)) {
    url.searchParams.set('authuser', accountIndex);
    url.searchParams.set('pageId', 'none');
  }

  return url.toString();
}

export async function initializeAccount(apiClient: AccountAwareClient): Promise<void> {
  const selectedAccount = await getSelectedAccount();
  if (selectedAccount) {
    apiClient.setAccount(selectedAccount);
  }
}
