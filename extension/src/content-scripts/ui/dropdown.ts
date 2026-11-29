// Dropdown menu component for notebook selection (pure DOM / textContent - ZERO innerHTML XSS)

import { stateManager } from '../utils/state';
import { createSvgIcon } from '../../lib/security';
import type { Notebook } from '../../types';

export interface DropdownOptions {
  onCreateNew: (title?: string) => Promise<void>;
  onSelectExisting: (notebookId: string) => Promise<void>;
}

export class NotebookDropdown {
  private element: HTMLDivElement;
  private initialView: HTMLDivElement;
  private notebookListView: HTMLDivElement;
  private notebooksContainer: HTMLDivElement;
  private searchInput: HTMLInputElement;
  private notebooks: Notebook[] = [];
  private searchQuery: string = '';
  private options: DropdownOptions;
  private unsubscribe: () => void;
  private handleDocumentClick: (e: MouseEvent) => void;

  constructor(options: DropdownOptions) {
    this.options = options;

    const built = this.createElement();
    this.element = built.dropdown;
    this.initialView = built.initialView;
    this.notebookListView = built.notebookListView;
    this.notebooksContainer = built.notebooksContainer;
    this.searchInput = built.searchInput;

    this.handleDocumentClick = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !this.element.contains(target) &&
        !document.getElementById('notebooklm-inject-button')?.contains(target)
      ) {
        this.close();
      }
    };
    document.addEventListener('click', this.handleDocumentClick);

    this.unsubscribe = stateManager.subscribe('dropdownView', (view) => {
      this.updateView(view);
    });
  }

  private createElement(): {
    dropdown: HTMLDivElement;
    initialView: HTMLDivElement;
    notebookListView: HTMLDivElement;
    notebooksContainer: HTMLDivElement;
    searchInput: HTMLInputElement;
  } {
    const dropdown = document.createElement('div');
    dropdown.className = 'nblm-dropdown';
    dropdown.style.display = 'none';

    // Initial view
    const initialView = document.createElement('div');
    initialView.className = 'nblm-dropdown-initial';

    const createOption = document.createElement('div');
    createOption.className = 'nblm-dropdown-option';
    createOption.dataset.action = 'create-new';
    createOption.appendChild(
      createSvgIcon(
        [{ attrs: { d: 'M19 13H13V19H11V13H5V11H11V5H13V11H19V13Z', fill: 'currentColor' } }],
        { width: 16, height: 16 }
      )
    );
    const createLabel = document.createElement('span');
    createLabel.textContent = 'Create New Notebook';
    createOption.appendChild(createLabel);
    createOption.addEventListener('click', () => {
      void this.handleCreateNew();
    });

    const divider = document.createElement('div');
    divider.className = 'nblm-dropdown-divider';

    const existingOption = document.createElement('div');
    existingOption.className = 'nblm-dropdown-option';
    existingOption.dataset.action = 'use-existing';
    existingOption.appendChild(
      createSvgIcon(
        [
          {
            attrs: {
              d: 'M19 3H5C3.89 3 3 3.89 3 5V19C3 20.1 3.9 21 5 21H19C20.1 21 21 20.1 21 19V5C21 3.89 20.1 3 19 3ZM19 19H5V5H19V19Z',
              fill: 'currentColor',
            },
          },
        ],
        { width: 16, height: 16 }
      )
    );
    const existingLabel = document.createElement('span');
    existingLabel.textContent = 'Use Existing Notebook';
    existingOption.appendChild(existingLabel);
    existingOption.addEventListener('click', () => {
      void this.handleUseExisting();
    });

    initialView.appendChild(createOption);
    initialView.appendChild(divider);
    initialView.appendChild(existingOption);

    // Notebook list view
    const notebookListView = document.createElement('div');
    notebookListView.className = 'nblm-dropdown-list';
    notebookListView.style.display = 'none';

    const header = document.createElement('div');
    header.className = 'nblm-dropdown-header';

    const backButton = document.createElement('button');
    backButton.type = 'button';
    backButton.className = 'nblm-dropdown-back';
    backButton.dataset.action = 'back';
    backButton.appendChild(
      createSvgIcon(
        [
          {
            attrs: {
              d: 'M20 11H7.83L13.42 5.41L12 4L4 12L12 20L13.41 18.59L7.83 13H20V11Z',
              fill: 'currentColor',
            },
          },
        ],
        { width: 16, height: 16 }
      )
    );
    backButton.addEventListener('click', () => this.handleBack());

    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'nblm-dropdown-search';
    searchInput.placeholder = 'Search notebooks...';
    searchInput.addEventListener('input', (e) => {
      this.handleSearch((e.target as HTMLInputElement).value);
    });

    header.appendChild(backButton);
    header.appendChild(searchInput);

    const notebooksContainer = document.createElement('div');
    notebooksContainer.className = 'nblm-dropdown-notebooks';

    notebookListView.appendChild(header);
    notebookListView.appendChild(notebooksContainer);

    dropdown.appendChild(initialView);
    dropdown.appendChild(notebookListView);

    return {
      dropdown,
      initialView,
      notebookListView,
      notebooksContainer,
      searchInput,
    };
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
    try {
      const response = (await chrome.runtime.sendMessage({
        action: 'listNotebooks',
      })) as { success?: boolean; notebooks?: Notebook[] };
      if (response?.success && Array.isArray(response.notebooks)) {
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
    this.searchInput.value = '';
  }

  private handleSearch(query: string): void {
    this.searchQuery = query.toLowerCase();
    this.renderNotebooks();
  }

  /**
   * Populate notebook list programmatically (pure textContent/DOM APIs, safe against XSS).
   */
  setNotebooksForRender(notebooks: Notebook[], query = ''): void {
    this.notebooks = notebooks;
    this.searchQuery = query.toLowerCase();
    this.renderNotebooks();
  }

  private renderNotebooks(): void {
    const container = this.notebooksContainer;
    container.replaceChildren();

    const filtered = this.searchQuery
      ? this.notebooks.filter(
          (nb) =>
            nb.title.toLowerCase().includes(this.searchQuery) ||
            nb.emoji.includes(this.searchQuery)
        )
      : this.notebooks;

    if (filtered.length === 0) {
      const emptyBox = document.createElement('div');
      emptyBox.className = 'nblm-dropdown-empty';

      const emptyText = document.createElement('p');
      emptyText.textContent = 'No notebooks found';
      emptyBox.appendChild(emptyText);

      if (this.searchQuery) {
        const createBtn = document.createElement('button');
        createBtn.type = 'button';
        createBtn.className = 'nblm-dropdown-create';
        createBtn.textContent = `Create "${this.searchQuery}"`;
        const queryToCreate = this.searchQuery;
        createBtn.addEventListener('click', () => {
          void this.handleCreateWithTitle(queryToCreate);
        });
        emptyBox.appendChild(createBtn);
      }

      container.appendChild(emptyBox);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const nb of filtered) {
      const row = document.createElement('div');
      row.className = 'nblm-dropdown-notebook';
      row.dataset.notebookId = nb.id;

      const emojiSpan = document.createElement('span');
      emojiSpan.className = 'nblm-notebook-emoji';
      emojiSpan.textContent = nb.emoji;

      const titleSpan = document.createElement('span');
      titleSpan.className = 'nblm-notebook-title';
      titleSpan.textContent = nb.title;

      row.appendChild(emojiSpan);
      row.appendChild(titleSpan);

      if (nb.sourceCount !== undefined) {
        const countSpan = document.createElement('span');
        countSpan.className = 'nblm-notebook-count';
        countSpan.textContent = String(nb.sourceCount);
        row.appendChild(countSpan);
      }

      const notebookId = nb.id;
      row.addEventListener('click', () => {
        void this.handleSelectNotebook(notebookId);
      });

      fragment.appendChild(row);
    }

    container.appendChild(fragment);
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

  open(): void {
    this.element.style.display = 'block';
    stateManager.set('dropdownOpen', true);
    stateManager.set('dropdownView', 'initial');
  }

  close(): void {
    this.element.style.display = 'none';
    stateManager.set('dropdownOpen', false);
    stateManager.set('dropdownView', 'initial');
    this.searchQuery = '';
  }

  toggle(): void {
    if (stateManager.get('dropdownOpen')) {
      this.close();
    } else {
      this.open();
    }
  }

  getElement(): HTMLDivElement {
    return this.element;
  }

  destroy(): void {
    document.removeEventListener('click', this.handleDocumentClick);
    this.unsubscribe();
    this.element.remove();
  }
}
