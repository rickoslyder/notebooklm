// UI state management for content script

export type ButtonState = 'idle' | 'loading' | 'success' | 'error';

export interface UIState {
  buttonState: ButtonState;
  dropdownOpen: boolean;
  dropdownView: 'initial' | 'notebook-list';
  selectedNotebook: string | null;
  errorMessage: string | null;
}

class StateManager {
  private state: UIState = {
    buttonState: 'idle',
    dropdownOpen: false,
    dropdownView: 'initial',
    selectedNotebook: null,
    errorMessage: null,
  };

  private listeners: Map<keyof UIState, Set<(value: any) => void>> = new Map();

  /**
   * Get current state
   */
  getState(): Readonly<UIState> {
    return { ...this.state };
  }

  /**
   * Get specific state value
   */
  get<K extends keyof UIState>(key: K): UIState[K] {
    return this.state[key];
  }

  /**
   * Set specific state value
   */
  set<K extends keyof UIState>(key: K, value: UIState[K]): void {
    if (this.state[key] !== value) {
      this.state[key] = value;
      this.notify(key, value);
    }
  }

  /**
   * Update multiple state values
   */
  update(updates: Partial<UIState>): void {
    for (const [key, value] of Object.entries(updates)) {
      this.set(key as keyof UIState, value);
    }
  }

  /**
   * Reset state to initial values
   */
  reset(): void {
    this.state = {
      buttonState: 'idle',
      dropdownOpen: false,
      dropdownView: 'initial',
      selectedNotebook: null,
      errorMessage: null,
    };
    // Notify all listeners
    for (const key of Object.keys(this.state)) {
      this.notify(key as keyof UIState, this.state[key as keyof UIState]);
    }
  }

  /**
   * Subscribe to state changes
   */
  subscribe<K extends keyof UIState>(key: K, callback: (value: UIState[K]) => void): () => void {
    if (!this.listeners.has(key)) {
      this.listeners.set(key, new Set());
    }
    this.listeners.get(key)!.add(callback as any);

    // Return unsubscribe function
    return () => {
      this.listeners.get(key)?.delete(callback as any);
    };
  }

  /**
   * Notify listeners of state change
   */
  private notify<K extends keyof UIState>(key: K, value: UIState[K]): void {
    const listeners = this.listeners.get(key);
    if (listeners) {
      listeners.forEach(callback => callback(value));
    }
  }
}

// Export singleton instance
export const stateManager = new StateManager();
