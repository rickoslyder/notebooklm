/**
 * Shared Context Manager with Persistent Chrome Profile
 *
 * Enforces canonical ContextState transitions from core/session-lifecycle.ts:
 * - Single-flight context initialization (zero duplicate browser launches)
 * - Explicit closing/shutdown gate awaiting any in-flight init and closing
 *   its browser so zero orphan contexts can ever leak
 * - Symlink-safe isolated profile cleanup via primitives/fs-safe.ts
 */

import type { BrowserContext } from "patchright";
import { chromium } from "patchright";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { CONFIG, type Config } from "../config.js";
import { log } from "../utils/logger.js";
import { AuthManager } from "../auth/auth-manager.js";
import {
  isTerminalContextState,
  nextContextState,
  type ContextEvent,
  type ContextState,
} from "../core/session-lifecycle.js";
import { safeRemoveConfined } from "../primitives/fs-safe.js";

export type LaunchPersistentOptions = Parameters<
  typeof chromium.launchPersistentContext
>[1];

export type ContextLauncher = (
  userDataDir: string,
  options: LaunchPersistentOptions
) => Promise<BrowserContext>;

export interface SharedContextManagerOptions {
  readonly launcher?: ContextLauncher;
  readonly chromeProfileDir?: string;
  readonly chromeInstancesDir?: string;
  readonly cleanupInstancesOnStartup?: boolean;
  readonly cleanupInstancesOnShutdown?: boolean;
}

export class SharedContextManager {
  private authManager: AuthManager;
  private launcher: ContextLauncher;
  private chromeProfileDir: string;
  private chromeInstancesDir: string;
  private cleanupInstancesOnShutdown: boolean;

  private state: ContextState = "idle";
  private globalContext: BrowserContext | null = null;
  private contextCreatedAt: number | null = null;
  private currentProfileDir: string | null = null;
  private isIsolatedProfile = false;
  private currentHeadlessMode: boolean | null = null;

  private initPromise: Promise<BrowserContext> | null = null;
  private initTargetHeadless: boolean | null = null;
  private closePromise: Promise<void> | null = null;
  private pendingShutdown = false;

  constructor(authManager: AuthManager, options: SharedContextManagerOptions = {}) {
    this.authManager = authManager;
    this.launcher =
      options.launcher ??
      ((userDataDir, launchOptions) =>
        chromium.launchPersistentContext(userDataDir, launchOptions));
    this.chromeProfileDir = options.chromeProfileDir ?? CONFIG.chromeProfileDir;
    this.chromeInstancesDir =
      options.chromeInstancesDir ?? CONFIG.chromeInstancesDir;
    this.cleanupInstancesOnShutdown =
      options.cleanupInstancesOnShutdown ?? CONFIG.cleanupInstancesOnShutdown;

    log.info("🌐 SharedContextManager initialized (PERSISTENT MODE)");
    log.info(`  Chrome Profile: ${this.chromeProfileDir}`);

    const cleanupOnStartup =
      options.cleanupInstancesOnStartup ?? CONFIG.cleanupInstancesOnStartup;
    if (cleanupOnStartup) {
      void this.pruneIsolatedProfiles("startup");
    }
  }

  getState(): ContextState {
    return this.state;
  }

  private transition(event: ContextEvent): ContextState {
    const next = nextContextState(this.state, event);
    if (next === null) {
      throw new Error(
        `Invalid context lifecycle transition: state=${this.state}, event=${event}`
      );
    }
    this.state = next;
    return next;
  }

  private resolveTargetHeadless(
    overrideHeadless?: boolean,
    effectiveConfig?: Config
  ): boolean {
    if (overrideHeadless !== undefined) {
      return !overrideHeadless;
    }
    if (effectiveConfig !== undefined) {
      return effectiveConfig.headless;
    }
    if (this.currentHeadlessMode !== null) {
      return this.currentHeadlessMode;
    }
    return CONFIG.headless;
  }

