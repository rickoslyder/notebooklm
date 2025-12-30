// Base platform interface for content script button injection

export interface PlatformSelectors {
  UI_TARGET_ELEMENT: string;
  FALLBACK_ELEMENT?: string;
  [key: string]: string | undefined;
}

export interface PlatformConfig {
  name: string;
  hostnames: string[];
  selectors: PlatformSelectors;
  scrapeContent: () => Promise<ScrapedContent | null>;
  injectUI: (onImport: ImportCallback) => void;
  cleanup?: () => void;
}

export interface ScrapedContent {
  type: 'conversation' | 'video' | 'text';
  title: string;
  content: string;
  url: string;
  metadata?: Record<string, any>;
  // For importing multiple sources (e.g., YouTube search results)
  sources?: Array<{ type: 'URL' | 'TEXT' | 'YOUTUBE'; url: string; title: string }>;
}

export type ImportCallback = (content: ScrapedContent, notebookId: string, createNew: boolean, newTitle?: string) => Promise<void>;

export abstract class BasePlatform implements PlatformConfig {
  abstract name: string;
  abstract hostnames: string[];
  abstract selectors: PlatformSelectors;

  protected observer: MutationObserver | null = null;
  protected portal: HTMLElement | null = null;
  protected button: HTMLElement | null = null;

  abstract scrapeContent(): Promise<ScrapedContent | null>;
  abstract injectUI(onImport: ImportCallback): void;

  /**
   * Check if current page matches this platform
   */
  matches(): boolean {
    const hostname = window.location.hostname;
    return this.hostnames.some(h => hostname.includes(h));
  }

  /**
   * Clean up observers and DOM elements
   */
  cleanup(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.portal) {
      this.portal.remove();
      this.portal = null;
    }
    this.button = null;
  }

  /**
   * Get target element for button injection
   */
  protected getTargetElement(): HTMLElement | null {
    const target = document.querySelector<HTMLElement>(this.selectors.UI_TARGET_ELEMENT);
    if (target) return target;

    if (this.selectors.FALLBACK_ELEMENT) {
      return document.querySelector<HTMLElement>(this.selectors.FALLBACK_ELEMENT);
    }

    return null;
  }
}
