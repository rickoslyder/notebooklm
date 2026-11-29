// Element Picker - Visual element selector for page content extraction (ZERO innerHTML)

import { getTextContent } from '../lib/extraction';
import { createSvgIcon } from '../lib/security';
import type { ExtractionResult } from '../types';

let isPickerActive = false;
let highlightedElement: HTMLElement | null = null;
let overlay: HTMLDivElement | null = null;
let instructions: HTMLDivElement | null = null;
let highlight: HTMLDivElement | null = null;

export function initElementPicker(): void {
  if (isPickerActive) {
    return;
  }

  isPickerActive = true;
  createOverlay();
  createInstructions();
  createHighlight();

  document.addEventListener('mousemove', handleMouseMove, true);
  document.addEventListener('click', handleClick, true);
  document.addEventListener('keydown', handleKeyDown, true);

  document.body.style.overflow = 'hidden';
}

export function cleanupPicker(): void {
  isPickerActive = false;
  highlightedElement = null;

  if (overlay && overlay.parentNode) {
    overlay.parentNode.removeChild(overlay);
  }
  overlay = null;

  if (instructions && instructions.parentNode) {
    instructions.parentNode.removeChild(instructions);
  }
  instructions = null;

  if (highlight && highlight.parentNode) {
    highlight.parentNode.removeChild(highlight);
  }
  highlight = null;

  document.removeEventListener('mousemove', handleMouseMove, true);
  document.removeEventListener('click', handleClick, true);
  document.removeEventListener('keydown', handleKeyDown, true);

  document.body.style.overflow = '';
}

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

function createInstructions(): void {
  instructions = document.createElement('div');
  instructions.className = 'notebooklm-picker-instructions';

  const row = document.createElement('div');
  row.style.cssText = 'display: flex; align-items: center; gap: 8px;';

  const icon = createSvgIcon(
    [
      {
        tag: 'path',
        attrs: {
          d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z',
        },
      },
      { tag: 'polyline', attrs: { points: '14 2 14 8 20 8' } },
      { tag: 'line', attrs: { x1: '16', y1: '13', x2: '8', y2: '13' } },
      { tag: 'line', attrs: { x1: '16', y1: '17', x2: '8', y2: '17' } },
      { tag: 'polyline', attrs: { points: '10 9 9 9 8 9' } },
    ],
    { width: 20, height: 20, stroke: 'currentColor', strokeWidth: '2' }
  );

  const label = document.createElement('span');
  label.textContent = 'Click an element to extract its text';

  const hint = document.createElement('span');
  hint.style.cssText = 'opacity: 0.7; margin-left: 8px; font-size: 12px;';
  hint.textContent = 'ESC to cancel';

  row.appendChild(icon);
  row.appendChild(label);
  row.appendChild(hint);
  instructions.appendChild(row);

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

function handleMouseMove(e: MouseEvent): void {
  if (!isPickerActive || !highlight) return;

  const element = getElementFromPoint(e.clientX, e.clientY);
  if (!element || element === highlightedElement) return;

  highlightedElement = element as HTMLElement;
  updateHighlight(highlightedElement);
}

function getElementFromPoint(x: number, y: number): Element | null {
  const originalDisplays: Array<[HTMLElement, string]> = [];

  [overlay, instructions, highlight].forEach((el) => {
    if (el) {
      originalDisplays.push([el, el.style.display]);
      el.style.display = 'none';
    }
  });

  const element = document.elementFromPoint(x, y);

  originalDisplays.forEach(([el, display]) => {
    el.style.display = display;
  });

  return element;
}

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

function handleClick(e: MouseEvent): void {
  if (!isPickerActive) return;

  e.preventDefault();
  e.stopPropagation();

  if (!highlightedElement) {
    cleanupPicker();
    return;
  }

  extractElement(highlightedElement);
}

function handleKeyDown(e: KeyboardEvent): void {
  if (!isPickerActive) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    cleanupPicker();
  }
}

function extractElement(element: HTMLElement): void {
  try {
    const textContent = getTextContent(element);
    if (!textContent || textContent.trim().length === 0) {
      cleanupPicker();
      return;
    }

    const extraction: ExtractionResult = {
      success: true,
      title: document.title || 'Element Extract',
      content: textContent,
      url: window.location.href,
      metadata: {
        elementTag: element.tagName.toLowerCase(),
        elementClass: typeof element.className === 'string' ? element.className : '',
        elementId: element.id,
        url: window.location.href,
        extractionMode: 'element-picker',
        wordCount: textContent.split(/\s+/).filter((w) => w.length > 0).length,
        charCount: textContent.length,
      },
    };

    void chrome.runtime.sendMessage({
      action: 'elementPicked',
      extraction,
    });

    cleanupPicker();
  } catch (error) {
    console.error('[ElementPicker] Extraction failed:', error);
    cleanupPicker();
  }
}

export const elementPicker = {
  init: initElementPicker,
  cleanup: cleanupPicker,
  isActive: () => isPickerActive,
};