  /**
   * Single-flight context acquisition. Concurrent callers share one launch
   * promise; calls during closing/shutdown fail fast without spawning orphans.
   */
  async getOrCreateContext(
    overrideHeadless?: boolean,
    effectiveConfig?: Config
  ): Promise<BrowserContext> {
    while (true) {
      if (isTerminalContextState(this.state) || this.pendingShutdown) {
        throw new Error("SharedContextManager is permanently closed");
      }

      if (this.closePromise) {
        await this.closePromise;
        continue;
      }

      const desiredHeadless = this.resolveTargetHeadless(
        overrideHeadless,
        effectiveConfig
      );

      // If headless mode explicitly needs changing on an already-ready context, release first
      if (
        this.state === "ready" &&
        this.currentHeadlessMode !== null &&
        (overrideHeadless !== undefined || effectiveConfig !== undefined) &&
        this.currentHeadlessMode !== desiredHeadless
      ) {
        log.warning("🔄 Headless mode change detected - recreating browser context...");
        await this.closeContext({ shutdown: false });
        continue;
      }

      // Single-flight join if launch is already in progress
      if (this.initPromise) {
        if (this.initTargetHeadless === desiredHeadless) {
          return this.initPromise;
        }
        // Wait for current launch, then re-evaluate mode safely
        await this.initPromise.catch(() => undefined);
        continue;
      }

      // Reuse valid live context
      if (this.state === "ready" && this.globalContext) {
        if (!(await this.needsRecreation())) {
          // Re-verify state & desired headless after async cookie check
          if (
            this.state === "ready" &&
            this.globalContext &&
            (this.currentHeadlessMode === desiredHeadless ||
              (overrideHeadless === undefined && effectiveConfig === undefined))
          ) {
            return this.globalContext;
          }
          continue;
        }
        // Context needed recreation — re-evaluate loop cleanly (checks shutdown / initPromise / initTargetHeadless)
        continue;
      }

      if (
        isTerminalContextState(this.state) ||
        this.pendingShutdown ||
        this.state === "closing"
      ) {
        throw new Error("SharedContextManager is closing or closed");
      }

      this.transition("acquire");
      this.initTargetHeadless = desiredHeadless;

      const launchPromise = this.recreateContext(
        desiredHeadless,
        effectiveConfig
      ).finally(() => {
        this.initPromise = null;
        this.initTargetHeadless = null;
      });

      this.initPromise = launchPromise;
      return launchPromise;
    }
  }

  private async needsRecreation(): Promise<boolean> {
    if (!this.globalContext) {
      if (this.state === "ready") {
        this.transition("external_close");
      }
      return true;
    }

    try {
      await this.globalContext.cookies();
      return false;
    } catch {
      log.warning("  ⚠️  Context appears closed - will recreate");
      this.globalContext = null;
      this.contextCreatedAt = null;
      this.currentHeadlessMode = null;
      if (this.state === "ready") {
        this.transition("external_close");
      }
      return true;
    }
  }

