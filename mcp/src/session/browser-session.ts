/**
 * Browser Session
 *
 * Represents a single browser session for NotebookLM interactions.
 * Enforces canonical SessionState transitions from core/session-lifecycle.ts.
 */

import type { BrowserContext, Page } from "patchright";
import { SharedContextManager } from "./shared-context-manager.js";
import { AuthManager } from "../auth/auth-manager.js";
import { humanType, randomDelay } from "../utils/stealth-utils.js";
import {
  waitForLatestAnswer,
  snapshotAllResponses,
} from "../utils/page-utils.js";
import { CONFIG, type Config } from "../config.js";
import { log } from "../utils/logger.js";
import type { SessionInfo, ProgressCallback } from "../types.js";
import { RateLimitError } from "../errors.js";
import {
  isLiveSessionState,
  isTerminalSessionState,
  nextSessionState,
  type SessionEvent,
  type SessionState,
} from "../core/session-lifecycle.js";

function isClosedTargetError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /has been closed|Target .* closed|Browser has been closed|Context .* closed/i.test(
    msg
  );
}

export interface BrowserSessionInitOptions {
  readonly overrideHeadless?: boolean;
  readonly config?: Config;
}

export class BrowserSession {
  public readonly sessionId: string;
  public readonly notebookUrl: string;
  public readonly createdAt: number;
  public lastActivity: number;
  public messageCount: number;

  private context: BrowserContext | null = null;
  private sharedContextManager: SharedContextManager;
  private authManager: AuthManager;
  private page: Page | null = null;
  private state: SessionState = "idle";
  private initPromise: Promise<void> | null = null;
  private navCleanup: (() => void) | null = null;
  private overrideHeadless: boolean | undefined = undefined;
  private runtimeConfig: Config = CONFIG;
  private workQueue: Promise<unknown> = Promise.resolve();

  constructor(
    sessionId: string,
    sharedContextManager: SharedContextManager,
    authManager: AuthManager,
    notebookUrl: string
  ) {
    this.sessionId = sessionId;
    this.sharedContextManager = sharedContextManager;
    this.authManager = authManager;
    this.notebookUrl = notebookUrl;
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.messageCount = 0;

    log.info(`🆕 BrowserSession ${sessionId} created`);
  }

  getState(): SessionState {
    return this.state;
  }

  getRuntimeConfig(): Config {
    return this.runtimeConfig;
  }

  setRuntimeConfig(config: Config, overrideHeadless?: boolean): void {
    this.runtimeConfig = config;
    if (overrideHeadless !== undefined) {
      this.overrideHeadless = overrideHeadless;
    }
  }

