// Dropdown menu component for notebook selection

import { stateManager } from '../utils/state';
import type { Notebook } from '../../types';

export interface DropdownOptions {
  onCreateNew: (title?: string) => Promise<void>;
  onSelectExisting: (notebookId: string) => Promise<void>;
}

export class NotebookDropdown {
  private element: HTMLDivElement;
  private initialView: HTMLElement;
  private notebookListView: HTMLElement;
  private notebooks: Notebook[] = [];
  private searchQuery: string = '';
  private options: DropdownOptions;

  constructor(options: DropdownOptions) {
    this.options = options;
    this.element = this.createElement();
    this.initialView = this.element.querySelector('.nblm-dropdown-initial')!;
    this.notebookListView = this.element.querySelector('.nblm-dropdown-list')!;

    // Subscribe to dropdown state
    stateManager.subscribe('dropdownView', (view) => {
      this.updateView(view);
    });
  }

  private createElement(): HTMLDivElement {
    const dropdown = document.createElement('div');
    dropdown.className = 'nblm-dropdown';
    dropdown.style.display = 'none';

    dropdown.innerHTML = `
      <div class="nblm-dropdown-initial">
        <div class="nblm-dropdown-option" data-action="create-new">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
            <path d="M19 13H13V19H11V13H5V11H11V5H13V11H19V13Z" fill="currentColor"/>
          </svg>
          <span>Create New Notebook</span>
        </div>
        <div class="nblm-dropdown-divider"></div>
        <div class="nblm-dropdown-option" data-action="use-existing">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
            <path d="M19 3H5C3.89 3 3 3.89 3 5V19C3 20.1 3.9 21 5 21H19C20.1 21 21 20.1 21 19V5C21 3.89 20.1 3 19 3ZM19 19H5V5H19V19Z" fill="currentColor"/>
          </svg>
          <span>Use Existing Notebook</span>
        </div>
      </div>

      <div class="nblm-dropdown-list" style="display: none;">
        <div class="nblm-dropdown-header">
          <button class="nblm-dropdown-back" data-action="back">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path d="M20 11H7.83L13.42 5.41L12 4L4 12L12 20L13.41 18.59L7.83 13H20V11Z" fill="currentColor"/>
            </svg>
          </button>
          <input type="text" class="nblm-dropdown-search" placeholder="Search notebooks..." />
        </div>
        <div class="nblm-dropdown-notebooks">
          <!-- Notebook list will be populated here -->
        </div>
      </div>
    `;

    // Set up event listeners
    this.setupEventListeners(dropdown);

    return dropdown;
  }

  private setupEventListeners(dropdown: HTMLElement): void {
    // Initial view listeners
    const createNewButton = dropdown.querySelector('[data-action="create-new"]');
    const useExistingButton = dropdown.querySelector('[data-action="use-existing"]');
    const backButton = dropdown.querySelector('[data-action="back"]');
    const searchInput = dropdown.querySelector<HTMLInputElement>('.nblm-dropdown-search');

    createNewButton?.addEventListener('click', () => this.handleCreateNew());
    useExistingButton?.addEventListener('click', () => this.handleUseExisting());
    backButton?.addEventListener('click', () => this.handleBack());
    searchInput?.addEventListener('input', (e) => this.handleSearch((e.target as HTMLInputElement).value));

    // Close on outside click
    document.addEventListener('click', (e) => {
      if (!this.element.contains(e.target as Node) &&
          !document.getElementById('notebooklm-inject-button')?.contains(e.target as Node)) {
        this.close();
      }
    });
  }

  private async handleCreateNew(): Promise<void> {
    this.close();
    stateManager.set('buttonState', 'loading');

    try {
      await this.options.onCreateNew();
      stateManager.set('buttonState', 'success');
    } catch (error) {
      console.error('Failed to create notebook:', error);
      stateManager.set('buttonState', 'error');
      stateManager.set('errorMessage', 'Failed to create notebook');
    }
  }

  private async handleUseExisting(): Promise<void> {
    // Fetch notebooks
    try {
      const response = await chrome.runtime.sendMessage({ action: 'listNotebooks' });
      if (response.success) {
        this.notebooks = response.notebooks;
        stateManager.set('dropdownView', 'notebook-list');
        this.renderNotebooks();
      }
    } catch (error) {
      console.error('Failed to fetch notebooks:', error);
      stateManager.set('buttonState', 'error');
      stateManager.set('errorMessage', 'Failed to fetch notebooks');
    }
  }