  private async recreateContext(
    shouldBeHeadless: boolean,
    effectiveConfig?: Config
  ): Promise<BrowserContext> {
    if (this.globalContext) {
      try {
        await this.globalContext.close();
      } catch (error) {
        log.warning(`  ⚠️  Error closing old context: ${error}`);
      }
      this.globalContext = null;
    }

    const runtimeConfig = effectiveConfig ?? CONFIG;
    let launched: BrowserContext | null = null;
    try {
      const statePath = await this.authManager.getValidStatePath();
      const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH;

      const launchOptions: LaunchPersistentOptions = {
        headless: shouldBeHeadless,
        viewport: runtimeConfig.viewport,
        locale: "en-US",
        timezoneId: "Europe/Berlin",
        ...(statePath && { storageState: statePath }),
        ...(executablePath && { executablePath }),
        args: [
          "--disable-blink-features=AutomationControlled",
          "--disable-dev-shm-usage",
          "--no-first-run",
          "--no-default-browser-check",
        ],
      };

      const baseProfile = this.chromeProfileDir;
      const strategy = CONFIG.profileStrategy;

      try {
        if (strategy === "isolated") {
          const isolatedDir = await this.prepareIsolatedProfileDir(baseProfile);
          launched = await this.launcher(isolatedDir, launchOptions);
          this.currentProfileDir = isolatedDir;
          this.isIsolatedProfile = true;
        } else {
          launched = await this.launcher(baseProfile, launchOptions);
          this.currentProfileDir = baseProfile;
          this.isIsolatedProfile = false;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const isSingleton =
          /ProcessSingleton|SingletonLock|profile is already in use/i.test(msg);
        if (strategy === "single" || !isSingleton) {
          throw err;
        }
        log.warning(
          "⚠️  Base Chrome profile in use. Falling back to isolated per-instance profile..."
        );
        const isolatedDir = await this.prepareIsolatedProfileDir(baseProfile);
        launched = await this.launcher(isolatedDir, launchOptions);
        this.currentProfileDir = isolatedDir;
        this.isIsolatedProfile = true;
      }

      // CRITICAL: If closeContext/shutdown was requested while launching, immediately close
      // the freshly launched context so ZERO orphan browser can leak!
      if (this.state === "closing" || isTerminalContextState(this.state) || this.pendingShutdown) {
        try {
          await launched.close();
        } catch {
          // Ignore close error
        }
        throw new Error("Context closed while initialization was in progress");
      }

      this.globalContext = launched;
      this.contextCreatedAt = Date.now();
      this.currentHeadlessMode = shouldBeHeadless;

      try {
        launched.on("close", () => {
          if (this.globalContext === launched) {
            this.globalContext = null;
            this.contextCreatedAt = null;
            this.currentHeadlessMode = null;
            if (this.state === "ready" || this.state === "initializing") {
              this.transition("external_close");
            }
          }
        });
      } catch {
        // Mock contexts without EventEmitter are allowed
      }

      if (statePath) {
        try {
          await this.authManager.validateCookiesExpiry(launched);
        } catch (error) {
          log.warning(`  ⚠️  Could not validate auth state: ${error}`);
        }
      }

      // CRITICAL: Re-check shutdown/closing gate AFTER async cookie validation
      // so we never call transition("init_ok") when state transitioned to "closing"/"closed"!
      const stateAfterValidation = this.getState();
      if (
        stateAfterValidation === "closing" ||
        isTerminalContextState(stateAfterValidation) ||
        this.pendingShutdown ||
        this.globalContext !== launched
      ) {
        if (this.globalContext === launched) {
          this.globalContext = null;
          this.contextCreatedAt = null;
          this.currentHeadlessMode = null;
        }
        try {
          await launched.close();
        } catch {
          // Ignore close error
        }
        throw new Error("Context closed while cookie validation was in progress");
      }

      this.transition("init_ok");
      log.success("✅ Persistent context ready!");
      return launched;
    } catch (error) {
      if (this.state === "initializing") {
        this.transition("init_fail");
      }
      throw error;
    }
  }

  /**
   * Close the shared context cleanly.
   * - shutdown: true (default) transitions permanently to `closed` (terminal).
   * - shutdown: false releases the current context and returns to `idle` for mode switch.
   */
  async closeContext(options: { readonly shutdown?: boolean } = {}): Promise<void> {
    const shutdown = options.shutdown ?? true;
    if (shutdown) {
      this.pendingShutdown = true;
    }

    if (isTerminalContextState(this.state)) {
      return;
    }

    if (this.closePromise) {
      await this.closePromise;
      if (shutdown && !isTerminalContextState(this.state)) {
        // Upgraded a non-shutdown release into a final shutdown
        this.transition("shutdown_req");
      }
      return;
    }

    const doClose = async (): Promise<void> => {
      if (this.state === "idle" || this.state === "failed") {
        this.transition(this.pendingShutdown ? "shutdown_req" : "release_req");
      } else if (this.state === "ready" || this.state === "initializing") {
        this.transition(this.pendingShutdown ? "shutdown_req" : "release_req");
      }

      // Wait for any in-flight browser launch to complete and clean itself up
      if (this.initPromise) {
        await this.initPromise.catch(() => undefined);
      }

      if (this.globalContext) {
        const ctx = this.globalContext;
        this.globalContext = null;
        this.contextCreatedAt = null;
        this.currentHeadlessMode = null;
        try {
          await ctx.close();
          log.success("✅ Persistent context closed");
        } catch (error) {
          log.error(`❌ Error closing context: ${error}`);
        }
      }

      if (this.cleanupInstancesOnShutdown) {
        try {
          if (this.isIsolatedProfile && this.currentProfileDir) {
            await this.safeRemoveIsolatedProfile(this.currentProfileDir);
            this.currentProfileDir = null;
            this.isIsolatedProfile = false;
          }
        } catch (err) {
          log.warning(`  ⚠️  Cleanup (self) failed: ${err}`);
        }
        try {
          await this.pruneIsolatedProfiles("shutdown");
        } catch (err) {
          log.warning(`  ⚠️  Cleanup (prune) failed: ${err}`);
        }
      }

      if (this.state === "closing") {
        this.transition(this.pendingShutdown ? "shutdown_done" : "release_done");
      } else if (this.pendingShutdown && !isTerminalContextState(this.state)) {
        this.transition("shutdown_req");
      }
    };

    this.closePromise = doClose().finally(() => {
      this.closePromise = null;
    });

    await this.closePromise;
  }

  private async prepareIsolatedProfileDir(baseProfile: string): Promise<string> {
    const stamp = `${process.pid}-${Date.now()}`;
    const dir = path.join(this.chromeInstancesDir, `instance-${stamp}`);
    try {
      await fsp.mkdir(dir, { recursive: true });
      if (CONFIG.cloneProfileOnIsolated && fs.existsSync(baseProfile)) {
        await fsp.cp(baseProfile, dir, {
          recursive: true,
          errorOnExist: false,
          force: true,
          filter: (src: string) => {
            const bn = path.basename(src);
            return !/^Singleton/i.test(bn) && !bn.endsWith(".lock") && !bn.endsWith(".tmp");
          },
        });
      }
    } catch (err) {
      log.warning(`  ⚠️  Could not prepare isolated profile: ${err}`);
    }
    return dir;
  }

  private async pruneIsolatedProfiles(phase: "startup" | "shutdown"): Promise<void> {
    const root = this.chromeInstancesDir;
    const entries: Array<{ path: string; mtimeMs: number }> = [];
    try {
      const names = await fsp.readdir(root, { withFileTypes: true });
      for (const d of names) {
        if (!d.isDirectory() || d.isSymbolicLink()) continue;
        const p = path.join(root, d.name);
        try {
          const st = await fsp.lstat(p);
          if (!st.isSymbolicLink()) {
            entries.push({ path: p, mtimeMs: st.mtimeMs });
          }
        } catch {
          // Ignore disappeared entry
        }
      }
    } catch {
      return;
    }

    if (entries.length === 0) return;

    const now = Date.now();
    const ttlMs = CONFIG.instanceProfileTtlHours * 3600 * 1000;
    const maxCount = Math.max(0, CONFIG.instanceProfileMaxCount);
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const toDelete: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const overTtl = ttlMs > 0 && now - e.mtimeMs > ttlMs;
      const overCount = i >= maxCount;
      const isCurrent =
        this.currentProfileDir !== null &&
        path.resolve(e.path) === path.resolve(this.currentProfileDir);
      if (!isCurrent && (overTtl || overCount)) {
        toDelete.push(e.path);
      }
    }

    if (toDelete.length === 0) return;
    log.info(`🧹 Pruning ${toDelete.length} isolated profile(s) (${phase})...`);
    for (const p of toDelete) {
      try {
        await this.safeRemoveIsolatedProfile(p);
      } catch (err) {
        log.warning(`  ⚠️  Failed to remove ${p}: ${err}`);
      }
    }
  }

