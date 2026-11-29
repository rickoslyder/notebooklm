// NotebookLM Content Script - Flashcard Export Functionality (origin-validated postMessage)

import {
  processFlashcardData,
  downloadFile,
  copyToClipboard,
} from '../lib/flashcards';

let currentFlashcardData: string | null = null;
let buttonsInjected = false;
let stylesInjected = false;

function ensureToastStyles(): void {
  if (stylesInjected || !document.head) return;
  stylesInjected = true;

  const style = document.createElement('style');
  style.textContent = `
    @keyframes slideIn {
      from { transform: translateX(100%); opacity: 0; }
      to { transform: translateX(0); opacity: 1; }
    }
    @keyframes slideOut {
      from { transform: translateX(0); opacity: 1; }
      to { transform: translateX(100%); opacity: 0; }
    }
  `;
  document.head.appendChild(style);
}

export function initializeFlashcardExport(): void {
  ensureToastStyles();

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node instanceof HTMLElement) {
          if (node.matches && node.matches('artifact-viewer.ng-star-inserted')) {
            handleArtifactViewer(node);
          }

          const viewers = node.querySelectorAll?.('artifact-viewer.ng-star-inserted');
          if (viewers && viewers.length > 0) {
            handleArtifactViewer(viewers[0] as HTMLElement);
          }
        }
      }
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
  });

  // Only accept flashcard data from NotebookLM's own origin
  window.addEventListener('message', (event: MessageEvent) => {
    if (event.origin !== 'https://notebooklm.google.com') {
      return;
    }
    const payload = event.data as { type?: unknown; data?: unknown } | null;
    if (
      payload &&
      typeof payload === 'object' &&
      payload.type === 'NOTEBOOKLM_FLASHCARD_DATA' &&
      typeof payload.data === 'string'
    ) {
      currentFlashcardData = payload.data;

      const viewer = document.querySelector('artifact-viewer.ng-star-inserted');
      if (viewer && !buttonsInjected) {
        handleArtifactViewer(viewer as HTMLElement);
      }
    }
  });
}

function handleArtifactViewer(viewer: HTMLElement): void {
  const footer = viewer.querySelector('.artifact-footer');
  if (!footer || buttonsInjected) {
    return;
  }

  if (!currentFlashcardData) {
    setTimeout(() => {
      if (currentFlashcardData && !buttonsInjected && footer.isConnected) {
        injectButtons(footer as HTMLElement);
      }
    }, 1000);
  } else {
    injectButtons(footer as HTMLElement);
  }
}

function injectButtons(footer: HTMLElement): void {
  if (!currentFlashcardData) return;

  const processed = processFlashcardData(currentFlashcardData);
  if (processed.flashcards.length === 0 && processed.quizQuestions.length === 0) {
    return;
  }

  const container = document.createElement('div');
  container.className = 'notebooklm-export-buttons';
  container.style.display = 'flex';
  container.style.gap = '10px';
  container.style.marginRight = '10px';

  const csvButton = createMaterialButton('Download CSV', 'save_alt');
  csvButton.addEventListener('click', () => {
    downloadFile(processed.ankiCSV, 'notebooklm-flashcards.csv', 'text/csv');
    showToast('Downloaded flashcards.csv for Anki!', 'success');
  });
  container.appendChild(csvButton);

  const jsonButton = createMaterialButton('Copy JSON', 'content_copy');
  jsonButton.addEventListener('click', async () => {
    const success = await copyToClipboard(processed.rawJSON);
    if (success) {
      showToast('JSON copied to clipboard!', 'success');
    } else {
      showToast('Failed to copy JSON', 'error');
    }
  });
  container.appendChild(jsonButton);

  const textButton = createMaterialButton('Export Text', 'description');
  textButton.addEventListener('click', () => {
    downloadFile(processed.plainText, 'notebooklm-flashcards.txt', 'text/plain');
    showToast('Downloaded flashcards.txt!', 'success');
  });
  container.appendChild(textButton);

  footer.insertBefore(container, footer.firstChild);
  buttonsInjected = true;
}

function createMaterialButton(label: string, icon: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mdc-button mat-mdc-button-base mdc-button--outlined';
  button.style.padding = '0px 20px';
  button.style.borderColor = '#37383B';
  button.style.color = '#ffffff';
  button.style.display = 'flex';
  button.style.alignItems = 'center';
  button.style.gap = '6px';
  button.style.fontSize = '14px';
  button.style.fontWeight = '500';
  button.style.height = '36px';
  button.style.cursor = 'pointer';
  button.style.transition = 'all 0.2s ease';

  const iconElement = document.createElement('span');
  iconElement.className = 'material-icons';
  iconElement.style.fontSize = '18px';
  iconElement.textContent = icon;

  const labelElement = document.createElement('span');
  labelElement.textContent = label;

  button.appendChild(iconElement);
  button.appendChild(labelElement);

  button.addEventListener('mouseenter', () => {
    button.style.backgroundColor = 'rgba(255, 255, 255, 0.1)';
  });
  button.addEventListener('mouseleave', () => {
    button.style.backgroundColor = 'transparent';
  });

  return button;
}

function showToast(message: string, type: 'success' | 'error' = 'success'): void {
  const toast = document.createElement('div');
  toast.textContent = message;
  toast.style.position = 'fixed';
  toast.style.bottom = '20px';
  toast.style.right = '20px';
  toast.style.padding = '12px 20px';
  toast.style.borderRadius = '8px';
  toast.style.backgroundColor = type === 'success' ? '#4CAF50' : '#f44336';
  toast.style.color = 'white';
  toast.style.fontSize = '14px';
  toast.style.fontWeight = '500';
  toast.style.zIndex = '999999';
  toast.style.boxShadow = '0 4px 12px rgba(0, 0, 0, 0.3)';
  toast.style.animation = 'slideIn 0.3s ease';

  document.body.appendChild(toast);

  setTimeout(() => {
    toast.style.animation = 'slideOut 0.3s ease';
    setTimeout(() => {
      toast.remove();
    }, 300);
  }, 3000);
}
