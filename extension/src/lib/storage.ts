import type { UserSettings } from '../types';

const STORAGE_KEYS = {
  SETTINGS: 'user_settings',
  LAST_NOTEBOOK: 'last_notebook_id',
  RECENT_NOTEBOOKS: 'recent_notebooks',
  IMPORT_COUNT: 'import_count_today',
  LAST_RESET_DATE: 'last_reset_date',
} as const;

const DEFAULT_SETTINGS: UserSettings = {
  autoOpenNotebook: true,
  showConfirmation: false,
  accountIndex: 0,
};

function sanitizeSettings(raw: unknown): Partial<UserSettings> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<UserSettings> = {};
  if (typeof obj.defaultNotebookId === 'string') {
    out.defaultNotebookId = obj.defaultNotebookId;
  }
  if (typeof obj.autoOpenNotebook === 'boolean') {
    out.autoOpenNotebook = obj.autoOpenNotebook;
  }
  if (typeof obj.showConfirmation === 'boolean') {
    out.showConfirmation = obj.showConfirmation;
  }
  if (typeof obj.accountIndex === 'number' && Number.isInteger(obj.accountIndex) && obj.accountIndex >= 0) {
    out.accountIndex = obj.accountIndex;
  }
  if (obj.extractionMode === 'full' || obj.extractionMode === 'main' || obj.extractionMode === 'ask') {
    out.extractionMode = obj.extractionMode;
  }
  if (typeof obj.preserveFormatting === 'boolean') {
    out.preserveFormatting = obj.preserveFormatting;
  }
  return out;
}

export class StorageService {
  async getSettings(): Promise<UserSettings> {
    const result = await chrome.storage.sync.get(STORAGE_KEYS.SETTINGS);
    return {
      ...DEFAULT_SETTINGS,
      ...sanitizeSettings(result[STORAGE_KEYS.SETTINGS]),
    };
  }

  async updateSettings(settings: Partial<UserSettings>): Promise<void> {
    const current = await this.getSettings();
    const cleaned = sanitizeSettings(settings);
    await chrome.storage.sync.set({
      [STORAGE_KEYS.SETTINGS]: { ...current, ...cleaned },
    });
  }

  async getLastNotebook(): Promise<string | null> {
    const result = await chrome.storage.local.get(STORAGE_KEYS.LAST_NOTEBOOK);
    const val = result[STORAGE_KEYS.LAST_NOTEBOOK];
    return typeof val === 'string' && val.length > 0 ? val : null;
  }

  async setLastNotebook(notebookId: string): Promise<void> {
    await chrome.storage.local.set({
      [STORAGE_KEYS.LAST_NOTEBOOK]: notebookId,
    });
    await this.addRecentNotebook(notebookId);
  }

  async getRecentNotebooks(): Promise<string[]> {
    const result = await chrome.storage.local.get(STORAGE_KEYS.RECENT_NOTEBOOKS);
    const raw = result[STORAGE_KEYS.RECENT_NOTEBOOKS];
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
  }

  async addRecentNotebook(notebookId: string): Promise<void> {
    const recent = await this.getRecentNotebooks();
    const updated = [notebookId, ...recent.filter((id) => id !== notebookId)].slice(0, 5);
    await chrome.storage.local.set({
      [STORAGE_KEYS.RECENT_NOTEBOOKS]: updated,
    });
  }

  async getImportCount(): Promise<number> {
    await this.checkAndResetDailyCount();
    const result = await chrome.storage.local.get(STORAGE_KEYS.IMPORT_COUNT);
    const raw = result[STORAGE_KEYS.IMPORT_COUNT];
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 0;
  }

  async incrementImportCount(): Promise<number> {
    const count = await this.getImportCount();
    const newCount = count + 1;
    await chrome.storage.local.set({
      [STORAGE_KEYS.IMPORT_COUNT]: newCount,
    });
    return newCount;
  }

  private async checkAndResetDailyCount(): Promise<void> {
    const result = await chrome.storage.local.get(STORAGE_KEYS.LAST_RESET_DATE);
    const lastReset = result[STORAGE_KEYS.LAST_RESET_DATE];
    const today = new Date().toDateString();

    if (lastReset !== today) {
      await chrome.storage.local.set({
        [STORAGE_KEYS.IMPORT_COUNT]: 0,
        [STORAGE_KEYS.LAST_RESET_DATE]: today,
      });
    }
  }
}

export const storage = new StorageService();
