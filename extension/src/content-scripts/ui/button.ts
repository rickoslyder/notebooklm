// NotebookLM button component

import { stateManager, type ButtonState } from '../utils/state';

export interface ButtonOptions {
  className?: string;
  onClick: () => void;
}

export class NotebookLMButton {
  private element: HTMLButtonElement;
  private iconContainer: HTMLElement;
  private textContainer: HTMLElement;

  constructor(options: ButtonOptions) {
    this.element = this.createElement(options);
    this.iconContainer = this.element.querySelector('.nblm-button-icon')!;
    this.textContainer = this.element.querySelector('.nblm-button-text')!;

    // Subscribe to button state changes
    stateManager.subscribe('buttonState', (state) => {
      this.updateState(state);
    });
  }

  private createElement(options: ButtonOptions): HTMLButtonElement {
    const button = document.createElement('button');
    button.id = 'notebooklm-inject-button';
    button.className = options.className || 'nblm-button';
    button.setAttribute('aria-label', 'Add to NotebookLM');
    button.type = 'button';

    button.innerHTML = `
      <div class="nblm-button-content">
        <div class="nblm-button-icon">
          ${this.getNotebookLMIcon()}
        </div>
        <div class="nblm-button-text"></div>
      </div>
    `;

    button.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      options.onClick();
    });

    return button;
  }

  private getNotebookLMIcon(): string {
    return `
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M19 3H5C3.89 3 3 3.89 3 5V19C3 20.1 3.9 21 5 21H19C20.1 21 21 20.1 21 19V5C21 3.89 20.1 3 19 3ZM19 19H5V5H19V19Z" fill="currentColor"/>
        <path d="M7 7H17V9H7V7Z" fill="currentColor"/>
        <path d="M7 11H17V13H7V11Z" fill="currentColor"/>
        <path d="M7 15H14V17H7V15Z" fill="currentColor"/>
      </svg>
    `;
  }

  private getSpinnerIcon(): string {
    return `
      <svg class="nblm-spinner" width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M12 2C6.47 2 2 6.47 2 12C2 17.53 6.47 22 12 22C17.53 22 22 17.53 22 12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
      </svg>
    `;
  }

  private getCheckIcon(): string {
    return `
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M9 16.17L4.83 12L3.41 13.41L9 19L21 7L19.59 5.59L9 16.17Z" fill="currentColor"/>
      </svg>
    `;
  }

  private getErrorIcon(): string {
    return `
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M12 2C6.48 2 2 6.48 2 12C2 17.52 6.48 22 12 22C17.52 22 22 17.52 22 12C22 6.48 17.52 2 12 2ZM13 17H11V15H13V17ZM13 13H11V7H13V13Z" fill="currentColor"/>
      </svg>
    `;
  }

  private updateState(state: ButtonState): void {
    switch (state) {
      case 'idle':
        this.iconContainer.innerHTML = this.getNotebookLMIcon();
        this.textContainer.textContent = '';
        this.element.disabled = false;
        this.element.style.opacity = '1';
        break;

      case 'loading':
        this.iconContainer.innerHTML = this.getSpinnerIcon();
        this.textContainer.textContent = '';
        this.element.disabled = true;
        this.element.style.opacity = '0.7';
        break;

      case 'success':
        this.iconContainer.innerHTML = this.getCheckIcon();
        this.textContainer.textContent = '';
        this.element.disabled = false;
        this.element.style.opacity = '1';

        // Reset to idle after 2 seconds
        setTimeout(() => {
          if (stateManager.get('buttonState') === 'success') {
            stateManager.set('buttonState', 'idle');
          }
        }, 2000);
        break;

      case 'error':
        this.iconContainer.innerHTML = this.getErrorIcon();
        this.textContainer.textContent = '';
        this.element.disabled = false;
        this.element.style.opacity = '1';

        // Shake animation
        this.shake();

        // Reset to idle after 3 seconds
        setTimeout(() => {
          if (stateManager.get('buttonState') === 'error') {
            stateManager.set('buttonState', 'idle');
          }
        }, 3000);
        break;
    }
  }

  private shake(): void {
    this.element.style.animation = 'nblm-shake 0.5s';
    setTimeout(() => {
      this.element.style.animation = '';
    }, 500);
  }

  /**
   * Get button element
   */
  getElement(): HTMLButtonElement {
    return this.element;
  }

  /**
   * Set custom CSS classes
   */
  setClassName(className: string): void {
    // Keep nblm-button class and add custom class
    this.element.className = `nblm-button ${className}`;
  }

  /**
   * Destroy button and clean up
   */
  destroy(): void {
    this.element.remove();
  }
}
