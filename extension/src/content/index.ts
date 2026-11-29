// Content Script - Runs on target pages for text extraction and button injection

import { extractMainContent, extractFullPage } from '../lib/extraction';
import { extractPageLinks, type BulkImportItem } from '../lib/bulkImport';
import { isAuthorizedRuntimeSender } from '../lib/security';
import { elementPicker } from './elementPicker';
import { detectAndParse } from '../lib/parsers';
import type { ExtractionResult, Source } from '../types';

import { registerPlatform, detectPlatform } from '../content-scripts/platforms/index';
import { ChatGPTPlatform } from '../content-scripts/platforms/chatgpt';
import { GeminiPlatform } from '../content-scripts/platforms/gemini';
import { ClaudePlatform } from '../content-scripts/platforms/claude';
import { PerplexityPlatform } from '../content-scripts/platforms/perplexity';
import { YouTubePlatform } from '../content-scripts/platforms/youtube';
import type { PlatformConfig, ScrapedContent } from '../content-scripts/platforms/base';

import { initializeFlashcardExport } from '../content-scripts/notebooklm';
import '../content-scripts/ui/styles.css';

let currentPlatform: PlatformConfig | null = null;

chrome.runtime.onMessage.addListener((request: unknown, sender, sendResponse) => {
  if (!isAuthorizedRuntimeSender(sender, chrome.runtime?.id)) {
    return;
  }
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return;
  }
  const msg = request as Record<string, unknown>;

  if (msg.action === 'extractContent') {
    const mode = msg.mode === 'full' ? 'full' : 'main';
    handleExtraction(mode).then(sendResponse);
    return true;
  }

  if (msg.action === 'extractSelection') {
    handleSelectionExtraction().then(sendResponse);
    return true;
  }

  if (msg.action === 'startElementPicker') {
    elementPicker.init();
    sendResponse({ success: true });
    return true;
  }

  if (msg.action === 'extractPageLinks') {
    handlePageLinksExtraction().then(sendResponse);
    return true;
  }
});

async function handleExtraction(mode: 'full' | 'main' = 'main'): Promise<ExtractionResult> {
  try {
    const parserResult = detectAndParse(window.location.href, document);

    if (parserResult) {
      return {
        success: true,
        title: document.title || 'Untitled',
        content: parserResult.content,
        url: window.location.href,
        metadata: {
          url: window.location.href,
          parser: parserResult.parser.name,
          parserIcon: parserResult.parser.icon,
          parserDescription: parserResult.parser.description,
          extractionMode: 'parser',
          wordCount: parserResult.content.split(/\s+/).filter((w) => w.length > 0).length,
          charCount: parserResult.content.length,
        },
      };
    }

    const result = mode === 'full' ? extractFullPage(document) : extractMainContent(document);

    return {
      success: true,
      ...result,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      title: document.title || 'Untitled',
      content: '',
      metadata: {},
    };
  }
}

function handleSelectionExtraction(): Promise<ExtractionResult> {
  const selection = window.getSelection();
  const selectedText = selection?.toString().trim() || '';

  if (!selectedText) {
    return Promise.resolve({
      success: false,
      error: 'No text selected',
      title: document.title || 'Untitled',
      content: '',
      metadata: {},
    });
  }

  return Promise.resolve({
    success: true,
    title: document.title || 'Untitled',
    content: selectedText,
    metadata: {
      url: window.location.href,
      selectionLength: selectedText.length,
      extractionMode: 'selection',
    },
  });
}

function handlePageLinksExtraction(): Promise<{
  success: boolean;
  links?: BulkImportItem[];
  error?: string;
}> {
  try {
    const links = extractPageLinks(document, window.location.href);
    return Promise.resolve({ success: true, links });
  } catch (error) {
    return Promise.resolve({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function initializePlatformButtons(): void {
  registerPlatform(new ChatGPTPlatform());
  registerPlatform(new GeminiPlatform());
  registerPlatform(new ClaudePlatform());
  registerPlatform(new PerplexityPlatform());
  registerPlatform(new YouTubePlatform());

  initializePlatform();

  window.addEventListener('popstate', () => {
    cleanupPlatform();
    initializePlatform();
  });

  const originalPushState = history.pushState;
  history.pushState = function (...args) {
    originalPushState.apply(this, args);
    cleanupPlatform();
    initializePlatform();
  };
}

function initializePlatform(): void {
  const platform = detectPlatform();
  if (!platform) return;

  currentPlatform = platform;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      injectPlatformUI(platform);
    });
  } else {
    injectPlatformUI(platform);
  }
}

function injectPlatformUI(platform: PlatformConfig): void {
  try {
    platform.injectUI(handlePlatformImport);
  } catch (error) {
    console.error('[Content] Failed to inject platform UI:', error);
  }
}

async function handlePlatformImport(
  content: ScrapedContent,
  notebookId: string,
  createNew: boolean,
  newTitle?: string
): Promise<void> {
  let targetNotebookId = notebookId;

  if (createNew) {
    const title = newTitle || content.title || 'New Notebook';
    const createResponse = (await chrome.runtime.sendMessage({
      action: 'createNotebook',
      title,
    })) as { success?: boolean; notebook?: { id: string } };

    if (!createResponse?.success || !createResponse.notebook?.id) {
      throw new Error('Failed to create notebook');
    }

    targetNotebookId = createResponse.notebook.id;
    await chrome.runtime.sendMessage({ action: 'trackNotebookCreated' });
  }

  if (content.sources && content.sources.length > 0) {
    for (const sourceData of content.sources) {
      const source: Source = {
        type: sourceData.type,
        url: sourceData.url,
        title: sourceData.title,
      };
      const addResponse = (await chrome.runtime.sendMessage({
        action: 'addSource',
        notebookId: targetNotebookId,
        source,
      })) as { success?: boolean; error?: string };

      if (!addResponse?.success) {
        console.error(`[Content] Failed to add source: ${sourceData.title}`, addResponse?.error);
      }
    }

    await chrome.runtime.sendMessage({
      action: 'trackImport',
      count: content.sources.length,
    });
  } else {
    const source: Source = {
      type: 'TEXT',
      title: content.title,
      content: content.content,
    };

    const addResponse = (await chrome.runtime.sendMessage({
      action: 'addSource',
      notebookId: targetNotebookId,
      source,
    })) as { success?: boolean; error?: string };

    if (!addResponse?.success) {
      throw new Error(addResponse?.error || 'Failed to add to notebook');
    }

    await chrome.runtime.sendMessage({ action: 'trackImport', count: 1 });
  }
}

function cleanupPlatform(): void {
  if (currentPlatform && 'cleanup' in currentPlatform) {
    currentPlatform.cleanup?.();
  }
  currentPlatform = null;
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initializePlatformButtons);
} else {
  initializePlatformButtons();
}

window.addEventListener('beforeunload', cleanupPlatform);

if (window.location.hostname === 'notebooklm.google.com') {
  try {
    initializeFlashcardExport();
  } catch (error) {
    console.error('[Content] Failed to initialize NotebookLM flashcard export:', error);
  }
}