  private enqueueWork<T>(task: () => Promise<T>): Promise<T> {
    const run = this.workQueue.then(() => {
      if (this.isClosingOrClosed()) {
        throw new Error(`Session ${this.sessionId} is closing or closed`);
      }
      return task();
    });
    this.workQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private isClosingOrClosed(): boolean {
    return this.state === "closing" || isTerminalSessionState(this.state);
  }

  private transition(event: SessionEvent): SessionState {
    const next = nextSessionState(this.state, event);
    if (next === null) {
      throw new Error(
        `Invalid session transition for ${this.sessionId}: state=${this.state}, event=${event}`
      );
    }
    this.state = next;
    return next;
  }

  async init(options?: BrowserSessionInitOptions): Promise<void> {
    if (options?.overrideHeadless !== undefined) {
      this.overrideHeadless = options.overrideHeadless;
    }
    if (options?.config !== undefined) {
      this.runtimeConfig = options.config;
    }

    if (isTerminalSessionState(this.state) || this.state === "closing") {
      throw new Error(`Session ${this.sessionId} is closing or closed`);
    }
    if (this.state === "ready" || this.state === "busy") {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.transition("start");

    const run = this.executeInit().finally(() => {
      this.initPromise = null;
    });
    this.initPromise = run;
    return run;
  }

  private async executeInit(): Promise<void> {
    log.info(`🚀 Initializing session ${this.sessionId}...`);

    try {
      this.context = await this.sharedContextManager.getOrCreateContext(
        this.overrideHeadless,
        this.runtimeConfig
      );

      try {
        this.page = await this.context.newPage();
      } catch (err: unknown) {
        if (isClosedTargetError(err)) {
          log.warning("  ♻️  Context was closed. Recreating and retrying newPage...");
          this.context = await this.sharedContextManager.getOrCreateContext(
            this.overrideHeadless,
            this.runtimeConfig
          );
          this.page = await this.context.newPage();
        } else {
          throw err;
        }
      }

      if (this.isClosingOrClosed()) {
        await this.closePageSafely();
        throw new Error(`Session ${this.sessionId} closed during initialization`);
      }

      if (
        this.runtimeConfig.viewport &&
        typeof this.page.setViewportSize === "function" &&
        (this.runtimeConfig.viewport.width !== CONFIG.viewport.width ||
          this.runtimeConfig.viewport.height !== CONFIG.viewport.height)
      ) {
        try {
          await this.page.setViewportSize(this.runtimeConfig.viewport);
        } catch {
          // Ignore viewport resize errors on mock pages
        }
      }

      log.info(`  🌐 Navigating to: ${this.notebookUrl}`);
      await this.page.goto(this.notebookUrl, {
        waitUntil: "domcontentloaded",
        timeout: this.runtimeConfig.browserTimeout,
      });

      if (this.runtimeConfig.stealthEnabled && this.runtimeConfig.stealthRandomDelays) {
        await randomDelay(2000, 3000);
      }

      const isAuthenticated = await this.authManager.validateCookiesExpiry(
        this.context
      );

      if (!isAuthenticated) {
        log.warning(`  🔑 Session ${this.sessionId} needs authentication`);
        const loginSuccess = await this.ensureAuthenticated();
        if (!loginSuccess) {
          throw new Error("Failed to authenticate session");
        }
      }

      const sessionData = await this.authManager.loadSessionStorage();
      if (sessionData && Object.keys(sessionData).length > 0) {
        await this.restoreSessionStorage(sessionData, Object.keys(sessionData).length);
      }

      const isHomePage =
        this.notebookUrl === "https://notebooklm.google.com/" ||
        this.notebookUrl === "https://notebooklm.google.com";
      if (isHomePage) {
        await this.page.waitForLoadState("domcontentloaded");
        try {
          await this.page.waitForSelector(
            'button:has-text("Create new"), [class*="notebook"]',
            { timeout: 15000 }
          );
        } catch {
          log.warning("  ⚠️ Could not find expected home UI elements, continuing anyway");
        }
      } else {
        await this.waitForNotebookLMReady();
      }

      if (this.isClosingOrClosed()) {
        await this.closePageSafely();
        throw new Error(`Session ${this.sessionId} closed during initialization`);
      }

      this.transition("init_ok");
      this.updateActivity();
      log.success(`✅ Session ${this.sessionId} initialized successfully`);
    } catch (error) {
      log.error(`❌ Failed to initialize session ${this.sessionId}: ${error}`);
      await this.closePageSafely();
      if (this.state === "initializing") {
        this.transition("init_fail");
      } else if (this.state === "closing") {
        this.transition("init_fail");
      }
      throw error;
    }
  }

  private async closePageSafely(): Promise<void> {
    if (this.navCleanup) {
      this.navCleanup();
      this.navCleanup = null;
    }
    if (this.page) {
      const p = this.page;
      this.page = null;
      try {
        await p.close();
      } catch {
        // Ignore already-closed page error
      }
    }
  }

  private async waitForNotebookLMReady(): Promise<void> {
    if (!this.page) {
      throw new Error("Page not initialized");
    }

    try {
      await this.page.waitForSelector("textarea.query-box-input", {
        timeout: 10000,
        state: "visible",
      });
    } catch {
      try {
        await this.page.waitForSelector('textarea[aria-label="Feld für Anfragen"]', {
          timeout: 5000,
          state: "visible",
        });
      } catch (error) {
        log.error(`  ❌ NotebookLM interface not ready: ${error}`);
        throw new Error(
          "Could not find NotebookLM chat input. Please ensure the notebook page has loaded correctly."
        );
      }
    }
  }

  private isPageClosedSafe(): boolean {
    if (!this.page) return true;
    try {
      if (this.page.isClosed()) return true;
      void this.page.url();
      return false;
    } catch {
      return true;
    }
  }

  private async ensureAuthenticated(): Promise<boolean> {
    if (!this.page || !this.context) {
      throw new Error("Page or context not initialized");
    }

    if (await this.authManager.validateCookiesExpiry(this.context)) {
      return true;
    }

    const statePath = await this.authManager.getValidStatePath();
    if (statePath) {
      await this.authManager.loadAuthState(this.context, statePath);
      await this.page.reload({ waitUntil: "domcontentloaded" });
      await randomDelay(2000, 3000);
      if (await this.authManager.validateCookiesExpiry(this.context)) {
        return true;
      }
    }

    if (CONFIG.autoLoginEnabled) {
      const loginSuccess = await this.authManager.loginWithCredentials(
        this.context,
        this.page,
        CONFIG.loginEmail,
        CONFIG.loginPassword
      );
      if (loginSuccess) {
        await this.page.goto(this.notebookUrl, { waitUntil: "domcontentloaded" });
        await randomDelay(2000, 3000);
        return true;
      }
      return false;
    }

    return false;
  }

  private getOriginFromUrl(url: string): string | null {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  }

  private async restoreSessionStorage(
    sessionData: Record<string, string>,
    entryCount: number
  ): Promise<void> {
    if (!this.page) return;

    const targetOrigin = this.getOriginFromUrl(this.notebookUrl);
    if (!targetOrigin) return;

    let restored = false;

    const applyToPage = async (): Promise<boolean> => {
      if (!this.page || this.isPageClosedSafe()) {
        return false;
      }
      const currentOrigin = this.getOriginFromUrl(this.page.url());
      if (currentOrigin !== targetOrigin) {
        return false;
      }

      try {
        await this.page.evaluate((data) => {
          for (const [key, value] of Object.entries(data)) {
            sessionStorage.setItem(key, value);
          }
        }, sessionData);
        restored = true;
        log.success(`  ✅ SessionStorage restored: ${entryCount} entries`);
        return true;
      } catch {
        return false;
      }
    };

    if (await applyToPage()) {
      return;
    }

    const pageRef = this.page;
    const handleNavigation = async () => {
      if (restored) return;
      if (await applyToPage()) {
        pageRef.off("framenavigated", handleNavigation);
        this.navCleanup = null;
      }
    };

    pageRef.on("framenavigated", handleNavigation);
    this.navCleanup = () => {
      try {
        pageRef.off("framenavigated", handleNavigation);
      } catch {
        // Ignore
      }
    };
  }

  async ask(question: string, sendProgress?: ProgressCallback): Promise<string> {
    return this.enqueueWork(async () => {
      const askOnce = async (): Promise<string> => {
        if (this.isClosingOrClosed()) {
          throw new Error(`Session ${this.sessionId} is closing or closed`);
        }
        if (this.state !== "ready" || !this.page || !this.context || this.isPageClosedSafe()) {
          if (this.state === "ready") {
            this.transition("crash");
          }
          await this.init();
        }

        if (this.isClosingOrClosed()) {
          throw new Error(`Session ${this.sessionId} is closing or closed`);
        }

        this.transition("begin_work");
        try {
          const page = this.page!;
          const context = this.context!;

          await sendProgress?.("Verifying authentication...", 2, 5);
          const isAuth = await this.authManager.validateCookiesExpiry(context);
          if (!isAuth) {
            await sendProgress?.("Re-authenticating session...", 2, 5);
            const reAuthSuccess = await this.ensureAuthenticated();
            if (!reAuthSuccess) {
              throw new Error("Failed to re-authenticate session");
            }
          }

          const existingResponses = await snapshotAllResponses(page);
          const inputSelector = await this.findChatInput();
          if (!inputSelector) {
            throw new Error(
              "Could not find visible chat input element. Please check if the notebook page has loaded correctly."
            );
          }

          await sendProgress?.("Typing question with human-like behavior...", 2, 5);
          if (this.runtimeConfig.stealthEnabled && this.runtimeConfig.stealthHumanTyping) {
            await humanType(page, inputSelector, question, {
              withTypos: true,
              wpm: Math.max(this.runtimeConfig.typingWpmMin, this.runtimeConfig.typingWpmMax),
            });
          } else {
            await page.fill(inputSelector, question);
          }

          if (this.runtimeConfig.stealthEnabled && this.runtimeConfig.stealthRandomDelays) {
            await randomDelay(
              Math.max(0, this.runtimeConfig.minDelayMs),
              Math.max(this.runtimeConfig.minDelayMs, this.runtimeConfig.maxDelayMs, 500)
            );
          }
          await sendProgress?.("Submitting question...", 3, 5);
          await page.keyboard.press("Enter");
          if (this.runtimeConfig.stealthEnabled && this.runtimeConfig.stealthRandomDelays) {
            await randomDelay(1000, 1500);
          }

          await sendProgress?.(
            "Waiting for NotebookLM response (streaming detection active)...",
            3,
            5
          );
          const answer = await waitForLatestAnswer(page, {
            question,
            timeoutMs: Math.max(this.runtimeConfig.browserTimeout, 120000),
            pollIntervalMs: 1000,
            ignoreTexts: existingResponses,
            debug: false,
          });

          if (!answer) {
            throw new Error("Timeout waiting for response from NotebookLM");
          }

          if (await this.detectRateLimitError()) {
            throw new RateLimitError(
              "NotebookLM rate limit reached (50 queries/day for free accounts)"
            );
          }

          this.messageCount++;
          this.updateActivity();
          return answer;
        } finally {
          if (this.state === "busy") {
            this.transition("end_work");
          }
        }
      };

      try {
        return await askOnce();
      } catch (error: unknown) {
        if (
          isClosedTargetError(error) &&
          !isTerminalSessionState(this.state) &&
          this.state !== "closing"
        ) {
          log.warning("  ♻️  Detected closed page/context. Recovering session and retrying ask...");
          if (this.state === "ready" || this.state === "busy") {
            this.transition("crash");
          }
          await this.closePageSafely();
          await this.init();
          return await askOnce();
        }
        throw error;
      }
    });
  }

  private async findChatInput(): Promise<string | null> {
    if (!this.page) return null;

    const selectors = [
      "textarea.query-box-input",
      'textarea[aria-label="Feld für Anfragen"]',
    ];

    for (const selector of selectors) {
      try {
        const element = await this.page.$(selector);
        if (element && (await element.isVisible())) {
          return selector;
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  private async detectRateLimitError(): Promise<boolean> {
    if (!this.page) return false;

    const errorSelectors = [
      ".error-message",
      ".error-container",
      "[role='alert']",
      ".rate-limit-message",
      "[data-error]",
      ".notification-error",
      ".alert-error",
      ".toast-error",
    ];

    const keywords = [
      "rate limit",
      "limit exceeded",
      "quota exhausted",
      "daily limit",
      "limit reached",
      "too many requests",
      "ratenlimit",
      "quota",
      "query limit",
      "request limit",
    ];

    for (const selector of errorSelectors) {
      try {
        const elements = await this.page.$$(selector);
        for (const el of elements) {
          try {
            const text = await el.innerText();
            const lower = text.toLowerCase();
            if (keywords.some((k) => lower.includes(k))) {
              return true;
            }
          } catch {
            continue;
          }
        }
      } catch {
        continue;
      }
    }

    try {
      const input = await this.page.$("textarea.query-box-input");
      if (input) {
        const isDisabled = await input.evaluate((el) => {
          const textarea = el as HTMLTextAreaElement;
          return Boolean(textarea.disabled) || textarea.hasAttribute("disabled");
        });
        if (isDisabled) {
          const parent = await input.evaluateHandle((el) => el.parentElement);
          const parentEl = parent.asElement();
          if (parentEl) {
            try {
              const lower = (await parentEl.innerText()).toLowerCase();
              if (keywords.some((k) => lower.includes(k))) {
                return true;
              }
            } catch {
              // Ignore
            }
          }
        }
      }
    } catch {
      // Ignore
    }

    return false;
  }

  async reset(): Promise<void> {
    return this.enqueueWork(async () => {
      const resetOnce = async (): Promise<void> => {
        if (this.isClosingOrClosed()) {
          throw new Error(`Session ${this.sessionId} is closing or closed`);
        }
        if (this.state !== "ready" || !this.page || this.isPageClosedSafe()) {
          if (this.state === "ready") {
            this.transition("crash");
          }
          await this.init();
        }
        if (this.isClosingOrClosed()) {
          throw new Error(`Session ${this.sessionId} is closing or closed`);
        }
        this.transition("begin_work");
        try {
          await this.page!.reload({ waitUntil: "domcontentloaded" });
          if (this.runtimeConfig.stealthEnabled && this.runtimeConfig.stealthRandomDelays) {
            await randomDelay(2000, 3000);
          }
          await this.waitForNotebookLMReady();
          this.messageCount = 0;
          this.updateActivity();
        } finally {
          if (this.state === "busy") {
            this.transition("end_work");
          }
        }
      };

      try {
        await resetOnce();
      } catch (error: unknown) {
        if (
          isClosedTargetError(error) &&
          !isTerminalSessionState(this.state) &&
          this.state !== "closing"
        ) {
          if (this.state === "ready" || this.state === "busy") {
            this.transition("crash");
          }
          await this.closePageSafely();
          await this.init();
          await resetOnce();
          return;
        }
        throw error;
      }
    });
  }

  async close(): Promise<void> {
    if (isTerminalSessionState(this.state)) {
      return;
    }

    log.info(`🛑 Closing session ${this.sessionId}...`);

    if (this.state === "idle") {
      this.transition("close_req");
      return;
    }

    if (this.state !== "closing") {
      this.transition("close_req");
    }

    if (this.initPromise) {
      await this.initPromise.catch(() => undefined);
    }

    await this.closePageSafely();

    if (!isTerminalSessionState(this.state)) {
      this.transition("close_done");
    }
    log.success(`✅ Session ${this.sessionId} closed`);
  }

  updateActivity(): void {
    this.lastActivity = Date.now();
  }

  isExpired(timeoutSeconds: number): boolean {
    const inactiveSeconds = (Date.now() - this.lastActivity) / 1000;
    return inactiveSeconds > timeoutSeconds;
  }

  getInfo(): SessionInfo {
    const now = Date.now();
    return {
      id: this.sessionId,
      created_at: this.createdAt,
      last_activity: this.lastActivity,
      age_seconds: (now - this.createdAt) / 1000,
      inactive_seconds: (now - this.lastActivity) / 1000,
      message_count: this.messageCount,
      notebook_url: this.notebookUrl,
    };
  }

  getPage(): Page | null {
    return this.page;
  }

  isInitialized(): boolean {
    return (
      isLiveSessionState(this.state) &&
      this.state !== "initializing" &&
      this.page !== null
    );
  }
}