  private handleBack(): void {
    stateManager.set('dropdownView', 'initial');
    this.searchQuery = '';
    const searchInput = this.element.querySelector<HTMLInputElement>('.nblm-dropdown-search');
    if (searchInput) searchInput.value = '';
  }

  private handleSearch(query: string): void {
    this.searchQuery = query.toLowerCase();
    this.renderNotebooks();
  }

  private renderNotebooks(): void {
    const container = this.element.querySelector('.nblm-dropdown-notebooks');
    if (!container) return;

    // Filter notebooks by search query
    const filtered = this.searchQuery
      ? this.notebooks.filter(nb =>
          nb.title.toLowerCase().includes(this.searchQuery) ||
          nb.emoji.includes(this.searchQuery)
        )
      : this.notebooks;

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="nblm-dropdown-empty">
          <p>No notebooks found</p>
          ${this.searchQuery ? `<button class="nblm-dropdown-create">Create "${this.searchQuery}"</button>` : ''}
        </div>
      `;

      // Add create button listener
      const createButton = container.querySelector('.nblm-dropdown-create');
      createButton?.addEventListener('click', () => this.handleCreateWithTitle(this.searchQuery));

      return;
    }

    container.innerHTML = filtered
      .map(
        (nb) => `
        <div class="nblm-dropdown-notebook" data-notebook-id="${nb.id}">
          <span class="nblm-notebook-emoji">${nb.emoji}</span>
          <span class="nblm-notebook-title">${this.escapeHtml(nb.title)}</span>
          ${nb.sourceCount !== undefined ? `<span class="nblm-notebook-count">${nb.sourceCount}</span>` : ''}
        </div>
      `
      )
      .join('');

    // Add click listeners to notebook items
    container.querySelectorAll('.nblm-dropdown-notebook').forEach((item) => {
      item.addEventListener('click', () => {
        const notebookId = item.getAttribute('data-notebook-id');
        if (notebookId) this.handleSelectNotebook(notebookId);
      });
    });
  }

  private async handleCreateWithTitle(title: string): Promise<void> {
    this.close();
    stateManager.set('buttonState', 'loading');

    try {
      await this.options.onCreateNew(title);
      stateManager.set('buttonState', 'success');
    } catch (error) {
      console.error('Failed to create notebook:', error);
      stateManager.set('buttonState', 'error');
      stateManager.set('errorMessage', 'Failed to create notebook');
    }
  }

  private async handleSelectNotebook(notebookId: string): Promise<void> {
    this.close();
    stateManager.set('buttonState', 'loading');

    try {
      await this.options.onSelectExisting(notebookId);
      stateManager.set('buttonState', 'success');
    } catch (error) {
      console.error('Failed to add to notebook:', error);
      stateManager.set('buttonState', 'error');
      stateManager.set('errorMessage', 'Failed to add to notebook');
    }
  }

  private updateView(view: 'initial' | 'notebook-list'): void {
    if (view === 'initial') {
      this.initialView.style.display = 'block';
      this.notebookListView.style.display = 'none';
    } else {
      this.initialView.style.display = 'none';
      this.notebookListView.style.display = 'block';
    }
  }

  private escapeHtml(text: string): string {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  /**
   * Open dropdown
   */
  open(): void {
    this.element.style.display = 'block';
    stateManager.set('dropdownOpen', true);
    stateManager.set('dropdownView', 'initial');
  }

  /**
   * Close dropdown
   */
  close(): void {
    this.element.style.display = 'none';
    stateManager.set('dropdownOpen', false);
    stateManager.set('dropdownView', 'initial');
    this.searchQuery = '';
  }

  /**
   * Toggle dropdown
   */
  toggle(): void {
    if (stateManager.get('dropdownOpen')) {
      this.close();
    } else {
      this.open();
    }
  }

  /**
   * Get dropdown element
   */
  getElement(): HTMLDivElement {
    return this.element;
  }

  /**
   * Destroy dropdown and clean up
   */
  destroy(): void {
    this.element.remove();
  }
}
