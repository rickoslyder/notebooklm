import { notebookLMClient } from '../lib/api';
import { storage } from '../lib/storage';
import { initializeAccount } from '../lib/accounts';
import { initializeAnalytics, trackImport, trackExport, trackNotebookCreated } from '../lib/analytics';
import type { Source } from '../types';

// Context menu setup
chrome.runtime.onInstalled.addListener(async () => {
  chrome.contextMenus.create({
    id: 'add-to-notebooklm',
    title: 'Add to NotebookLM',
    contexts: ['page', 'selection', 'link'],
  });

  // Initialize account on installation
  initializeAccount(notebookLMClient);

  // Initialize analytics
  await initializeAnalytics();
});

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'add-to-notebooklm' && tab) {
    try {
      // If selection text, store it and open popup for preview
      if (info.selectionText) {
        await chrome.storage.session.set({
          pendingSelection: {
            text: info.selectionText,
            url: tab.url,
            title: tab.title,
            timestamp: Date.now()
          }
        });

        // Open the popup
        chrome.action.openPopup();
        return;
      }

      // For non-selection (page/link), use direct add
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
        message: 'Failed to add content: ' + (error as Error).message,
      });
    }
  }
});

async function addToNotebook(notebookId: string, info: chrome.contextMenus.OnClickData, tab: chrome.tabs.Tab) {
  let source: Source;

  if (info.selectionText) {
    source = {
      type: 'TEXT',
      title: tab.title,
      content: info.selectionText,
    };
  } else if (info.linkUrl) {
    source = {
      type: 'URL',
      url: info.linkUrl,
    };
  } else if (tab.url) {
    source = {
      type: 'URL',
      url: tab.url,
    };
  } else {
    throw new Error('No valid content to import');
  }

  await notebookLMClient.addSource(notebookId, source);
  await storage.incrementImportCount();
}

// Handle messages from popup/content scripts
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  handleMessage(request, sender).then(sendResponse);
  return true; // Keep channel open for async response
});

async function handleMessage(request: any, _sender: chrome.runtime.MessageSender) {
  try {
    switch (request.action) {
      case 'listNotebooks':
        const notebooks = await notebookLMClient.listNotebooks();
        return { success: true, notebooks };

      case 'createNotebook':
        const notebook = await notebookLMClient.createNotebook(request.title);
        return { success: true, notebook };

      case 'addSource':
        const result = await notebookLMClient.addSource(request.notebookId, request.source);
        await storage.setLastNotebook(request.notebookId);
        await storage.incrementImportCount();
        return { success: true, result };

      case 'addSourcesBulk':
        const bulkResult = await notebookLMClient.addSourcesBulk(request.notebookId, request.sources);
        await storage.setLastNotebook(request.notebookId);
        // Increment count by number of successful sources
        if (bulkResult.success) {
          for (let i = 0; i < bulkResult.total; i++) {
            await storage.incrementImportCount();
          }
        }
        return { success: bulkResult.success, result: bulkResult };

      case 'bulkAddSources':
        const bulkResults = await handleBulkImport(request.notebookId, request.sources, request.progressCallback);
        return { success: true, results: bulkResults };

      case 'getCurrentTab':
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        return {
          success: true,
          tab: tabs[0] ? { url: tabs[0].url, title: tabs[0].title } : null,
        };

      case 'getAllTabs':
        const allTabs = await chrome.tabs.query({});
        const httpTabs = allTabs.filter((tab) => tab.url?.startsWith('http'));
        return {
          success: true,
          tabs: httpTabs.map((tab) => ({ url: tab.url, title: tab.title })),
        };

      case 'getSettings':
        const settings = await storage.getSettings();
        return { success: true, settings };

      case 'updateSettings':
        await storage.updateSettings(request.settings);
        return { success: true };

      case 'extractContent':
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!activeTab || !activeTab.id) {
          return { success: false, error: 'No active tab found' };
        }

        try {
          const response = await chrome.tabs.sendMessage(activeTab.id, {
            action: 'extractContent',
            mode: request.mode || 'main'
          });
          return { success: true, extraction: response };
        } catch (error) {
          return {
            success: false,
            error: 'Could not extract content. Make sure the page is fully loaded.',
            details: (error as Error).message
          };
        }

      case 'extractSelection':
        const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!currentTab || !currentTab.id) {
          return { success: false, error: 'No active tab found' };
        }

        try {
          const selectionResponse = await chrome.tabs.sendMessage(currentTab.id, {
            action: 'extractSelection'
          });
          return { success: true, extraction: selectionResponse };
        } catch (error) {
          return {
            success: false,
            error: 'Could not extract selection',
            details: (error as Error).message
          };
        }

      case 'getImportCount':
        const count = await storage.getImportCount();
        return { success: true, count };

      case 'getPendingSelection':
        const selectionData = await chrome.storage.session.get('pendingSelection');
        if (selectionData.pendingSelection) {
          // Clear after reading
          await chrome.storage.session.remove('pendingSelection');
          return { success: true, selection: selectionData.pendingSelection };
        }
        return { success: false };

      case 'startElementPicker':
        // Forward to active tab's content script
        const [pickerTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (pickerTab && pickerTab.id) {
          await chrome.tabs.sendMessage(pickerTab.id, { action: 'startElementPicker' });
          return { success: true };
        }
        return { success: false, error: 'No active tab found' };

      case 'elementPicked':
        // Store element extraction and reopen popup
        await chrome.storage.session.set({
          pendingElement: {
            extraction: request.extraction,
            timestamp: Date.now()
          }
        });
        // Reopen popup to show preview
        chrome.action.openPopup();
        return { success: true };

      case 'getPendingElement':
        const elementData = await chrome.storage.session.get('pendingElement');
        if (elementData.pendingElement) {
          // Clear after reading
          await chrome.storage.session.remove('pendingElement');
          return { success: true, element: elementData.pendingElement };
        }
        return { success: false };

      case 'deleteNotebook':
        try {
          const deleted = await notebookLMClient.deleteNotebook(request.notebookId);
          if (deleted) {
            // Clear from recent notebooks if it was there
            const recent = await storage.getRecentNotebooks();
            const updatedRecent = recent.filter(id => id !== request.notebookId);
            await chrome.storage.local.set({ recent_notebooks: updatedRecent });

            // Clear as last notebook if it was the last one
            const lastNotebook = await storage.getLastNotebook();
            if (lastNotebook === request.notebookId) {
              await chrome.storage.local.remove('last_notebook_id');
            }
          }
          return { success: deleted };
        } catch (error) {
          console.error('[Background] Delete notebook error:', error);
          return { success: false, error: (error as Error).message };
        }

      case 'getNotebookSources':
        const sources = await notebookLMClient.getNotebookSources(request.notebookId);
        return { success: true, sources };

      case 'pollNotebookStatus':
        const ready = await notebookLMClient.pollNotebookStatus(request.notebookId);
        return { success: true, ready };

      case 'trackImport':
        const importResult = await trackImport(request.count || 1);
        return { success: true, newMilestones: importResult.newMilestones };

      case 'trackExport':
        const exportResult = await trackExport(request.count || 1);
        return { success: true, newMilestones: exportResult.newMilestones };

      case 'trackNotebookCreated':
        const notebookResult = await trackNotebookCreated();
        return { success: true, newMilestones: notebookResult.newMilestones };

      default:
        return { success: false, error: 'Unknown action' };
    }
  } catch (error) {
    console.error('Message handler error:', error);
    return { success: false, error: (error as Error).message };
  }
}

