// NotebookLM Content Script - Flashcard Export Functionality
//
// This script watches for flashcard/quiz viewers in NotebookLM and injects
// export buttons to download flashcards in various formats

import {
  processFlashcardData,
  downloadFile,
  copyToClipboard,
} from '../lib/flashcards';

// Track current flashcard data
let currentFlashcardData: string | null = null;
let buttonsInjected = false;

/**
 * Initialize flashcard export functionality
 */
export function initializeFlashcardExport(): void {
  console.log('[NotebookLM] Initializing flashcard export');

  // Watch for flashcard/quiz viewer to appear
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node instanceof HTMLElement) {
          // Look for artifact-viewer element (NotebookLM's flashcard/quiz UI)
          if (
            node.matches &&
            node.matches('artifact-viewer.ng-star-inserted')
          ) {
            console.log('[NotebookLM] Detected artifact viewer');
            handleArtifactViewer(node);
          }

          // Also check children
          const viewers = node.querySelectorAll?.(
            'artifact-viewer.ng-star-inserted'
          );
          if (viewers && viewers.length > 0) {
            console.log('[NotebookLM] Detected artifact viewer in children');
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

  // Listen for flashcard data from background script
  window.addEventListener('message', (event) => {
    if (event.data.type === 'NOTEBOOKLM_FLASHCARD_DATA') {
      console.log('[NotebookLM] Received flashcard data from iframe');
      currentFlashcardData = event.data.data;

      // If viewer is already present, inject buttons
      const viewer = document.querySelector('artifact-viewer.ng-star-inserted');
      if (viewer && !buttonsInjected) {
        handleArtifactViewer(viewer as HTMLElement);
      }
    }
  });

  console.log('[NotebookLM] Flashcard export initialized');
}

/**
 * Handle artifact viewer appearance
 */
function handleArtifactViewer(viewer: HTMLElement): void {
  // Find the footer where we'll inject buttons
  const footer = viewer.querySelector('.artifact-footer');

  if (!footer) {
    console.log('[NotebookLM] No footer found in artifact viewer');
    return;
  }

  // Don't inject twice
  if (buttonsInjected) {
    console.log('[NotebookLM] Buttons already injected');
    return;
  }

  // Wait a bit for flashcard data to arrive (if not already present)
  if (!currentFlashcardData) {
    console.log('[NotebookLM] Waiting for flashcard data...');
    setTimeout(() => {
      if (currentFlashcardData) {
        injectButtons(footer as HTMLElement);
      } else {
        console.log('[NotebookLM] No flashcard data received yet');
      }
    }, 1000);
  } else {
    injectButtons(footer as HTMLElement);
  }
}

/**
 * Inject export buttons into the artifact footer
 */
function injectButtons(footer: HTMLElement): void {
  if (!currentFlashcardData) {
    console.warn('[NotebookLM] No flashcard data available for export');
    return;
  }

  console.log('[NotebookLM] Injecting export buttons');

  // Process the flashcard data
  const processed = processFlashcardData(currentFlashcardData);

  if (
    processed.flashcards.length === 0 &&
    processed.quizQuestions.length === 0
  ) {
    console.warn('[NotebookLM] No flashcards or quiz questions found in data');
    return;
  }

  // Create button container
  const container = document.createElement('div');
  container.className = 'notebooklm-export-buttons';
  container.style.display = 'flex';
  container.style.gap = '10px';
  container.style.marginRight = '10px';

  // CSV Download Button
  const csvButton = createMaterialButton('Download CSV', 'save_alt');
  csvButton.addEventListener('click', () => {
    downloadFile(
      processed.ankiCSV,
      'notebooklm-flashcards.csv',
      'text/csv'
    );
    showToast('Downloaded flashcards.csv for Anki!', 'success');
  });
  container.appendChild(csvButton);

  // JSON Copy Button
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

  // Plain Text Export Button
  const textButton = createMaterialButton('Export Text', 'description');
  textButton.addEventListener('click', () => {
    downloadFile(
      processed.plainText,
      'notebooklm-flashcards.txt',
      'text/plain'
    );
    showToast('Downloaded flashcards.txt!', 'success');
  });
  container.appendChild(textButton);

  // Insert buttons into footer (before other buttons)
  footer.insertBefore(container, footer.firstChild);

  buttonsInjected = true;
  console.log('[NotebookLM] Export buttons injected successfully');
}

/**
 * Create a Material Design styled button matching NotebookLM's UI
 */
function createMaterialButton(label: string, icon: string): HTMLButtonElement {
  const button = document.createElement('button');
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

  // Icon
  const iconElement = document.createElement('span');
  iconElement.className = 'material-icons';
  iconElement.style.fontSize = '18px';
  iconElement.textContent = icon;

  // Label
  const labelElement = document.createElement('span');
  labelElement.textContent = label;

  button.appendChild(iconElement);
  button.appendChild(labelElement);

  // Hover effects
  button.addEventListener('mouseenter', () => {
    button.style.backgroundColor = 'rgba(255, 255, 255, 0.1)';
  });
  button.addEventListener('mouseleave', () => {
    button.style.backgroundColor = 'transparent';
  });

  return button;
}

/**
 * Show a toast notification
 */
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

  // Remove after 3 seconds
  setTimeout(() => {
    toast.style.animation = 'slideOut 0.3s ease';
    setTimeout(() => {
      document.body.removeChild(toast);
    }, 300);
  }, 3000);
}

// Add CSS animations for toast
const style = document.createElement('style');
style.textContent = `
  @keyframes slideIn {
    from {
      transform: translateX(100%);
      opacity: 0;
    }
    to {
      transform: translateX(0);
      opacity: 1;
    }
  }

  @keyframes slideOut {
    from {
      transform: translateX(0);
      opacity: 1;
    }
    to {
      transform: translateX(100%);
      opacity: 0;
    }
  }
`;
document.head.appendChild(style);
