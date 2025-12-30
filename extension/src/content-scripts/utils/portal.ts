// Portal container manager for absolutely positioned UI elements

export interface PortalOptions {
  id: string;
  zIndex?: number;
}

export class PortalManager {
  private portal: HTMLElement | null = null;
  private options: PortalOptions;

  constructor(options: PortalOptions) {
    this.options = {
      zIndex: 9999,
      ...options,
    };
  }

  /**
   * Create or get existing portal container
   */
  getPortal(): HTMLElement {
    if (this.portal && document.body.contains(this.portal)) {
      return this.portal;
    }

    // Create new portal
    this.portal = document.createElement('div');
    this.portal.id = this.options.id;
    this.portal.style.position = 'absolute';
    this.portal.style.zIndex = String(this.options.zIndex);
    this.portal.style.pointerEvents = 'auto';

    document.body.appendChild(this.portal);

    return this.portal;
  }

  /**
   * Update portal position based on target element
   */
  updatePosition(
    targetElement: HTMLElement,
    position: 'left' | 'right' | 'top' | 'bottom' = 'left',
    offset: { x: number; y: number } = { x: -8, y: 0 }
  ): void {
    const portal = this.getPortal();
    const rect = targetElement.getBoundingClientRect();

    portal.style.top = `${rect.top + window.scrollY + offset.y}px`;
    portal.style.left = `${rect.left + window.scrollX + offset.x}px`;

    // Apply transform based on position
    switch (position) {
      case 'left':
        portal.style.transform = `translateX(calc(-100% - 8px))`;
        break;
      case 'right':
        portal.style.transform = 'translateX(0)';
        break;
      case 'top':
        portal.style.transform = 'translateY(calc(-100% - 8px))';
        break;
      case 'bottom':
        portal.style.transform = 'translateY(0)';
        break;
    }

    portal.style.display = 'block';
  }

  /**
   * Hide portal
   */
  hide(): void {
    if (this.portal) {
      this.portal.style.display = 'none';
    }
  }

  /**
   * Show portal
   */
  show(): void {
    if (this.portal) {
      this.portal.style.display = 'block';
    }
  }

  /**
   * Remove portal from DOM
   */
  destroy(): void {
    if (this.portal) {
      this.portal.remove();
      this.portal = null;
    }
  }

  /**
   * Get portal element
   */
  getElement(): HTMLElement | null {
    return this.portal;
  }
}
