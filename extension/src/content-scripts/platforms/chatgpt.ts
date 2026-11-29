// ChatGPT platform integration

import { BasePlatform, type ScrapedContent, type ImportCallback } from './base';
import { PortalManager } from '../utils/portal';
import { DOMObserver } from '../utils/observer';
import { stateManager } from '../utils/state';
import { NotebookLMButton } from '../ui/button';
import { NotebookDropdown } from '../ui/dropdown';
import { detectAndParse } from '../../lib/parsers';

export class ChatGPTPlatform extends BasePlatform {
  name = 'ChatGPT';
  hostnames = ['chat.openai.com', 'chatgpt.com'];
  selectors = {
    UI_TARGET_ELEMENT: '#conversation-header-actions',
    FALLBACK_ELEMENT: 'header nav',
  };

  private portalManager: PortalManager | null = null;
  private domObserver: DOMObserver | null = null;
  private dropdown: NotebookDropdown | null = null;

  async scrapeContent(): Promise<ScrapedContent | null> {
    try {
      const result = detectAndParse(window.location.href, document);

      if (!result || !result.content) {
        return null;
      }

      return {
        type: 'conversation',
        title: document.title || 'ChatGPT Conversation',
        content: result.content,
        url: window.location.href,
        metadata: {
          platform: 'ChatGPT',
          parser: result.parser.name,
        },
      };
    } catch (error) {
      console.error('[ChatGPT] Failed to scrape conversation:', error);
      return null;
    }
  }

  injectUI(onImport: ImportCallback): void {
    this.portalManager = new PortalManager({
      id: 'notebooklm-chatgpt-portal',
      zIndex: 9999,
    });

    const updateUI = () => {
      const targetElement = this.getTargetElement();

      if (!targetElement) {
        this.portalManager?.hide();
        return;
      }

      // Create button if it doesn't exist
      if (!this.button) {
        this.buttonComponent = new NotebookLMButton({
          className: 'btn relative btn-ghost text-token-text-primary',
          onClick: () => this.handleButtonClick(),
        });
        this.button = this.buttonComponent.getElement();

        // Create dropdown
        this.dropdown = new NotebookDropdown({
          onCreateNew: async (title) => {
            const content = await this.scrapeContent();
            if (!content) {
              throw new Error('No conversation found');
            }
            await onImport(content, '', true, title);
          },
          onSelectExisting: async (notebookId) => {
            const content = await this.scrapeContent();
            if (!content) {
              throw new Error('No conversation found');
            }
            await onImport(content, notebookId, false);
          },
        });

        if (this.portalManager) {
          const portal = this.portalManager.getPortal();
          portal.appendChild(this.button);
          portal.appendChild(this.dropdown.getElement());
          portal.style.position = 'relative';  // For dropdown positioning
        }
      }

      // Update button position
      this.portalManager?.updatePosition(targetElement, 'left', { x: -8, y: 0 });
    };

    // Set up observer
    this.domObserver = new DOMObserver(updateUI, {
      debounce: 100,
    });
    this.domObserver.observe();
  }

  private async handleButtonClick(): Promise<void> {
    // Check if we can scrape content
    const content = await this.scrapeContent();

    if (!content) {
      // Show error
      stateManager.set('buttonState', 'error');
      stateManager.set('errorMessage', 'No conversation found');
      return;
    }

    // Toggle dropdown
    this.dropdown?.toggle();
  }

  cleanup(): void {
    super.cleanup();
    this.domObserver?.disconnect();
    this.domObserver = null;
    this.portalManager?.destroy();
    this.portalManager = null;
    this.dropdown?.destroy();
    this.dropdown = null;
  }
}
