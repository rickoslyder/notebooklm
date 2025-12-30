// Content Script - Runs on target pages for text extraction and button injection

import { extractMainContent, extractFullPage } from '../lib/extraction';
import { elementPicker } from './elementPicker';
import { detectAndParse } from '../lib/parsers';
import type { ExtractionResult, Source } from '../types';

// Import platform button system
import { registerPlatform, detectPlatform } from '../content-scripts/platforms/index';
import { ChatGPTPlatform } from '../content-scripts/platforms/chatgpt';
import { GeminiPlatform } from '../content-scripts/platforms/gemini';
import { ClaudePlatform } from '../content-scripts/platforms/claude';
import { PerplexityPlatform } from '../content-scripts/platforms/perplexity';
import { YouTubePlatform } from '../content-scripts/platforms/youtube';
import type { PlatformConfig, ScrapedContent } from '../content-scripts/platforms/base';

// Import NotebookLM flashcard export
import { initializeFlashcardExport } from '../content-scripts/notebooklm';

// Import styles
import '../content-scripts/ui/styles.css';

let currentPlatform: PlatformConfig | null = null;

// Listen for extraction requests from background/popup
chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request.action === 'extractContent') {
    handleExtraction(request.mode).then(sendResponse);
    return true; // Keep channel open for async response
  }

  if (request.action === 'extractSelection') {
    handleSelectionExtraction().then(sendResponse);
    return true;
  }

  if (request.action === 'startElementPicker') {
    elementPicker.init();
    sendResponse({ success: true });
    return true;
  }

  if (request.action === 'extractPageLinks') {
    handlePageLinksExtraction().then(sendResponse);
    return true;
  }
});

async function handleExtraction(mode: 'full' | 'main' = 'main'): Promise<ExtractionResult> {
  try {
    console.log('[Content] Starting extraction, mode:', mode);

    // First, try to detect and use a specialized parser
    const parserResult = detectAndParse(window.location.href, document);

    if (parserResult) {
      console.log('[Content] Using specialized parser:', parserResult.parser.name);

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
          wordCount: parserResult.content.split(/\s+/).filter((w: string) => w.length > 0).length,
          charCount: parserResult.content.length
        }
      };
    }

    // Fallback to normal extraction if no parser matched
    console.log('[Content] No parser matched, using normal extraction');
    const result = mode === 'full'
      ? extractFullPage(document)
      : extractMainContent(document);

    console.log('[Content] Extraction complete:', {
      title: result.title,
      contentLength: result.content.length,
      hasMetadata: !!result.metadata
    });

    return {
      success: true,
      ...result
    };
  } catch (error) {
    console.error('[Content] Extraction failed:', error);
    return {
      success: false,
      error: (error as Error).message,
      title: document.title || 'Untitled',
      content: '',
      metadata: {}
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
      metadata: {}
    });
  }

  return Promise.resolve({
    success: true,
    title: document.title || 'Untitled',
    content: selectedText,
    metadata: {
      url: window.location.href,
      selectionLength: selectedText.length,
      extractionMode: 'selection'
    }
  });
}

function handlePageLinksExtraction(): Promise<{ success: boolean; links?: any[]; error?: string }> {
  try {
    const links: any[] = [];
    const seenUrls = new Set<string>();
    const baseUrl = window.location.href;

    // Get all anchor tags
    const anchors = document.querySelectorAll('a[href]');

    anchors.forEach((anchor, index) => {
      const href = anchor.getAttribute('href');
      if (!href) return;

      try {
        // Resolve relative URLs
        const absoluteUrl = new URL(href, baseUrl).href;

        // Filter: Only HTTP/HTTPS, no duplicates
        if (!absoluteUrl.startsWith('http://') && !absoluteUrl.startsWith('https://')) return;
        if (seenUrls.has(absoluteUrl)) return;

        // Skip same-page anchors
        const currentUrlWithoutHash = baseUrl.split('#')[0];
        const linkUrlWithoutHash = absoluteUrl.split('#')[0];
        if (linkUrlWithoutHash === currentUrlWithoutHash) return;

        seenUrls.add(absoluteUrl);

        // Get link text
        const linkText = anchor.textContent?.trim() || '';
        const title = linkText.length > 0 && linkText.length < 200
          ? linkText
          : new URL(absoluteUrl).hostname;

        // Check if YouTube
        const urlObj = new URL(absoluteUrl);
        const isYouTube = (urlObj.hostname === 'www.youtube.com' || urlObj.hostname === 'youtube.com') &&
          (urlObj.pathname === '/watch' || urlObj.pathname.startsWith('/watch'));

        links.push({
          id: `link-${index}`,
          title,
          url: absoluteUrl,
          type: isYouTube ? 'YOUTUBE' : 'URL',
          selected: false
        });
      } catch (e) {
        // Invalid URL, skip
      }
    });

    console.log(`[Content] Extracted ${links.length} links from page`);

    return Promise.resolve({
      success: true,
      links
    });
  } catch (error) {
    console.error('[Content] Page links extraction failed:', error);
    return Promise.resolve({
      success: false,
      error: (error as Error).message
    });
  }
}

