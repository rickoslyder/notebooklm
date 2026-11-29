/**
 * Authentication Manager for NotebookLM
 *
 * Enforces canonical AuthState transitions & epoch guard from core/auth-lifecycle.ts
 * and atomic 0o600 secret persistence via primitives/fs-safe.ts.
 */

import type { BrowserContext, ElementHandle, Page } from "patchright";
import fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { CONFIG, NOTEBOOKLM_AUTH_URL, type Config } from "../config.js";
import { log } from "../utils/logger.js";
import {
  humanType,
  randomDelay,
  realisticClick,
  randomMouseMovement,
} from "../utils/stealth-utils.js";
import type { ProgressCallback } from "../types.js";
import {
  CRITICAL_GOOGLE_COOKIE_NAMES,
  canCommitAuthEpoch,
  nextAuthState,
  type AuthEvent,
  type AuthState,
} from "../core/auth-lifecycle.js";
import {
  atomicWriteFile,
  readJsonSafe,
  safeRemoveConfined,
} from "../primitives/fs-safe.js";

const CRITICAL_COOKIE_SET: ReadonlySet<string> = new Set(CRITICAL_GOOGLE_COOKIE_NAMES);

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

interface StoredBrowserState {
  cookies: StoredCookie[];
  origins?: unknown[];
}

export interface AuthManagerOptions {
  readonly browserStateDir?: string;
  readonly chromeProfileDir?: string;
  readonly dataDir?: string;
}

function validateSessionStorageJson(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string") {
      return null;
    }
    out[k] = v;
  }
  return out;
}

function validateStoredBrowserState(raw: unknown): StoredBrowserState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.cookies)) {
    return null;
  }
  return obj as unknown as StoredBrowserState;
}

export class AuthManager {
  private browserStateDir: string;
  private chromeProfileDir: string;
  private dataDir: string;
  private stateFilePath: string;
  private sessionFilePath: string;
  private authState: AuthState = "unauthenticated";
  private authEpoch = 0;
  private inFlightAuth: Promise<boolean> | null = null;
  private persistenceLock: Promise<void> = Promise.resolve();

  constructor(options: AuthManagerOptions = {}) {
    this.browserStateDir = options.browserStateDir ?? CONFIG.browserStateDir;
    this.chromeProfileDir = options.chromeProfileDir ?? CONFIG.chromeProfileDir;
    this.dataDir = options.dataDir ?? CONFIG.dataDir;
    this.stateFilePath = path.join(this.browserStateDir, "state.json");
    this.sessionFilePath = path.join(this.browserStateDir, "session.json");
  }

  /**
   * Async mutex serializing all auth disk persistence operations (save, clear,
   * hardReset, load) so an in-flight atomicWriteFile can never race clearAllAuthData()
   * and resurrect cleared credentials on disk.
   */
  private async withPersistenceLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const nextGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.persistenceLock;
    this.persistenceLock = previous.then(() => nextGate);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  getAuthState(): AuthState {
    return this.authState;
  }

  getAuthEpoch(): number {
    return this.authEpoch;
  }

  private transition(event: AuthEvent): AuthState {
    const next = nextAuthState(this.authState, event);
    if (next !== null) {
      this.authState = next;
    }
    return this.authState;
  }

  // ============================================================================
  // Browser State Management (Atomic 0o600 Persistence + Epoch Guard)
  // ============================================================================

