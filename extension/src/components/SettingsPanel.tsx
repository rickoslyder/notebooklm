import React, { useState, useEffect, useRef } from 'react';
import { Settings2, Save, RefreshCw, User } from 'lucide-react';
import { Button } from './ui/Button';
import { Select } from './ui/Select';
import { Alert } from './ui/Alert';
import { storage } from '../lib/storage';
import { listGoogleAccounts, getSelectedAccount, setSelectedAccount } from '../lib/accounts';
import { notebookLMClient } from '../lib/api';
import type { UserSettings, Notebook, GoogleAccount } from '../types';

interface SettingsPanelProps {
  notebooks: Notebook[];
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({ notebooks }) => {
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [accounts, setAccounts] = useState<GoogleAccount[]>([]);
  const [selectedAccountIndex, setSelectedAccountIndex] = useState<string>('');
  const [loadingAccounts, setLoadingAccounts] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    void loadSettings();
    void loadAccounts();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadSettings = async () => {
    setLoading(true);
    try {
      const userSettings = await storage.getSettings();
      if (!mountedRef.current) return;
      setSettings(userSettings);
    } catch {
      if (!mountedRef.current) return;
      setMessage({ type: 'error', text: 'Failed to load settings' });
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  };

  const loadAccounts = async () => {
    try {
      const result = await listGoogleAccounts();
      if (!mountedRef.current) return;
      if (result.accounts.length > 0) {
        setAccounts(result.accounts);

        // Load currently selected account
        const currentAccount = await getSelectedAccount();
        if (!mountedRef.current) return;
        if (currentAccount) {
          setSelectedAccountIndex(currentAccount);
        } else if (result.accounts.length > 0) {
          // Default to first active account
          const activeAccount = result.accounts.find(a => a.isActive) || result.accounts[0];
          setSelectedAccountIndex(activeAccount.index);
        }
      }
    } catch (error) {
      console.error('[Settings] Failed to load accounts:', error);
      // Don't show error to user - account feature is optional
    }
  };

  const handleSave = async () => {
    if (!settings) return;

    setSaving(true);
    setMessage(null);

    try {
      await storage.updateSettings(settings);

      // Save account selection if changed
      if (selectedAccountIndex) {
        await setSelectedAccount(selectedAccountIndex);
        notebookLMClient.setAccount(selectedAccountIndex);
      }

      if (!mountedRef.current) return;
      setMessage({ type: 'success', text: 'Settings saved successfully!' });
    } catch {
      if (!mountedRef.current) return;
      setMessage({ type: 'error', text: 'Failed to save settings' });
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const handleReset = async () => {
    if (!confirm('Reset all settings to default values?')) return;

    const defaultSettings: UserSettings = {
      autoOpenNotebook: true,
      showConfirmation: false,
      accountIndex: 0,
    };

    setSettings(defaultSettings);
    setSaving(true);

    try {
      await storage.updateSettings(defaultSettings);
      if (!mountedRef.current) return;
      setMessage({ type: 'success', text: 'Settings reset to defaults' });
    } catch {
      if (!mountedRef.current) return;
      setMessage({ type: 'error', text: 'Failed to reset settings' });
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const updateSetting = <K extends keyof UserSettings>(
    key: K,
    value: UserSettings[K]
  ) => {
    if (!settings) return;
    setSettings({ ...settings, [key]: value });
  };

  const handleRefreshAccounts = async () => {
    setLoadingAccounts(true);
    try {
      await loadAccounts();
      if (!mountedRef.current) return;
      setMessage({ type: 'success', text: 'Accounts refreshed successfully!' });
    } catch {
      if (!mountedRef.current) return;
      setMessage({ type: 'error', text: 'Failed to refresh accounts' });
    } finally {
      if (mountedRef.current) {
        setLoadingAccounts(false);
      }
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center p-8">
        <RefreshCw className="h-6 w-6 animate-spin text-primary-600" />
      </div>
    );
  }

  if (!settings) {
    return (
      <div className="p-4">
        <Alert type="error" message="Failed to load settings" />
      </div>
    );
  }

  const notebookOptions = [
    { value: '', label: 'None (ask each time)' },
    ...notebooks.map((nb) => ({
      value: nb.id,
      label: nb.title,
      emoji: nb.emoji,
    })),
  ];

  return (
    <div className="p-5">
      <div className="flex items-center gap-2 mb-4">
        <Settings2 className="h-5 w-5 text-primary-600" />
        <h2 className="text-lg font-semibold">Settings</h2>
      </div>

      <div className="space-y-6">
        {/* Default Notebook */}
        <div>
          <Select
            label="Default Notebook"
            options={notebookOptions}
            value={settings.defaultNotebookId || ''}
            onChange={(e) => updateSetting('defaultNotebookId', e.target.value || undefined)}
            disabled={notebooks.length === 0}
          />
          <p className="text-xs text-gray-500 mt-1">
            Automatically select this notebook when opening the popup
          </p>
        </div>

        {/* Import Behavior */}
        <div className="border-t pt-4">
          <h3 className="text-sm font-semibold mb-3">Import Behavior</h3>

          <div className="space-y-3">
            {/* Auto-open Notebook */}
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.autoOpenNotebook}
                onChange={(e) => updateSetting('autoOpenNotebook', e.target.checked)}
                className="mt-0.5 h-4 w-4 text-primary-600 rounded"
              />
              <div className="flex-1">
                <div className="text-sm font-medium">Auto-open notebook</div>
                <div className="text-xs text-gray-500">
                  Open the notebook in a new tab after successful import
                </div>
              </div>
            </label>

            {/* Show Confirmation */}
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.showConfirmation}
                onChange={(e) => updateSetting('showConfirmation', e.target.checked)}
                className="mt-0.5 h-4 w-4 text-primary-600 rounded"
              />
              <div className="flex-1">
                <div className="text-sm font-medium">Show confirmation messages</div>
                <div className="text-xs text-gray-500">
                  Display success/error messages after each operation
                </div>
              </div>
            </label>
          </div>
        </div>

        {/* Content Extraction */}
        <div className="border-t pt-4">
          <h3 className="text-sm font-semibold mb-3">Content Extraction</h3>

          <div className="space-y-3">
            {/* Extraction Mode */}
            <div>
              <label className="text-sm font-medium block mb-2">Extraction Mode</label>
              <div className="space-y-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="extractionMode"
                    value="main"
                    checked={settings.extractionMode === 'main' || !settings.extractionMode}
                    onChange={() => updateSetting('extractionMode', 'main')}
                    className="h-4 w-4 text-primary-600"
                  />
                  <div className="flex-1">
                    <div className="text-sm">Main Content (Recommended)</div>
                    <div className="text-xs text-gray-500">Extract article content only</div>
                  </div>
                </label>

                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="extractionMode"
                    value="full"
                    checked={settings.extractionMode === 'full'}
                    onChange={() => updateSetting('extractionMode', 'full')}
                    className="h-4 w-4 text-primary-600"
                  />
                  <div className="flex-1">
                    <div className="text-sm">Full Page</div>
                    <div className="text-xs text-gray-500">Extract all text from page</div>
                  </div>
                </label>

                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="extractionMode"
                    value="ask"
                    checked={settings.extractionMode === 'ask'}
                    onChange={() => updateSetting('extractionMode', 'ask')}
                    className="h-4 w-4 text-primary-600"
                  />
                  <div className="flex-1">
                    <div className="text-sm">Ask Each Time</div>
                    <div className="text-xs text-gray-500">Choose extraction mode per import</div>
                  </div>
                </label>
              </div>
            </div>

            {/* Preserve Formatting */}
            <label className="flex items-start gap-3 cursor-pointer pt-2">
              <input
                type="checkbox"
                checked={settings.preserveFormatting || false}
                onChange={(e) => updateSetting('preserveFormatting', e.target.checked)}
                className="mt-0.5 h-4 w-4 text-primary-600 rounded"
              />
              <div className="flex-1">
                <div className="text-sm font-medium">Preserve formatting</div>
                <div className="text-xs text-gray-500">
                  Keep markdown formatting in extracted text
                </div>
              </div>
            </label>
          </div>
        </div>

        {/* Google Account */}
        <div className="border-t pt-4">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold">Google Account</h3>
            <Button
              variant="ghost"
              size="sm"
              onClick={handleRefreshAccounts}
              disabled={loadingAccounts}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingAccounts ? 'animate-spin' : ''}`} />
            </Button>
          </div>

          {accounts.length === 0 ? (
            <div className="bg-gray-50 border border-gray-200 rounded-lg p-3">
              <div className="text-xs text-gray-600">
                No Google accounts detected. Please sign in to Google in this browser.
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {accounts.map((account) => (
                <label
                  key={account.id}
                  className={`flex items-center gap-3 p-3 border rounded-lg cursor-pointer transition-colors ${
                    selectedAccountIndex === account.index
                      ? 'border-primary-500 bg-primary-50'
                      : 'border-gray-200 hover:border-primary-300 bg-white'
                  }`}
                >
                  <input
                    type="radio"
                    name="account"
                    value={account.index}
                    checked={selectedAccountIndex === account.index}
                    onChange={(e) => setSelectedAccountIndex(e.target.value)}
                    className="h-4 w-4 text-primary-600"
                  />
                  {account.photoUrl ? (
                    <img
                      src={account.photoUrl}
                      alt={account.name}
                      className="h-8 w-8 rounded-full"
                    />
                  ) : (
                    <div className="h-8 w-8 rounded-full bg-primary-100 flex items-center justify-center">
                      <User className="h-4 w-4 text-primary-600" />
                    </div>
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium truncate">{account.name}</div>
                    <div className="text-xs text-gray-500 truncate">{account.email}</div>
                  </div>
                  {account.isActive && (
                    <div className="text-xs bg-green-100 text-green-700 px-2 py-0.5 rounded">
                      Active
                    </div>
                  )}
                </label>
              ))}
              <p className="text-xs text-gray-500 mt-2">
                Select the Google account to use for NotebookLM operations
              </p>
            </div>
          )}
        </div>

        {/* Message Display */}
        {message && (
          <Alert
            type={message.type}
            message={message.text}
          />
        )}

        {/* Action Buttons */}
        <div className="flex gap-2 pt-4 border-t">
          <Button onClick={handleSave} loading={saving} className="flex-1">
            <Save className="h-4 w-4 mr-2" />
            Save Settings
          </Button>
          <Button onClick={handleReset} variant="secondary" disabled={saving}>
            Reset
          </Button>
        </div>

        {/* Info Footer */}
        <div className="text-xs text-gray-500 pt-2 border-t">
          Settings are automatically synced across your Chrome devices
        </div>
      </div>
    </div>
  );
};