/**
 * ============================================================================
 * Platform Button System
 * ============================================================================
 */

/**
 * Initialize platform button system
 */
function initializePlatformButtons(): void {
  // Register all platforms
  registerPlatform(new ChatGPTPlatform());
  registerPlatform(new GeminiPlatform());
  registerPlatform(new ClaudePlatform());
  registerPlatform(new PerplexityPlatform());
  registerPlatform(new YouTubePlatform());

  // Detect and initialize platform
  initializePlatform();

  // Listen for page navigation (for SPAs)
  window.addEventListener('popstate', () => {
    cleanupPlatform();
    initializePlatform();
  });

  // Listen for URL changes (for SPAs that use pushState)
  const originalPushState = history.pushState;
  history.pushState = function (...args) {
    originalPushState.apply(this, args);
    cleanupPlatform();
    initializePlatform();
  };

  console.log('[Content] Platform button system initialized');
}

/**
 * Initialize platform-specific UI
 */
function initializePlatform(): void {
  const platform = detectPlatform();

  if (!platform) {
    return;
  }

  console.log('[Content] Detected platform:', platform.name);
  currentPlatform = platform;

  // Wait for page to be ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      injectPlatformUI(platform);
    });
  } else {
    injectPlatformUI(platform);
  }
}

/**
 * Inject UI for the platform
 */
function injectPlatformUI(platform: PlatformConfig): void {
  try {
    platform.injectUI(handlePlatformImport);
  } catch (error) {
    console.error('[Content] Failed to inject platform UI:', error);
  }
}

/**
 * Handle import action from platform button
 */
async function handlePlatformImport(
  content: ScrapedContent,
  notebookId: string,
  createNew: boolean,
  newTitle?: string
): Promise<void> {
  try {
    let targetNotebookId = notebookId;

    // Create new notebook if requested
    if (createNew) {
      const title = newTitle || content.title || 'New Notebook';
      const createResponse = await chrome.runtime.sendMessage({
        action: 'createNotebook',
        title,
      });

      if (!createResponse.success) {
        throw new Error('Failed to create notebook');
      }

      targetNotebookId = createResponse.notebook.id;

      // Track notebook creation
      await chrome.runtime.sendMessage({
        action: 'trackNotebookCreated',
      });
    }

    // Check if we have multiple sources to import (e.g., YouTube search results)
    if (content.sources && content.sources.length > 0) {
      console.log(`[Content] Importing ${content.sources.length} sources to notebook`);

      // Import each source
      for (const sourceData of content.sources) {
        const source: Source = {
          type: sourceData.type,
          url: sourceData.url,
          title: sourceData.title,
        };

        const addResponse = await chrome.runtime.sendMessage({
          action: 'addSource',
          notebookId: targetNotebookId,
          source,
        });

        if (!addResponse.success) {
          console.error(`[Content] Failed to add source: ${sourceData.title}`, addResponse.error);
          // Continue with other sources even if one fails
        }
      }

      // Track import
      await chrome.runtime.sendMessage({
        action: 'trackImport',
        count: content.sources.length,
      });

      console.log(`[Content] Successfully added ${content.sources.length} sources to notebook:`, targetNotebookId);
    } else {
      // Single source import (original behavior)
      const source: Source = {
        type: 'TEXT',
        title: content.title,
        content: content.content,
      };

      // Add source to notebook
      const addResponse = await chrome.runtime.sendMessage({
        action: 'addSource',
        notebookId: targetNotebookId,
        source,
      });

      if (!addResponse.success) {
        throw new Error(addResponse.error || 'Failed to add to notebook');
      }

      // Track import
      await chrome.runtime.sendMessage({
        action: 'trackImport',
        count: 1,
      });

      console.log('[Content] Successfully added to notebook via platform button:', targetNotebookId);
    }
  } catch (error) {
    console.error('[Content] Platform import failed:', error);
    throw error;
  }
}

/**
 * Clean up current platform
 */
function cleanupPlatform(): void {
  if (currentPlatform && 'cleanup' in currentPlatform) {
    currentPlatform.cleanup?.();
  }
  currentPlatform = null;
}

// Initialize platform buttons when script loads
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initializePlatformButtons);
} else {
  initializePlatformButtons();
}

// Clean up on page unload
window.addEventListener('beforeunload', cleanupPlatform);

// Initialize NotebookLM flashcard export if on NotebookLM
if (window.location.hostname === 'notebooklm.google.com') {
  try {
    initializeFlashcardExport();
    console.log('[Content] NotebookLM flashcard export initialized');
  } catch (error) {
    console.error('[Content] Failed to initialize NotebookLM flashcard export:', error);
  }
}

// Signal that content script is loaded
console.log('[Content] NotebookLM Web Importer content script loaded');