  private async safeRemoveIsolatedProfile(dir: string): Promise<void> {
    if (path.resolve(dir) === path.resolve(this.chromeProfileDir)) {
      return;
    }
    await safeRemoveConfined(dir, this.chromeInstancesDir, { allowEqual: false });
  }

  getContextInfo(): {
    exists: boolean;
    state: ContextState;
    age_seconds?: number;
    age_hours?: number;
    fingerprint_id?: string;
    user_data_dir: string;
    persistent: boolean;
  } {
    if (!this.globalContext) {
      return {
        exists: false,
        state: this.state,
        user_data_dir: this.chromeProfileDir,
        persistent: true,
      };
    }

    const ageSeconds = this.contextCreatedAt
      ? (Date.now() - this.contextCreatedAt) / 1000
      : undefined;
    const ageHours = ageSeconds !== undefined ? ageSeconds / 3600 : undefined;

    return {
      exists: true,
      state: this.state,
      age_seconds: ageSeconds,
      age_hours: ageHours,
      fingerprint_id: this.getContextId(),
      user_data_dir: this.chromeProfileDir,
      persistent: true,
    };
  }

  getCurrentHeadlessMode(): boolean | null {
    return this.currentHeadlessMode;
  }

  needsHeadlessModeChange(overrideHeadless?: boolean): boolean {
    if (overrideHeadless === undefined || this.currentHeadlessMode === null) {
      return false;
    }
    return this.currentHeadlessMode !== !overrideHeadless;
  }

  private getContextId(): string {
    if (!this.globalContext) {
      return "none";
    }
    const guid = (this.globalContext as unknown as { _guid?: unknown })._guid;
    return `ctx-${typeof guid === "string" ? guid : "active"}`;
  }
}
