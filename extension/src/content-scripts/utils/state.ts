// UI state management for content script (strictly typed, ZERO any)

export type ButtonState = 'idle' | 'loading' | 'success' | 'error';

export interface UIState {
  buttonState: ButtonState;
  dropdownOpen: boolean;
  dropdownView: 'initial' | 'notebook-list';
  selectedNotebook: string | null;
  errorMessage: string | null;
}

type StateListener<K extends keyof UIState> = (value: UIState[K]) => void;

class StateManager {
  private state: UIState = {
    buttonState: 'idle',
    dropdownOpen: false,
    dropdownView: 'initial',
    selectedNotebook: null,
    errorMessage: null,
  };

  private listeners: { [K in keyof UIState]: Set<StateListener<K>> } = {
    buttonState: new Set(),
    dropdownOpen: new Set(),
    dropdownView: new Set(),
    selectedNotebook: new Set(),
    errorMessage: new Set(),
  };

  getState(): Readonly<UIState> {
    return { ...this.state };
  }

  get<K extends keyof UIState>(key: K): UIState[K] {
    return this.state[key];
  }

  set<K extends keyof UIState>(key: K, value: UIState[K]): void {
    if (this.state[key] !== value) {
      this.state[key] = value;
      this.notify(key, value);
    }
  }

  update(updates: Partial<UIState>): void {
    if (updates.buttonState !== undefined) this.set('buttonState', updates.buttonState);
    if (updates.dropdownOpen !== undefined) this.set('dropdownOpen', updates.dropdownOpen);
    if (updates.dropdownView !== undefined) this.set('dropdownView', updates.dropdownView);
    if (updates.selectedNotebook !== undefined) {
      this.set('selectedNotebook', updates.selectedNotebook);
    }
    if (updates.errorMessage !== undefined) this.set('errorMessage', updates.errorMessage);
  }

  reset(): void {
    this.state = {
      buttonState: 'idle',
      dropdownOpen: false,
      dropdownView: 'initial',
      selectedNotebook: null,
      errorMessage: null,
    };
    this.notify('buttonState', this.state.buttonState);
    this.notify('dropdownOpen', this.state.dropdownOpen);
    this.notify('dropdownView', this.state.dropdownView);
    this.notify('selectedNotebook', this.state.selectedNotebook);
    this.notify('errorMessage', this.state.errorMessage);
  }

  subscribe<K extends keyof UIState>(
    key: K,
    callback: StateListener<K>
  ): () => void {
    const bucket = this.listeners[key];
    bucket.add(callback);

    return () => {
      bucket.delete(callback);
    };
  }

  private notify<K extends keyof UIState>(key: K, value: UIState[K]): void {
    this.listeners[key].forEach((callback) => callback(value));
  }
}

export const stateManager = new StateManager();