async function handleBulkImport(
  notebookId: string,
  sources: Source[],
  progressCallback?: (progress: any) => void
): Promise<any[]> {
  const results = [];
  let completed = 0;
  let failed = 0;

  for (const source of sources) {
    try {
      const result = await notebookLMClient.addSource(notebookId, source);
      results.push({ source, result, success: true });
      completed++;
      await storage.incrementImportCount();
    } catch (error) {
      results.push({ source, error: (error as Error).message, success: false });
      failed++;
    }

    // Send progress update
    if (progressCallback) {
      progressCallback({
        total: sources.length,
        completed,
        failed,
      });
    }

    // Rate limiting: wait 500ms between requests
    if (results.length < sources.length) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  return results;
}

// Keyboard shortcut handling
chrome.commands.onCommand.addListener((command) => {
  if (command === '_execute_action') {
    // Opens the popup (handled by manifest)
  }
});

// Initialize account on startup
initializeAccount(notebookLMClient);

// Monitor iframe navigation for NotebookLM flashcard extraction
chrome.webNavigation.onCommitted.addListener(
  async (details) => {
    // Only process blob: URLs from NotebookLM (these are iframe embeds)
    if (details.url.startsWith('blob:https://notebooklm.google.com')) {
      try {
        console.log('[Background] Detected NotebookLM iframe, injecting flashcard extractor');

        await chrome.scripting.executeScript({
          target: { tabId: details.tabId, frameIds: [details.frameId] },
          func: () => {
            // Extract flashcard data from NotebookLM's app-root element
            const appRoot = document.body.querySelector('app-root');
            const dataAttr = appRoot?.getAttribute('data-app-data');

            if (dataAttr) {
              console.log('[IFrame] Found flashcard data, sending to parent');
              // Send data to parent frame via postMessage
              window.parent.postMessage(
                {
                  type: 'NOTEBOOKLM_FLASHCARD_DATA',
                  data: dataAttr,
                },
                '*'
              );
            }
          },
        });
      } catch (error) {
        console.error('[Background] Failed to inject flashcard extractor:', error);
      }
    }
  },
  { url: [{ hostContains: 'notebooklm.google.com' }] }
);

console.log('[Background] NotebookLM Web Importer loaded');
