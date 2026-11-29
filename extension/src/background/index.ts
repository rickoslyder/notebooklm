import { notebookLMClient } from '../lib/api';
import { storage } from '../lib/storage';
import { initializeAccount } from '../lib/accounts';
import {
  initializeAnalytics,
  trackImport,
  trackExport,
  trackNotebookCreated,
} from '../lib/analytics';
import {
  isActionAllowedForSender,
  isAuthorizedRuntimeSender,
  isSafeHttpUrl,
  isValidNotebookId,
} from '../lib/security';
import type { ExtractionResult, Source, UserSettings } from '../types';

interface BulkItemResult {
  source: Source;
  result?: unknown;
  error?: string;
  success: boolean;
}

function isValidSourcePayload(raw: unknown): raw is Source {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (obj.type === 'URL' || obj.type === 'YOUTUBE') {
    return typeof obj.url === 'string' && isSafeHttpUrl(obj.url);
  }
  if (obj.type === 'TEXT') {
    return (
      typeof obj.content === 'string' &&
      obj.content.length > 0 &&
      obj.content.length <= 500_000 &&
      (obj.title === undefined || typeof obj.title === 'string')
    );
  }
  return false;
}

// Context menu setup
chrome.runtime.onInstalled.addListener(async () => {
  chrome.contextMenus.create({
    id: 'add-to-notebooklm',
    title: 'Add to NotebookLM',
    contexts: ['page', 'selection', 'link'],
  });

  await initializeAccount(notebookLMClient);
  await initializeAnalytics();
});

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'add-to-notebooklm' && tab) {
    try {
      if (info.selectionText) {
        await chrome.storage.session.set({
          pendingSelection: {
            text: info.selectionText,
            url: tab.url && isSafeHttpUrl(tab.url) ? tab.url : '',
            title: tab.title || 'Selected Text',
            timestamp: Date.now(),
          },
        });
        chrome.action.openPopup();
        return;
      }

      const notebooks = await notebookLMClient.listNotebooks();
      if (notebooks.length === 0) {
        const notebook = await notebookLMClient.createNotebook('Web Clips');
        await addToNotebook(notebook.id, info, tab);
      } else {
        const lastNotebookId = await storage.getLastNotebook();
        const notebookId = lastNotebookId || notebooks[0].id;
        await addToNotebook(notebookId, info, tab);
      }

      chrome.notifications.create({
        type: 'basic',
        iconUrl: '/icons/icon128.png',
        title: 'Added to NotebookLM',
        message: 'Content successfully added to your notebook!',
      });
    } catch (error) {
      console.error('Failed to add to NotebookLM:', error);
      chrome.notifications.create({
        type: 'basic',
        iconUrl: '/icons/icon128.png',
        title: 'Error',
        message: `Failed to add content: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
});

async function addToNotebook(
  notebookId: string,
  info: chrome.contextMenus.OnClickData,
  tab: chrome.tabs.Tab
): Promise<void> {
  let source: Source;

  if (info.selectionText) {
    source = {
      type: 'TEXT',
      title: tab.title,
      content: info.selectionText,
    };
  } else if (info.linkUrl && isSafeHttpUrl(info.linkUrl)) {
    source = {
      type: 'URL',
      url: info.linkUrl,
    };
  } else if (tab.url && isSafeHttpUrl(tab.url)) {
    source = {
      type: 'URL',
      url: tab.url,
    };
  } else {
    throw new Error('No valid HTTP/HTTPS content to import');
  }

  await notebookLMClient.addSource(notebookId, source);
  await storage.incrementImportCount();
}

// Handle messages strictly from this extension's own contexts
chrome.runtime.onMessage.addListener((request: unknown, sender, sendResponse) => {
  handleMessage(request, sender).then(sendResponse);
  return true;
});

async function handleMessage(
  request: unknown,
  sender: chrome.runtime.MessageSender
): Promise<Record<string, unknown>> {
  try {
    // Fail closed: require exact chrome.runtime.id match (reject missing/undefined sender.id)
    const runtimeId = chrome.runtime?.id;
    const extensionBaseUrl = runtimeId ? chrome.runtime.getURL('') : undefined;
    if (!isAuthorizedRuntimeSender(sender, runtimeId)) {
      return { success: false, error: 'Unauthorized message sender' };
    }

    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return { success: false, error: 'Invalid message payload' };
    }

    const msg = request as Record<string, unknown>;
    const action = msg.action;
    if (typeof action !== 'string') {
      return { success: false, error: 'Missing action' };
    }

    // Gate privileged actions to extension-origin popup/options pages (never http(s) content tabs)
    if (!isActionAllowedForSender(action, sender, runtimeId, extensionBaseUrl)) {
      return { success: false, error: `Unauthorized action "${action}" for sender context` };
    }

    switch (action) {
      case 'listNotebooks': {
        const notebooks = await notebookLMClient.listNotebooks();
        return { success: true, notebooks };
      }

      case 'createNotebook': {
        const title = typeof msg.title === 'string' ? msg.title.slice(0, 500) : '';
        const notebook = await notebookLMClient.createNotebook(title);
        return { success: true, notebook };
      }

      case 'addSource': {
        if (!isValidNotebookId(msg.notebookId) || !isValidSourcePayload(msg.source)) {
          return { success: false, error: 'Invalid notebookId or source payload' };
        }
        const result = await notebookLMClient.addSource(msg.notebookId, msg.source);
        await storage.setLastNotebook(msg.notebookId);
        await storage.incrementImportCount();
        return { success: true, result };
      }

      case 'addSourcesBulk': {
        if (
          !isValidNotebookId(msg.notebookId) ||
          !Array.isArray(msg.sources) ||
          msg.sources.length === 0 ||
          msg.sources.length > 50 ||
          !msg.sources.every(isValidSourcePayload)
        ) {
          return { success: false, error: 'Invalid bulk sources payload' };
        }
        const bulkResult = await notebookLMClient.addSourcesBulk(
          msg.notebookId,
          msg.sources
        );
        await storage.setLastNotebook(msg.notebookId);
        if (bulkResult.success) {
          for (let i = 0; i < bulkResult.total; i++) {
            await storage.incrementImportCount();
          }
        }
        return { success: bulkResult.success, result: bulkResult };
      }

      case 'bulkAddSources': {
        if (
          !isValidNotebookId(msg.notebookId) ||
          !Array.isArray(msg.sources) ||
          msg.sources.length === 0 ||
          msg.sources.length > 50 ||
          !msg.sources.every(isValidSourcePayload)
        ) {
          return { success: false, error: 'Invalid bulk sources payload' };
        }
        const bulkResults = await handleBulkImport(msg.notebookId, msg.sources);
        return { success: true, results: bulkResults };
      }

      case 'getCurrentTab': {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        return {
          success: true,
          tab: tabs[0] ? { url: tabs[0].url, title: tabs[0].title } : null,
        };
      }

      case 'getAllTabs': {
        const allTabs = await chrome.tabs.query({});
        const httpTabs = allTabs.filter(
          (tab) => typeof tab.url === 'string' && isSafeHttpUrl(tab.url)
        );
        return {
          success: true,
          tabs: httpTabs.map((tab) => ({ url: tab.url, title: tab.title })),
        };
      }

      case 'getSettings': {
        const settings = await storage.getSettings();
        return { success: true, settings };
      }

      case 'updateSettings': {
        if (!msg.settings || typeof msg.settings !== 'object' || Array.isArray(msg.settings)) {
          return { success: false, error: 'Invalid settings payload' };
        }
        await storage.updateSettings(msg.settings as Partial<UserSettings>);
        return { success: true };
      }

      case 'extractContent': {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!activeTab || activeTab.id === undefined) {
          return { success: false, error: 'No active tab found' };
        }
        const mode = msg.mode === 'full' ? 'full' : 'main';
        try {
          const response = await chrome.tabs.sendMessage(activeTab.id, {
            action: 'extractContent',
            mode,
          });
          return { success: true, extraction: response };
        } catch (error) {
          return {
            success: false,
            error: 'Could not extract content. Make sure the page is fully loaded.',
            details: error instanceof Error ? error.message : String(error),
          };
        }
      }

      case 'extractSelection': {
        const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!currentTab || currentTab.id === undefined) {
          return { success: false, error: 'No active tab found' };
        }
        try {
          const selectionResponse = await chrome.tabs.sendMessage(currentTab.id, {
            action: 'extractSelection',
          });
          return { success: true, extraction: selectionResponse };
        } catch (error) {
          return {
            success: false,
            error: 'Could not extract selection',
            details: error instanceof Error ? error.message : String(error),
          };
        }
      }

      case 'getImportCount': {
        const count = await storage.getImportCount();
        return { success: true, count };
      }

      case 'getPendingSelection': {
        const selectionData = await chrome.storage.session.get('pendingSelection');
        if (selectionData.pendingSelection) {
          await chrome.storage.session.remove('pendingSelection');
          return { success: true, selection: selectionData.pendingSelection };
        }
        return { success: false };
      }

      case 'startElementPicker': {
        const [pickerTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (pickerTab && pickerTab.id !== undefined) {
          await chrome.tabs.sendMessage(pickerTab.id, { action: 'startElementPicker' });
          return { success: true };
        }
        return { success: false, error: 'No active tab found' };
      }

      case 'elementPicked': {
        if (!msg.extraction || typeof msg.extraction !== 'object') {
          return { success: false, error: 'Invalid extraction payload' };
        }
        await chrome.storage.session.set({
          pendingElement: {
            extraction: msg.extraction as ExtractionResult,
            timestamp: Date.now(),
          },
        });
        chrome.action.openPopup();
        return { success: true };
      }

      case 'getPendingElement': {
        const elementData = await chrome.storage.session.get('pendingElement');
        if (elementData.pendingElement) {
          await chrome.storage.session.remove('pendingElement');
          return { success: true, element: elementData.pendingElement };
        }
        return { success: false };
      }

      case 'deleteNotebook': {
        if (!isValidNotebookId(msg.notebookId)) {
          return { success: false, error: 'Invalid notebook ID' };
        }
        const deleted = await notebookLMClient.deleteNotebook(msg.notebookId);
        if (deleted) {
          const recent = await storage.getRecentNotebooks();
          const updatedRecent = recent.filter((id) => id !== msg.notebookId);
          await chrome.storage.local.set({ recent_notebooks: updatedRecent });

          const lastNotebook = await storage.getLastNotebook();
          if (lastNotebook === msg.notebookId) {
            await chrome.storage.local.remove('last_notebook_id');
          }
        }
        return { success: deleted };
      }

      case 'getNotebookSources': {
        if (!isValidNotebookId(msg.notebookId)) {
          return { success: false, error: 'Invalid notebook ID' };
        }
        const sources = await notebookLMClient.getNotebookSources(msg.notebookId);
        return { success: true, sources };
      }

      case 'pollNotebookStatus': {
        if (!isValidNotebookId(msg.notebookId)) {
          return { success: false, error: 'Invalid notebook ID' };
        }
        const ready = await notebookLMClient.pollNotebookStatus(msg.notebookId);
        return { success: true, ready };
      }

      case 'trackImport': {
        const count =
          typeof msg.count === 'number' && Number.isFinite(msg.count) && msg.count > 0
            ? Math.min(Math.floor(msg.count), 1000)
            : 1;
        const importResult = await trackImport(count);
        return { success: true, newMilestones: importResult.newMilestones };
      }

      case 'trackExport': {
        const count =
          typeof msg.count === 'number' && Number.isFinite(msg.count) && msg.count > 0
            ? Math.min(Math.floor(msg.count), 1000)
            : 1;
        const exportResult = await trackExport(count);
        return { success: true, newMilestones: exportResult.newMilestones };
      }

      case 'trackNotebookCreated': {
        const notebookResult = await trackNotebookCreated();
        return { success: true, newMilestones: notebookResult.newMilestones };
      }

      default:
        return { success: false, error: 'Unknown action' };
    }
  } catch (error) {
    console.error('Message handler error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function handleBulkImport(
  notebookId: string,
  sources: Source[]
): Promise<BulkItemResult[]> {
  const results: BulkItemResult[] = [];

  for (const source of sources) {
    try {
      const result = await notebookLMClient.addSource(notebookId, source);
      results.push({ source, result, success: true });
      await storage.incrementImportCount();
    } catch (error) {
      results.push({
        source,
        error: error instanceof Error ? error.message : String(error),
        success: false,
      });
    }

    if (results.length < sources.length) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  return results;
}

chrome.commands.onCommand.addListener((command) => {
  if (command === '_execute_action') {
    // Handled by manifest
  }
});

void initializeAccount(notebookLMClient);

// Monitor iframe navigation for NotebookLM flashcard extraction
chrome.webNavigation.onCommitted.addListener(
  async (details) => {
    if (details.url.startsWith('blob:https://notebooklm.google.com/')) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: details.tabId, frameIds: [details.frameId] },
          func: () => {
            const appRoot = document.body.querySelector('app-root');
            const dataAttr = appRoot?.getAttribute('data-app-data');
            if (dataAttr) {
              window.parent.postMessage(
                {
                  type: 'NOTEBOOKLM_FLASHCARD_DATA',
                  data: dataAttr,
                },
                'https://notebooklm.google.com'
              );
            }
          },
        });
      } catch (error) {
        console.error('[Background] Failed to inject flashcard extractor:', error);
      }
    }
  },
  { url: [{ hostEquals: 'notebooklm.google.com' }] }
);
