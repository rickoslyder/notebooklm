// NotebookLM button component (pure DOM / createElementNS - ZERO innerHTML, full cleanup)

import { stateManager, type ButtonState } from '../utils/state';
import { createSvgIcon } from '../../lib/security';

export interface ButtonOptions {
  className?: string;
  onClick: () => void;
}

export class NotebookLMButton {
  private element: HTMLButtonElement;
  private iconContainer: HTMLElement;
  private textContainer: HTMLElement;
  private unsubscribe: () => void;
  private resetTimer: ReturnType<typeof setTimeout> | null = null;
  private shakeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ButtonOptions) {
    const built = this.createElement(options);
    this.element = built.button;
    this.iconContainer = built.iconContainer;
    this.textContainer = built.textContainer;

    this.unsubscribe = stateManager.subscribe('buttonState', (state) => {
      this.updateState(state);
    });
  }

  private createElement(options: ButtonOptions): {
    button: HTMLButtonElement;
    iconContainer: HTMLDivElement;
    textContainer: HTMLDivElement;
  } {
    const button = document.createElement('button');
    button.id = 'notebooklm-inject-button';
    button.className = options.className || 'nblm-button';
    button.setAttribute('aria-label', 'Add to NotebookLM');
    button.type = 'button';

    const content = document.createElement('div');
    content.className = 'nblm-button-content';

    const iconContainer = document.createElement('div');
    iconContainer.className = 'nblm-button-icon';
    iconContainer.appendChild(this.buildNotebookLMIcon());

    const textContainer = document.createElement('div');
    textContainer.className = 'nblm-button-text';

    content.appendChild(iconContainer);
    content.appendChild(textContainer);
    button.appendChild(content);

    button.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      options.onClick();
    });

    return { button, iconContainer, textContainer };
  }

  private buildNotebookLMIcon(): SVGSVGElement {
    return createSvgIcon([
      {
        attrs: {
          d: 'M19 3H5C3.89 3 3 3.89 3 5V19C3 20.1 3.9 21 5 21H19C20.1 21 21 20.1 21 19V5C21 3.89 20.1 3 19 3ZM19 19H5V5H19V19Z',
          fill: 'currentColor',
        },
      },
      { attrs: { d: 'M7 7H17V9H7V7Z', fill: 'currentColor' } },
      { attrs: { d: 'M7 11H17V13H7V11Z', fill: 'currentColor' } },
      { attrs: { d: 'M7 15H14V17H7V15Z', fill: 'currentColor' } },
    ]);
  }

  private buildSpinnerIcon(): SVGSVGElement {
    return createSvgIcon(
      [
        {
          attrs: {
            d: 'M12 2C6.47 2 2 6.47 2 12C2 17.53 6.47 22 12 22C17.53 22 22 17.53 22 12',
            stroke: 'currentColor',
            'stroke-width': '2',
            'stroke-linecap': 'round',
          },
        },
      ],
      { className: 'nblm-spinner' }
    );
  }

  private buildCheckIcon(): SVGSVGElement {
    return createSvgIcon([
      {
        attrs: {
          d: 'M9 16.17L4.83 12L3.41 13.41L9 19L21 7L19.59 5.59L9 16.17Z',
          fill: 'currentColor',
        },
      },
    ]);
  }

  private buildErrorIcon(): SVGSVGElement {
    return createSvgIcon([
      {
        attrs: {
          d: 'M12 2C6.48 2 2 6.48 2 12C2 17.52 6.48 22 12 22C17.52 22 22 17.52 22 12C22 6.48 17.52 2 12 2ZM13 17H11V15H13V17ZM13 13H11V7H13V13Z',
          fill: 'currentColor',
        },
      },
    ]);
  }

  private replaceIcon(svg: SVGSVGElement): void {
    this.iconContainer.replaceChildren(svg);
  }

  private clearPendingTimers(): void {
    if (this.resetTimer !== null) {
      clearTimeout(this.resetTimer);
      this.resetTimer = null;
    }
    if (this.shakeTimer !== null) {
      clearTimeout(this.shakeTimer);
      this.shakeTimer = null;
    }
  }

  private updateState(state: ButtonState): void {
    this.clearPendingTimers();

    switch (state) {
      case 'idle':
        this.replaceIcon(this.buildNotebookLMIcon());
        this.textContainer.textContent = '';
        this.element.disabled = false;
        this.element.style.opacity = '1';
        break;

      case 'loading':
        this.replaceIcon(this.buildSpinnerIcon());
        this.textContainer.textContent = '';
        this.element.disabled = true;
        this.element.style.opacity = '0.7';
        break;

      case 'success':
        this.replaceIcon(this.buildCheckIcon());
        this.textContainer.textContent = '';
        this.element.disabled = false;
        this.element.style.opacity = '1';

        this.resetTimer = setTimeout(() => {
          this.resetTimer = null;
          if (stateManager.get('buttonState') === 'success') {
            stateManager.set('buttonState', 'idle');
          }
        }, 2000);
        break;

      case 'error':
        this.replaceIcon(this.buildErrorIcon());
        this.textContainer.textContent = '';
        this.element.disabled = false;
        this.element.style.opacity = '1';

        this.shake();

        this.resetTimer = setTimeout(() => {
          this.resetTimer = null;
          if (stateManager.get('buttonState') === 'error') {
            stateManager.set('buttonState', 'idle');
          }
        }, 3000);
        break;
    }
  }

  private shake(): void {
    this.element.style.animation = 'nblm-shake 0.5s';
    this.shakeTimer = setTimeout(() => {
      this.shakeTimer = null;
      this.element.style.animation = '';
    }, 500);
  }

  getElement(): HTMLButtonElement {
    return this.element;
  }

  setClassName(className: string): void {
    this.element.className = `nblm-button ${className}`;
  }

  destroy(): void {
    this.clearPendingTimers();
    this.unsubscribe();
    this.element.remove();
  }
}
