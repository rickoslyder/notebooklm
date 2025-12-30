// MutationObserver wrapper for watching DOM changes

export interface ObserverOptions {
  childList?: boolean;
  subtree?: boolean;
  attributes?: boolean;
  attributeFilter?: string[];
  debounce?: number;
}

export class DOMObserver {
  private observer: MutationObserver | null = null;
  private callback: () => void;
  private options: MutationObserverInit;
  private debounceTimeout: number | null = null;
  private debounceDelay: number;

  constructor(callback: () => void, options: ObserverOptions = {}) {
    this.callback = callback;
    this.debounceDelay = options.debounce || 0;

    this.options = {
      childList: options.childList !== false,
      subtree: options.subtree !== false,
      attributes: options.attributes || false,
      attributeFilter: options.attributeFilter,
    };
  }

  /**
   * Start observing the target element
   */
  observe(target: HTMLElement = document.body): void {
    if (this.observer) {
      this.disconnect();
    }

    const wrappedCallback = () => {
      if (this.debounceDelay > 0) {
        if (this.debounceTimeout) {
          window.clearTimeout(this.debounceTimeout);
        }
        this.debounceTimeout = window.setTimeout(() => {
          this.callback();
        }, this.debounceDelay);
      } else {
        this.callback();
      }
    };

    this.observer = new MutationObserver(wrappedCallback);
    this.observer.observe(target, this.options);

    // Call immediately on start
    this.callback();
  }

  /**
   * Stop observing
   */
  disconnect(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.debounceTimeout) {
      window.clearTimeout(this.debounceTimeout);
      this.debounceTimeout = null;
    }
  }

  /**
   * Check if observer is active
   */
  isObserving(): boolean {
    return this.observer !== null;
  }
}
