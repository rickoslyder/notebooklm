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

export class StorageService {
  async getSettings(): Promise<UserSettings> {
    const result = await chrome.storage.sync.get(STORAGE_KEYS.SETTINGS);
    return { ...DEFAULT_SETTINGS, ...(result[STORAGE_KEYS.SETTINGS] || {}) };
  }

  async updateSettings(settings: Partial<UserSettings>): Promise<void> {
    const current = await this.getSettings();
    await chrome.storage.sync.set({
      [STORAGE_KEYS.SETTINGS]: { ...current, ...settings },
    });
  }

  async getLastNotebook(): Promise<string | null> {
    const result = await chrome.storage.local.get(STORAGE_KEYS.LAST_NOTEBOOK);
    return result[STORAGE_KEYS.LAST_NOTEBOOK] || null;
  }

  async setLastNotebook(notebookId: string): Promise<void> {
    await chrome.storage.local.set({
      [STORAGE_KEYS.LAST_NOTEBOOK]: notebookId,
    });
    await this.addRecentNotebook(notebookId);
  }

  async getRecentNotebooks(): Promise<string[]> {
    const result = await chrome.storage.local.get(STORAGE_KEYS.RECENT_NOTEBOOKS);
    return result[STORAGE_KEYS.RECENT_NOTEBOOKS] || [];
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
    return result[STORAGE_KEYS.IMPORT_COUNT] || 0;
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
