// Element Picker - Visual element selector for page content extraction

import { getTextContent } from '../lib/extraction';
import type { ExtractionResult } from '../types';

let isPickerActive = false;
let highlightedElement: HTMLElement | null = null;
let overlay: HTMLDivElement | null = null;
let instructions: HTMLDivElement | null = null;
let highlight: HTMLDivElement | null = null;

/**
 * Initialize and start the element picker
 */
export function initElementPicker(): void {
  if (isPickerActive) {
    console.log('[ElementPicker] Already active');
    return;
  }

  console.log('[ElementPicker] Starting picker mode');
  isPickerActive = true;

  // Create overlay
  createOverlay();

  // Create instructions
  createInstructions();

  // Create highlight box
  createHighlight();

  // Add event listeners
  document.addEventListener('mousemove', handleMouseMove, true);
  document.addEventListener('click', handleClick, true);
  document.addEventListener('keydown', handleKeyDown, true);

  // Prevent page scrolling while picker is active
  document.body.style.overflow = 'hidden';
}

/**
 * Clean up and stop the element picker
 */
export function cleanupPicker(): void {
  console.log('[ElementPicker] Cleaning up picker mode');
  isPickerActive = false;
  highlightedElement = null;

  // Remove overlay
  if (overlay && overlay.parentNode) {
    overlay.parentNode.removeChild(overlay);
  }
  overlay = null;

  // Remove instructions
  if (instructions && instructions.parentNode) {
    instructions.parentNode.removeChild(instructions);
  }
  instructions = null;

  // Remove highlight
  if (highlight && highlight.parentNode) {
    highlight.parentNode.removeChild(highlight);
  }
  highlight = null;

  // Remove event listeners
  document.removeEventListener('mousemove', handleMouseMove, true);
  document.removeEventListener('click', handleClick, true);
  document.removeEventListener('keydown', handleKeyDown, true);

  // Restore scrolling
  document.body.style.overflow = '';
}

/**
 * Create semi-transparent overlay
 */
function createOverlay(): void {
  overlay = document.createElement('div');
  overlay.className = 'notebooklm-picker-overlay';
  overlay.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.1);
    z-index: 2147483646;
    cursor: crosshair;
    pointer-events: none;
  `;
  document.documentElement.appendChild(overlay);
}

/**
 * Create instructions overlay
 */
function createInstructions(): void {
  instructions = document.createElement('div');
  instructions.className = 'notebooklm-picker-instructions';
  instructions.innerHTML = `
    <div style="display: flex; align-items: center; gap: 8px;">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
        <polyline points="14 2 14 8 20 8"></polyline>
        <line x1="16" y1="13" x2="8" y2="13"></line>
        <line x1="16" y1="17" x2="8" y2="17"></line>
        <polyline points="10 9 9 9 8 9"></polyline>
      </svg>
      <span>Click an element to extract its text</span>
      <span style="opacity: 0.7; margin-left: 8px; font-size: 12px;">ESC to cancel</span>
    </div>
  `;
  instructions.style.cssText = `
    position: fixed;
    top: 20px;
    left: 50%;
    transform: translateX(-50%);
    background: #4A90E2;
    color: white;
    padding: 12px 20px;
    border-radius: 8px;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 14px;
    font-weight: 500;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
    z-index: 2147483647;
    pointer-events: none;
    user-select: none;
  `;
  document.documentElement.appendChild(instructions);
}

/**
 * Create highlight box
 */
function createHighlight(): void {
  highlight = document.createElement('div');
  highlight.className = 'notebooklm-picker-highlight';
  highlight.style.cssText = `
    position: absolute;
    border: 3px solid #4A90E2;
    background: rgba(74, 144, 226, 0.1);
    pointer-events: none;
    z-index: 2147483645;
    box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.5);
    display: none;
  `;
  document.documentElement.appendChild(highlight);
}

/**
 * Handle mouse move to highlight elements
 */
function handleMouseMove(e: MouseEvent): void {
  if (!isPickerActive || !highlight) return;

  // Get element at cursor position (excluding our overlays)
  const element = getElementFromPoint(e.clientX, e.clientY);

  if (!element || element === highlightedElement) return;

  highlightedElement = element as HTMLElement;
  updateHighlight(highlightedElement);
}

/**
 * Get element at point, excluding picker elements
 */
function getElementFromPoint(x: number, y: number): Element | null {
  // Temporarily hide our overlays
  const originalDisplays: Array<[HTMLElement, string]> = [];

  [overlay, instructions, highlight].forEach(el => {
    if (el) {
      originalDisplays.push([el, el.style.display]);
      el.style.display = 'none';
    }
  });

  const element = document.elementFromPoint(x, y);

  // Restore overlays
  originalDisplays.forEach(([el, display]) => {
    el.style.display = display;
  });

  return element;
}

/**
 * Update highlight position and size
 */
function updateHighlight(element: HTMLElement): void {
  if (!highlight) return;

  const rect = element.getBoundingClientRect();
  const scrollX = window.pageXOffset || document.documentElement.scrollLeft;
  const scrollY = window.pageYOffset || document.documentElement.scrollTop;

  highlight.style.display = 'block';
  highlight.style.left = `${rect.left + scrollX}px`;
  highlight.style.top = `${rect.top + scrollY}px`;
  highlight.style.width = `${rect.width}px`;
  highlight.style.height = `${rect.height}px`;
}

/**
 * Handle click to extract element
 */
function handleClick(e: MouseEvent): void {
  if (!isPickerActive) return;

  e.preventDefault();
  e.stopPropagation();

  if (!highlightedElement) {
    console.log('[ElementPicker] No element highlighted');
    cleanupPicker();
    return;
  }

  console.log('[ElementPicker] Element selected:', highlightedElement);
  extractElement(highlightedElement);
}

/**
 * Handle keyboard events
 */
function handleKeyDown(e: KeyboardEvent): void {
  if (!isPickerActive) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    console.log('[ElementPicker] Cancelled by user');
    cleanupPicker();
  }
}

/**
 * Extract text content from selected element
 */
function extractElement(element: HTMLElement): void {
  try {
    // Extract text using existing extraction library
    const textContent = getTextContent(element);

    if (!textContent || textContent.trim().length === 0) {
      console.warn('[ElementPicker] No text content found in element');
      cleanupPicker();
      return;
    }

    // Create extraction result
    const extraction: ExtractionResult = {
      success: true,
      title: document.title || 'Element Extract',
      content: textContent,
      url: window.location.href,
      metadata: {
        elementTag: element.tagName.toLowerCase(),
        elementClass: element.className,
        elementId: element.id,
        url: window.location.href,
        extractionMode: 'element-picker',
        wordCount: textContent.split(/\s+/).filter((w: string) => w.length > 0).length,
        charCount: textContent.length
      }
    };

    console.log('[ElementPicker] Extraction complete:', {
      title: extraction.title,
      contentLength: extraction.content.length,
      metadata: extraction.metadata
    });

    // Send to background script
    chrome.runtime.sendMessage({
      action: 'elementPicked',
      extraction
    });

    // Clean up picker
    cleanupPicker();
  } catch (error) {
    console.error('[ElementPicker] Extraction failed:', error);
    cleanupPicker();
  }
}

// Export for use in content script
export const elementPicker = {
  init: initElementPicker,
  cleanup: cleanupPicker,
  isActive: () => isPickerActive
};