  /**
   * Save entire browser state (cookies + localStorage + optional sessionStorage)
   * atomically with strict 0o600 permissions, guarded by monotonic authEpoch.
   */
  async saveBrowserState(
    context: BrowserContext,
    page?: Page,
    expectedEpoch: number = this.authEpoch
  ): Promise<boolean> {
    if (!canCommitAuthEpoch(expectedEpoch, this.authEpoch)) {
      log.warning("⚠️  Skipping stale auth state save (epoch superseded by logout/reset)");
      return false;
    }

    let storageSnapshot: unknown;
    try {
      storageSnapshot = await context.storageState();
    } catch (error) {
      log.error(`❌ Failed to save browser state: ${error}`);
      return false;
    }

    if (!canCommitAuthEpoch(expectedEpoch, this.authEpoch)) {
      log.warning("⚠️  Aborted stale auth state write after storageState await");
      return false;
    }

    let sessionStorageData: string | null = null;
    if (page) {
      try {
        sessionStorageData = await page.evaluate((): string => {
          const storage: Record<string, string> = {};
          for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i);
            if (key) {
              storage[key] = sessionStorage.getItem(key) || "";
            }
          }
          return JSON.stringify(storage);
        });
      } catch (error) {
        log.warning(`⚠️  Could not read sessionStorage before save: ${error}`);
      }
    }

    return this.withPersistenceLock(async () => {
      try {
        // Re-verify epoch inside the persistence mutex BEFORE writing
        if (!canCommitAuthEpoch(expectedEpoch, this.authEpoch)) {
          log.warning("⚠️  Aborted stale auth state write inside persistence lock");
          return false;
        }

        await atomicWriteFile(
          this.stateFilePath,
          JSON.stringify(storageSnapshot, null, 2),
          { secret: true }
        );

        // If a concurrent clear/reset bumped authEpoch while atomicWriteFile was in flight,
        // immediately remove the stale file while still holding the persistence mutex.
        if (!canCommitAuthEpoch(expectedEpoch, this.authEpoch)) {
          await safeRemoveConfined(this.stateFilePath, this.browserStateDir).catch(
            () => undefined
          );
          log.warning("⚠️  Rolled back stale auth state write superseded during disk write");
          return false;
        }

        if (sessionStorageData !== null) {
          try {
            if (!canCommitAuthEpoch(expectedEpoch, this.authEpoch)) {
              log.warning("⚠️  Aborted stale sessionStorage write inside persistence lock");
              return false;
            }

            await atomicWriteFile(this.sessionFilePath, sessionStorageData, {
              secret: true,
            });

            if (!canCommitAuthEpoch(expectedEpoch, this.authEpoch)) {
              await safeRemoveConfined(this.sessionFilePath, this.browserStateDir).catch(
                () => undefined
              );
              await safeRemoveConfined(this.stateFilePath, this.browserStateDir).catch(
                () => undefined
              );
              return false;
            }

            const parsed = validateSessionStorageJson(JSON.parse(sessionStorageData));
            const entries = parsed ? Object.keys(parsed).length : 0;
            log.success(
              `✅ Browser state saved atomically (0600, sessionStorage: ${entries} entries)`
            );
          } catch (error) {
            log.warning(`⚠️  State saved, but sessionStorage failed: ${error}`);
          }
        } else {
          log.success("✅ Browser state saved atomically (0600)");
        }

        if (
          this.authState === "authenticating" &&
          canCommitAuthEpoch(expectedEpoch, this.authEpoch)
        ) {
          this.transition("auth_ok");
        }
        return true;
      } catch (error) {
        log.error(`❌ Failed to save browser state: ${error}`);
        return false;
      }
    });
  }

  async hasSavedState(): Promise<boolean> {
    try {
      await fsp.access(this.stateFilePath);
      return true;
    } catch {
      return false;
    }
  }

  getStatePath(): string | null {
    if (existsSync(this.stateFilePath)) {
      return this.stateFilePath;
    }
    return null;
  }

  async getValidStatePath(): Promise<string | null> {
    return this.withPersistenceLock(async () => {
      const statePath = this.getStatePath();
      if (!statePath) {
        return null;
      }

      if (await this.isStateExpired()) {
        log.warning("⚠️  Saved state is expired (>24h old)");
        log.info("💡 Run setup_auth tool to re-authenticate");
        if (this.authState === "authenticated") {
          this.transition("cookies_expired");
        }
        return null;
      }

      // Verify file is valid non-corrupt JSON
      const parsed = await readJsonSafe(
        statePath,
        validateStoredBrowserState,
        () => null,
        { quarantineCorrupt: true }
      );
      if (!parsed.ok) {
        log.warning("⚠️  Saved state.json was corrupt and quarantined");
        this.transition("clear_auth");
        return null;
      }

      return statePath;
    });
  }

  async loadSessionStorage(): Promise<Record<string, string> | null> {
    return this.withPersistenceLock(async () => {
      const result = await readJsonSafe<Record<string, string> | null>(
        this.sessionFilePath,
        validateSessionStorageJson,
        () => null,
        { quarantineCorrupt: true }
      );
      if (!result.ok || !result.value) {
        if (result.recovered) {
          log.warning("⚠️  Corrupt sessionStorage file quarantined");
        }
        return null;
      }
      log.success(
        `✅ Loaded sessionStorage (${Object.keys(result.value).length} entries)`
      );
      return result.value;
    });
  }

  // ============================================================================
  // Cookie Validation
  // ============================================================================

  async validateState(context: BrowserContext): Promise<boolean> {
    try {
      const cookies = await context.cookies();
      if (cookies.length === 0) {
        log.warning("⚠️  No cookies found in state");
        return false;
      }

      const googleCookies = cookies.filter((c) =>
        c.domain === "google.com" ||
        c.domain === ".google.com" ||
        c.domain.endsWith(".google.com")
      );
      if (googleCookies.length === 0) {
        log.warning("⚠️  No Google cookies found");
        return false;
      }

      const currentTime = Date.now() / 1000;
      for (const cookie of googleCookies) {
        const expires = cookie.expires ?? -1;
        if (expires !== -1 && expires < currentTime) {
          log.warning(`⚠️  Cookie '${cookie.name}' has expired`);
          if (this.authState === "authenticated") {
            this.transition("cookies_expired");
          }
          return false;
        }
      }

      log.success("✅ State validation passed");
      return true;
    } catch (error) {
      log.warning(`⚠️  State validation failed: ${error}`);
      return false;
    }
  }

  async validateCookiesExpiry(context: BrowserContext): Promise<boolean> {
    try {
      const cookies = await context.cookies();
      if (cookies.length === 0) {
        log.warning("⚠️  No cookies found");
        return false;
      }

      const criticalCookies = cookies.filter((c) => CRITICAL_COOKIE_SET.has(c.name));
      if (criticalCookies.length === 0) {
        log.warning("⚠️  No critical auth cookies found");
        return false;
      }

      const currentTime = Date.now() / 1000;
      const expiredCookies: string[] = [];

      for (const cookie of criticalCookies) {
        const expires = cookie.expires ?? -1;
        if (expires === -1) {
          continue;
        }
        if (expires < currentTime) {
          expiredCookies.push(cookie.name);
        }
      }

      if (expiredCookies.length > 0) {
        log.warning(`⚠️  Expired cookies: ${expiredCookies.join(", ")}`);
        if (this.authState === "authenticated") {
          this.transition("cookies_expired");
        }
        return false;
      }

      log.success(`✅ All ${criticalCookies.length} critical cookies are valid`);
      return true;
    } catch (error) {
      log.warning(`⚠️  Cookie validation failed: ${error}`);
      return false;
    }
  }

  async isStateExpired(): Promise<boolean> {
    try {
      const stats = await fsp.stat(this.stateFilePath);
      const fileAgeSeconds = (Date.now() - stats.mtimeMs) / 1000;
      const maxAgeSeconds = 24 * 60 * 60;

      if (fileAgeSeconds > maxAgeSeconds) {
        const hoursOld = fileAgeSeconds / 3600;
        log.warning(`⚠️  Saved state is ${hoursOld.toFixed(1)}h old (max: 24h)`);
        return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  // ============================================================================
  // Interactive Login
  // ============================================================================

  async performLogin(page: Page, sendProgress?: ProgressCallback): Promise<boolean> {
    try {
      log.info("🌐 Opening Google login page...");
      await sendProgress?.("Navigating to Google login...", 3, 10);
      await page.goto(NOTEBOOKLM_AUTH_URL, { timeout: 60000 });
      await sendProgress?.("Waiting for manual login (up to 10 minutes)...", 4, 10);

      const checkIntervalMs = 1000;
      const maxAttempts = 600;
      let lastProgressUpdate = 0;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const currentUrl = page.url();
          const elapsedSeconds = Math.floor(attempt * (checkIntervalMs / 1000));

          if (elapsedSeconds - lastProgressUpdate >= 10) {
            lastProgressUpdate = elapsedSeconds;
            const progressStep = Math.min(8, 4 + Math.floor(elapsedSeconds / 60));
            await sendProgress?.(
              `Waiting for login... (${elapsedSeconds}s elapsed)`,
              progressStep,
              10
            );
          }

          if (currentUrl.startsWith("https://notebooklm.google.com/")) {
            await sendProgress?.("Login successful! NotebookLM detected!", 9, 10);
            log.success("✅ Login successful! NotebookLM URL detected.");
            await page.waitForTimeout(2000);
            return true;
          }

          await page.waitForTimeout(checkIntervalMs);
        } catch {
          await page.waitForTimeout(checkIntervalMs);
        }
      }

      const currentUrl = page.url();
      if (currentUrl.startsWith("https://notebooklm.google.com/")) {
        await sendProgress?.("Login successful (detected on timeout check)!", 9, 10);
        return true;
      }

      log.error("❌ Login verification failed - timeout reached");
      return false;
    } catch (error) {
      log.error(`❌ Login failed: ${error}`);
      return false;
    }
  }

  // ============================================================================
  // Auto-Login with Credentials (Single-Flight Serialized)
  // ============================================================================

  async loginWithCredentials(
    context: BrowserContext,
    page: Page,
    email: string,
    password: string
  ): Promise<boolean> {
    if (this.inFlightAuth) {
      return this.inFlightAuth;
    }

    const capturedEpoch = this.authEpoch;
    this.transition("begin_auth");

    const run = this.executeCredentialLogin(context, page, email, password, capturedEpoch)
      .then((ok) => {
        if (canCommitAuthEpoch(capturedEpoch, this.authEpoch)) {
          this.transition(ok ? "auth_ok" : "auth_fail");
        }
        return ok;
      })
      .catch(() => {
        if (canCommitAuthEpoch(capturedEpoch, this.authEpoch)) {
          this.transition("auth_fail");
        }
        return false;
      })
      .finally(() => {
        this.inFlightAuth = null;
      });

    this.inFlightAuth = run;
    return run;
  }

  private async executeCredentialLogin(
    context: BrowserContext,
    page: Page,
    email: string,
    password: string,
    capturedEpoch: number
  ): Promise<boolean> {
    const maskedEmail = this.maskEmail(email);
    log.warning(`🔁 Attempting automatic login for ${maskedEmail}...`);

    try {
      await page.goto(NOTEBOOKLM_AUTH_URL, {
        waitUntil: "domcontentloaded",
        timeout: CONFIG.browserTimeout,
      });
    } catch {
      log.warning("  ⚠️  Page load timeout (continuing anyway)");
    }

    const deadline = Date.now() + CONFIG.autoLoginTimeoutMs;

    if (await this.waitForNotebook(page, CONFIG.autoLoginTimeoutMs)) {
      log.success("✅ Already authenticated");
      await this.saveBrowserState(context, page, capturedEpoch);
      return true;
    }

    if (await this.handleAccountChooser(page, email)) {
      if (await this.waitForNotebook(page, CONFIG.autoLoginTimeoutMs)) {
        await this.saveBrowserState(context, page, capturedEpoch);
        return true;
      }
    }

    if (!(await this.fillIdentifier(page, email))) {
      if (await this.waitForNotebook(page, CONFIG.autoLoginTimeoutMs)) {
        await this.saveBrowserState(context, page, capturedEpoch);
        return true;
      }
      log.warning("⚠️  Email input not detected");
    }

    while (Date.now() < deadline && !(await this.fillPassword(page, password))) {
      if (page.url().includes("challenge")) {
        log.warning("⚠️  Additional verification required (Google challenge page).");
        return false;
      }
      await page.waitForTimeout(500);
    }

    if (await this.waitForRedirectAfterLogin(page, deadline)) {
      log.success("✅ Automatic login successful");
      await this.saveBrowserState(context, page, capturedEpoch);
      return true;
    }

    log.error("❌ Automatic login timed out");
    try {
      const screenshotPath = path.join(
        this.dataDir,
        `login_failed_${Date.now()}.png`
      );
      await page.screenshot({ path: screenshotPath });
      log.info(`  📸 Screenshot saved: ${screenshotPath}`);
    } catch (error) {
      log.warning(`  ⚠️  Could not save screenshot: ${error}`);
    }
    return false;
  }

  private async waitForRedirectAfterLogin(page: Page, deadline: number): Promise<boolean> {
    while (Date.now() < deadline) {
      try {
        if (page.url().startsWith("https://notebooklm.google.com/")) {
          await page.waitForTimeout(2000);
          return true;
        }
      } catch {
        // Ignore transient navigation errors
      }
      await page.waitForTimeout(500);
    }
    return false;
  }

  private async waitForNotebook(page: Page, timeoutMs: number): Promise<boolean> {
    const endTime = Date.now() + timeoutMs;
    while (Date.now() < endTime) {
      try {
        if (page.url().startsWith("https://notebooklm.google.com/")) {
          return true;
        }
      } catch {
        // Ignore
      }
      await page.waitForTimeout(1000);
    }
    return false;
  }

  private async handleAccountChooser(page: Page, email: string): Promise<boolean> {
    try {
      const chooser = await page.$$("div[data-identifier], li[data-identifier]");
      if (chooser.length > 0) {
        for (const item of chooser) {
          const identifier =
            (await item.getAttribute("data-identifier"))?.toLowerCase() || "";
          if (identifier === email.toLowerCase()) {
            await item.click();
            await randomDelay(150, 320);
            await page.waitForTimeout(500);
            return true;
          }
        }
        await this.clickText(page, [
          "Use another account",
          "Weiteres Konto hinzufügen",
          "Anderes Konto verwenden",
        ]);
        await randomDelay(150, 320);
        return false;
      }
      return false;
    } catch {
      return false;
    }
  }

  private async fillIdentifier(page: Page, email: string): Promise<boolean> {
    const emailSelectors = [
      "input#identifierId",
      "input[name='identifier']",
      "input[type='email']",
    ];

    let emailSelector: string | null = null;
    let emailField: ElementHandle<SVGElement | HTMLElement> | null = null;

    for (const selector of emailSelectors) {
      try {
        const candidate = await page.waitForSelector(selector, {
          state: "attached",
          timeout: 3000,
        });
        if (!candidate) continue;
        if (!(await candidate.isVisible())) continue;
        emailField = candidate;
        emailSelector = selector;
        break;
      } catch {
        continue;
      }
    }

    if (!emailField || !emailSelector) {
      return false;
    }

    try {
      const box = await emailField.boundingBox();
      if (box) {
        await randomMouseMovement(page, box.x + box.width / 2, box.y + box.height / 2);
        await randomDelay(200, 500);
      }
    } catch {
      // Ignore
    }

    try {
      await realisticClick(page, emailSelector, false);
    } catch {
      try {
        await emailField.focus();
      } catch {
        return false;
      }
    }

    try {
      const wpm =
        CONFIG.typingWpmMin +
        Math.floor(Math.random() * (CONFIG.typingWpmMax - CONFIG.typingWpmMin + 1));
      await humanType(page, emailSelector, email, { wpm, withTypos: false });
    } catch {
      try {
        await page.fill(emailSelector, email);
      } catch {
        return false;
      }
    }

    await randomDelay(400, 1200);

    const nextSelectors = [
      "button:has-text('Next')",
      "button:has-text('Weiter')",
      "#identifierNext",
    ];
    let nextClicked = false;
    for (const selector of nextSelectors) {
      try {
        const button = page.locator(selector);
        if ((await button.count()) > 0) {
          await realisticClick(page, selector, true);
          nextClicked = true;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!nextClicked) {
      await emailField.press("Enter");
    }

    await randomDelay(800, 1500);
    return true;
  }

  private async fillPassword(page: Page, password: string): Promise<boolean> {
    const passwordSelectors = ["input[name='Passwd']", "input[type='password']"];
    let passwordSelector: string | null = null;
    let passwordField: ElementHandle<SVGElement | HTMLElement> | null = null;

    for (const selector of passwordSelectors) {
      try {
        passwordField = await page.$(selector);
        if (passwordField) {
          passwordSelector = selector;
          break;
        }
      } catch {
        continue;
      }
    }

    if (!passwordField || !passwordSelector) {
      return false;
    }

    try {
      const box = await passwordField.boundingBox();
      if (box) {
        await randomMouseMovement(page, box.x + box.width / 2, box.y + box.height / 2);
        await randomDelay(300, 700);
      }
    } catch {
      // Ignore
    }

    await realisticClick(page, passwordSelector, false);

    try {
      const wpm =
        CONFIG.typingWpmMin +
        Math.floor(Math.random() * (CONFIG.typingWpmMax - CONFIG.typingWpmMin + 1));
      await humanType(page, passwordSelector, password, { wpm, withTypos: false });
    } catch {
      return false;
    }

    await randomDelay(300, 1000);

    const pwdNextSelectors = [
      "button:has-text('Next')",
      "button:has-text('Weiter')",
      "#passwordNext",
    ];
    let pwdNextClicked = false;
    for (const selector of pwdNextSelectors) {
      try {
        const button = page.locator(selector);
        if ((await button.count()) > 0) {
          await realisticClick(page, selector, true);
          pwdNextClicked = true;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!pwdNextClicked) {
      await passwordField.press("Enter");
    }

    await randomDelay(800, 1500);
    return true;
  }

  private async clickText(page: Page, texts: string[]): Promise<boolean> {
    for (const text of texts) {
      const selector = `text="${text}"`;
      try {
        const locator = page.locator(selector);
        if ((await locator.count()) > 0) {
          await realisticClick(page, selector, true);
          await randomDelay(120, 260);
          return true;
        }
      } catch {
        continue;
      }
    }
    return false;
  }

  private maskEmail(email: string): string {
    if (!email.includes("@")) {
      return "***";
    }
    const [name, domain] = email.split("@");
    if (name.length <= 2) {
      return `${"*".repeat(name.length)}@${domain}`;
    }
    return `${name[0]}${"*".repeat(name.length - 2)}${name[name.length - 1]}@${domain}`;
  }

  async loadAuthState(context: BrowserContext, statePath: string): Promise<boolean> {
    const loadedState = await this.withPersistenceLock(async () => {
      const result = await readJsonSafe<StoredBrowserState | null>(
        statePath,
        validateStoredBrowserState,
        () => null,
        { quarantineCorrupt: true }
      );
      if (!result.ok || !result.value) {
        return null;
      }
      return result.value;
    });

    if (!loadedState) {
      log.error("❌ Failed to load auth state: invalid or corrupt state file");
      return false;
    }

    try {
      await context.addCookies(loadedState.cookies);
      log.success(`✅ Loaded ${loadedState.cookies.length} cookies from ${statePath}`);
      return true;
    } catch (error) {
      log.error(`❌ Failed to apply cookies to context: ${error}`);
      return false;
    }
  }

  /**
   * Perform interactive setup (for setup_auth tool). Uses bundled Chromium
   * (no channel: "chrome" dependency) and guarantees context closure in finally.
   */
  async performSetup(
    sendProgress?: ProgressCallback,
    overrideHeadless?: boolean,
    effectiveConfig?: Config
  ): Promise<boolean> {
    if (this.inFlightAuth) {
      return this.inFlightAuth;
    }

    const runtimeConfig = effectiveConfig ?? CONFIG;
    const shouldShowBrowser =
      overrideHeadless !== undefined
        ? overrideHeadless
        : effectiveConfig !== undefined
          ? !effectiveConfig.headless
          : true;
    const run = (async (): Promise<boolean> => {
      const { chromium } = await import("patchright");
      let context: BrowserContext | null = null;

      try {
        log.info("🔄 Preparing for new account authentication...");
        await sendProgress?.("Clearing old authentication data...", 1, 10);
        await this.clearAllAuthData();

        const capturedEpoch = this.authEpoch;
        this.transition("begin_auth");

        log.info("🚀 Launching persistent browser for interactive setup...");
        await sendProgress?.("Launching persistent browser...", 2, 10);

        const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH;
        context = await chromium.launchPersistentContext(this.chromeProfileDir, {
          headless: !shouldShowBrowser,
          viewport: runtimeConfig.viewport,
          locale: "en-US",
          timezoneId: "Europe/Berlin",
          ...(executablePath && { executablePath }),
          args: [
            "--disable-blink-features=AutomationControlled",
            "--disable-dev-shm-usage",
            "--no-first-run",
            "--no-default-browser-check",
          ],
        });

        const pages = context.pages();
        const page = pages.length > 0 ? pages[0] : await context.newPage();

        const loginSuccess = await this.performLogin(page, sendProgress);
        if (loginSuccess) {
          await sendProgress?.("Saving authentication state...", 9, 10);
          await this.saveBrowserState(context, page, capturedEpoch);
          if (canCommitAuthEpoch(capturedEpoch, this.authEpoch)) {
            this.transition("auth_ok");
          }
        } else if (canCommitAuthEpoch(capturedEpoch, this.authEpoch)) {
          this.transition("auth_fail");
        }

        return loginSuccess;
      } catch (error) {
        log.error(`❌ Setup failed: ${error}`);
        this.transition("auth_fail");
        return false;
      } finally {
        if (context) {
          try {
            await context.close();
          } catch {
            // Ignore close failure
          }
        }
      }
    })().finally(() => {
      this.inFlightAuth = null;
    });

    this.inFlightAuth = run;
    return run;
  }

  /**
   * Clear ALL authentication data for account switching and bump authEpoch so
   * any concurrent in-flight login cannot overwrite the cleared state.
   */
  async clearAllAuthData(): Promise<void> {
    this.authEpoch++;
    this.transition("clear_auth");
    log.warning("🗑️  Clearing ALL authentication data for account switch...");

    await this.withPersistenceLock(async () => {
      let deletedCount = 0;

      try {
        const files = await fsp.readdir(this.browserStateDir);
        for (const file of files) {
          if (file.endsWith(".json")) {
            const full = path.join(this.browserStateDir, file);
            if (await safeRemoveConfined(full, this.browserStateDir)) {
              deletedCount++;
            }
          }
        }
      } catch (error) {
        log.warning(`  ⚠️  Could not delete state files: ${error}`);
      }

      try {
        if (existsSync(this.chromeProfileDir)) {
          const removed = await safeRemoveConfined(
            this.chromeProfileDir,
            path.dirname(this.chromeProfileDir)
          );
          if (removed) {
            deletedCount++;
          }
        }
      } catch (error) {
        log.warning(`  ⚠️  Could not delete Chrome profile: ${error}`);
      }

      log.info(`✅ Auth data cleared (${deletedCount} items, epoch=${this.authEpoch})`);
    });
  }

  async clearState(): Promise<boolean> {
    this.authEpoch++;
    this.transition("clear_auth");
    return this.withPersistenceLock(async () => {
      try {
        for (const target of [this.stateFilePath, this.sessionFilePath]) {
          try {
            await safeRemoveConfined(target, this.browserStateDir);
          } catch {
            // Ignore missing file
          }
        }
        log.success("✅ Authentication state cleared");
        return true;
      } catch (error) {
        log.error(`❌ Failed to clear state: ${error}`);
        return false;
      }
    });
  }

  async hardResetState(): Promise<boolean> {
    this.authEpoch++;
    this.transition("reset");
    return this.withPersistenceLock(async () => {
      try {
        let deletedCount = 0;
        try {
          const files = await fsp.readdir(this.browserStateDir);
          for (const file of files) {
            const target = path.join(this.browserStateDir, file);
            if (await safeRemoveConfined(target, this.browserStateDir)) {
              deletedCount++;
            }
          }
        } catch {
          // Directory may not exist
        }
        log.success(`✅ Hard reset complete: ${deletedCount} items deleted`);
        return true;
      } catch (error) {
        log.error(`❌ Hard reset failed: ${error}`);
        return false;
      }
    });
  }
}
