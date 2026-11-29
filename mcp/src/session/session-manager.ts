/**
 * Session Manager
 *
 * Manages multiple parallel browser sessions for NotebookLM with:
 * - Synchronous capacity reservation via core/session-lifecycle.ts (`decideSessionAdmission`)
 *   BEFORE any `await`, strictly enforcing `active + pending <= maxSessions`
 * - Per-sessionId async serialization queue (`sessionQueues`) + atomic slot swap across
 *   delete+close+recreate so concurrent same-ID URL replacements cannot double-reserve,
 *   breach maxSessions, overwrite active sessions, or leak orphans
 * - Single-flight drain-looping `closeAllSessions({ shutdown })` awaiting ALL tracked
 *   in-flight operations (`inFlightOps`) so zero orphans can survive shutdown
 * - Per-call `BrowserOptions` / `overrideHeadless` forwarding via `applyBrowserOptions`
 *   without mutating global `CONFIG`
 * - Strict NotebookLM HTTPS URL validation on all sessions
 */

import { randomBytes } from "node:crypto";
import { AuthManager } from "../auth/auth-manager.js";
import { BrowserSession } from "./browser-session.js";
import { SharedContextManager } from "./shared-context-manager.js";
import {
  applyBrowserOptions,
  CONFIG,
  type BrowserOptions,
  type Config,
} from "../config.js";
import { log } from "../utils/logger.js";
import type { SessionInfo } from "../types.js";
import { decideSessionAdmission } from "../core/session-lifecycle.js";
import {
  isValidSessionId,
  validateUrlForProfile,
} from "../core/security-policy.js";

export type SessionFactory = (
  sessionId: string,
  sharedContextManager: SharedContextManager,
  authManager: AuthManager,
  notebookUrl: string
) => BrowserSession;

export interface SessionManagerOptions {
  readonly sharedContextManager?: SharedContextManager;
  readonly sessionFactory?: SessionFactory;
  readonly maxSessions?: number;
  readonly sessionTimeout?: number;
  readonly enableCleanupTimer?: boolean;
}

export class SessionManager {
  private authManager: AuthManager;
  private sharedContextManager: SharedContextManager;
  private sessionFactory: SessionFactory;
  private sessions: Map<string, BrowserSession> = new Map();
  private reservedIds: Set<string> = new Set();
  private sessionQueues: Map<string, Promise<unknown>> = new Map();
  private inFlightOps: Set<Promise<unknown>> = new Set();
  private maxSessions: number;
  private sessionTimeout: number;
  private cleanupInterval?: NodeJS.Timeout;
  private closing = false;
  private closed = false;
  private pendingShutdown = false;
  private modeSwitchPromise: Promise<void> | null = null;
  private closeAllPromise: Promise<void> | null = null;

  constructor(authManager: AuthManager, options: SessionManagerOptions = {}) {
    this.authManager = authManager;
    this.sharedContextManager =
      options.sharedContextManager ?? new SharedContextManager(authManager);
    this.sessionFactory =
      options.sessionFactory ??
      ((id, ctxMgr, authMgr, url) => new BrowserSession(id, ctxMgr, authMgr, url));
    this.maxSessions = options.maxSessions ?? CONFIG.maxSessions;
    this.sessionTimeout = options.sessionTimeout ?? CONFIG.sessionTimeout;

    log.info("🎯 SessionManager initialized");
    log.info(`  Max sessions: ${this.maxSessions}`);
    log.info(
      `  Timeout: ${this.sessionTimeout}s (${Math.floor(this.sessionTimeout / 60)} minutes)`
    );

    if (options.enableCleanupTimer !== false) {
      const cleanupIntervalSeconds = Math.max(
        60,
        Math.min(Math.floor(this.sessionTimeout / 2), 300)
      );
      this.cleanupInterval = setInterval(() => {
        this.cleanupInactiveSessions().catch((error) => {
          log.warning(`⚠️  Error during automatic session cleanup: ${error}`);
        });
      }, cleanupIntervalSeconds * 1000);
      this.cleanupInterval.unref();
    }
  }

  private generateSessionId(): string {
    return randomBytes(4).toString("hex");
  }

  getPendingCount(): number {
    return this.reservedIds.size;
  }

  isClosed(): boolean {
    return this.closed;
  }

  private resolveVisibilityOverride(
    overrideHeadless?: boolean,
    browserOptions?: BrowserOptions
  ): boolean | undefined {
    if (overrideHeadless !== undefined) {
      return overrideHeadless;
    }
    if (browserOptions?.show !== undefined) {
      return browserOptions.show;
    }
    if (browserOptions?.headless !== undefined) {
      return !browserOptions.headless;
    }
    return undefined;
  }

  private registerSessionOp<T>(sessionId: string, op: Promise<T>): Promise<T> {
    this.sessionQueues.set(sessionId, op);
    this.inFlightOps.add(op);
    const cleanup = () => {
      this.inFlightOps.delete(op);
      if (this.sessionQueues.get(sessionId) === op) {
        this.sessionQueues.delete(sessionId);
      }
    };
    op.then(cleanup, cleanup);
    return op;
  }

  /**
   * Synchronous admission/reservation followed by async browser initialization
   * for a single serialized turn on `resolvedId`.
   */
  private runSerializedGetOrCreate(
    resolvedId: string,
    targetUrl: string,
    resolvedShowBrowser: boolean | undefined,
    effectiveConfig: Config
  ): Promise<BrowserSession> {
    if (this.closing || this.closed) {
      return Promise.reject(new Error("SessionManager is closing or closed"));
    }

    const existing = this.sessions.get(resolvedId);
    if (existing) {
      if (existing.notebookUrl === targetUrl) {
        if (
          effectiveConfig !== CONFIG &&
          typeof existing.setRuntimeConfig === "function"
        ) {
          existing.setRuntimeConfig(effectiveConfig, resolvedShowBrowser);
        }
        existing.updateActivity();
        log.success(`♻️  Reusing existing session ${resolvedId}`);
        return Promise.resolve(existing);
      }

      // Same-ID URL replacement: atomically transfer slot from `sessions` -> `reservedIds`
      // SYNCHRONOUSLY before awaiting `existing.close()` so active + pending never drops
      // and no concurrent caller can double-reserve or breach maxSessions.
      log.warning(`♻️  Replacing session ${resolvedId} with new notebook URL`);
      this.sessions.delete(resolvedId);
      this.reservedIds.add(resolvedId);

      return this.completeReservedCreation(
        resolvedId,
        targetUrl,
        resolvedShowBrowser,
        effectiveConfig,
        existing
      );
    }

    // Synchronous capacity gate BEFORE any await!
    const evictableCandidates = this.getEvictableSessionIds();
    const decision = decideSessionAdmission(
      this.sessions.size,
      this.reservedIds.size,
      this.maxSessions,
      this.closing || this.closed,
      evictableCandidates.length
    );

    if (decision === "reject_closing") {
      return Promise.reject(new Error("SessionManager is closing or closed"));
    }
    if (decision === "reject_capacity") {
      return Promise.reject(
        new Error(
          `Max sessions (${this.maxSessions}) reached and no evictable sessions available`
        )
      );
    }

    let evictedSession: BrowserSession | null = null;
    if (decision === "evict_then_admit") {
      const oldestId = evictableCandidates[0];
      evictedSession = this.sessions.get(oldestId) ?? null;
      this.sessions.delete(oldestId);
      log.warning(`🗑️  Evicting oldest session ${oldestId} to free capacity`);
    }

    // Reserve slot SYNCHRONOUSLY before awaiting eviction or browser init
    this.reservedIds.add(resolvedId);

    return this.completeReservedCreation(
      resolvedId,
      targetUrl,
      resolvedShowBrowser,
      effectiveConfig,
      evictedSession
    );
  }

  private completeReservedCreation(
    resolvedId: string,
    targetUrl: string,
    resolvedShowBrowser: boolean | undefined,
    effectiveConfig: Config,
    sessionToCloseFirst: BrowserSession | null
  ): Promise<BrowserSession> {
    return (async (): Promise<BrowserSession> => {
      if (sessionToCloseFirst) {
        try {
          await sessionToCloseFirst.close();
        } catch (error) {
          log.warning(`  ⚠️  Error closing replaced/evicted session: ${error}`);
        }
      }

      if (this.closing || this.closed) {
        throw new Error("SessionManager closed before session initialization");
      }

      await this.sharedContextManager.getOrCreateContext(
        resolvedShowBrowser,
        effectiveConfig !== CONFIG ? effectiveConfig : undefined
      );

      if (this.closing || this.closed) {
        throw new Error("SessionManager closed during context initialization");
      }

      const session = this.sessionFactory(
        resolvedId,
        this.sharedContextManager,
        this.authManager,
        targetUrl
      );

      try {
        await session.init({
          overrideHeadless: resolvedShowBrowser,
          config: effectiveConfig,
        });
      } catch (err) {
        await session.close().catch(() => undefined);
        throw err;
      }

      // Final shutdown gate before committing session to active map
      if (this.closing || this.closed) {
        await session.close().catch(() => undefined);
        throw new Error("SessionManager closed while session was initializing");
      }

      // Defensive guard: never silently overwrite an existing active session
      const unexpectedExisting = this.sessions.get(resolvedId);
      if (unexpectedExisting && unexpectedExisting !== session) {
        await unexpectedExisting.close().catch(() => undefined);
      }

      this.sessions.set(resolvedId, session);
      log.success(
        `✅ Session ${resolvedId} created (${this.sessions.size}/${this.maxSessions} active)`
      );
      return session;
    })().finally(() => {
      this.reservedIds.delete(resolvedId);
    });
  }

  /**
   * Get existing session or create a new one with synchronous capacity admission
   * and per-sessionId serialization across concurrent replacements.
   */
  getOrCreateSession(
    sessionId?: string,
    notebookUrl?: string,
    overrideHeadless?: boolean,
    browserOptions?: BrowserOptions
  ): Promise<BrowserSession> {
    if (this.closing || this.closed) {
      return Promise.reject(new Error("SessionManager is closing or closed"));
    }

    const rawUrl = (notebookUrl || CONFIG.notebookUrl || "").trim();
    if (!rawUrl) {
      return Promise.reject(new Error("Notebook URL is required to create a session"));
    }
    const urlCheck = validateUrlForProfile(rawUrl, "notebooklm");
    if (!urlCheck.ok || !urlCheck.normalizedUrl) {
      return Promise.reject(new Error(urlCheck.error || "Invalid NotebookLM URL"));
    }
    const targetUrl = urlCheck.normalizedUrl;

    if (sessionId !== undefined && !isValidSessionId(sessionId)) {
      return Promise.reject(new Error("Invalid session ID format"));
    }

    const resolvedId = sessionId ?? this.generateSessionId();
    const resolvedShowBrowser = this.resolveVisibilityOverride(
      overrideHeadless,
      browserOptions
    );
    const effectiveConfig =
      browserOptions !== undefined || resolvedShowBrowser !== undefined
        ? applyBrowserOptions(browserOptions, resolvedShowBrowser)
        : CONFIG;

    const needsModeSwitch =
      resolvedShowBrowser !== undefined &&
      this.sharedContextManager.needsHeadlessModeChange(resolvedShowBrowser);

    if (needsModeSwitch) {
      if (!this.modeSwitchPromise) {
        log.warning(
          "🔄 Browser visibility changed - closing sessions to recreate browser context..."
        );
        this.modeSwitchPromise = this.closeAllSessions({ shutdown: false }).finally(
          () => {
            this.modeSwitchPromise = null;
          }
        );
      }
      const modeWait = this.modeSwitchPromise;
      const priorAfterSwitch = this.sessionQueues.get(resolvedId);
      const op = (async (): Promise<BrowserSession> => {
        await modeWait;
        if (priorAfterSwitch) {
          await priorAfterSwitch.catch(() => undefined);
        }
        return this.runSerializedGetOrCreate(
          resolvedId,
          targetUrl,
          resolvedShowBrowser,
          effectiveConfig
        );
      })();
      return this.registerSessionOp(resolvedId, op);
    }

    // If another operation is already in-flight for the EXACT same sessionId,
    // serialize behind it so we never double-reserve, overwrite pendingSessions,
    // or leak an unclosed orphan session.
    const prior = this.sessionQueues.get(resolvedId);
    if (prior) {
      const chained = prior
        .then(
          () => undefined,
          () => undefined
        )
        .then(() =>
          this.runSerializedGetOrCreate(
            resolvedId,
            targetUrl,
            resolvedShowBrowser,
            effectiveConfig
          )
        );
      return this.registerSessionOp(resolvedId, chained);
    }

    // Fast path for uncontended sessionId: runs capacity check & slot reservation SYNCHRONOUSLY!
    const op = this.runSerializedGetOrCreate(
      resolvedId,
      targetUrl,
      resolvedShowBrowser,
      effectiveConfig
    );
    return this.registerSessionOp(resolvedId, op);
  }

  private getEvictableSessionIds(): string[] {
    const candidates: Array<{ id: string; createdAt: number }> = [];
    for (const [id, session] of this.sessions.entries()) {
      const state = typeof session.getState === "function" ? session.getState() : "ready";
      if (state !== "busy") {
        candidates.push({ id, createdAt: session.createdAt });
      }
    }
    candidates.sort((a, b) => a.createdAt - b.createdAt);
    return candidates.map((c) => c.id);
  }

  getSession(sessionId: string): BrowserSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  async closeSession(sessionId: string): Promise<boolean> {
    const prior = this.sessionQueues.get(sessionId);
    const runClose = async (): Promise<boolean> => {
      if (prior) {
        await prior.catch(() => undefined);
      }
      const session = this.sessions.get(sessionId);
      if (!session) {
        log.warning(`⚠️  Session ${sessionId} not found`);
        return false;
      }

      this.sessions.delete(sessionId);
      try {
        await session.close();
      } catch (error) {
        log.warning(`  ⚠️  Error closing session ${sessionId}: ${error}`);
      }

      log.success(
        `✅ Session ${sessionId} closed (${this.sessions.size}/${this.maxSessions} active)`
      );
      return true;
    };

    return this.registerSessionOp(sessionId, runClose());
  }

  async closeSessionsForNotebook(url: string): Promise<number> {
    let closedCount = 0;

    for (const [sessionId, session] of Array.from(this.sessions.entries())) {
      if (session.notebookUrl === url) {
        const closed = await this.closeSession(sessionId);
        if (closed) {
          closedCount++;
        }
      }
    }

    return closedCount;
  }

  async cleanupInactiveSessions(): Promise<number> {
    const inactiveIds: string[] = [];

    for (const [sessionId, session] of this.sessions.entries()) {
      const state = typeof session.getState === "function" ? session.getState() : "ready";
      if (state !== "busy" && session.isExpired(this.sessionTimeout)) {
        inactiveIds.push(sessionId);
      }
    }

    if (inactiveIds.length === 0) {
      return 0;
    }

    let cleaned = 0;
    for (const sessionId of inactiveIds) {
      if (await this.closeSession(sessionId)) {
        cleaned++;
      }
    }

    log.success(
      `✅ Cleaned up ${cleaned} inactive session(s) (${this.sessions.size}/${this.maxSessions} active)`
    );
    return cleaned;
  }

  /**
   * Close all sessions and the shared context.
   * Single-flight drain-looping across ALL tracked in-flight operations so concurrent
   * `{ shutdown: false }` and `{ shutdown: true }` calls never return early with orphans.
   */
  async closeAllSessions(options: { readonly shutdown?: boolean } = {}): Promise<void> {
    const shutdown = options.shutdown ?? true;

    this.closing = true;
    if (shutdown) {
      this.pendingShutdown = true;
      this.closed = true;
      if (this.cleanupInterval) {
        clearInterval(this.cleanupInterval);
        this.cleanupInterval = undefined;
      }
    }

    if (this.closeAllPromise) {
      await this.closeAllPromise;
      if (this.pendingShutdown) {
        await this.sharedContextManager.closeContext({ shutdown: true });
      }
      return;
    }

    const drain = async (): Promise<void> => {
      // Drain ALL in-flight async operations (replacements, creations, closes) AND active sessions
      while (this.inFlightOps.size > 0 || this.sessions.size > 0) {
        if (this.inFlightOps.size > 0) {
          await Promise.allSettled(Array.from(this.inFlightOps));
        }

        if (this.sessions.size > 0) {
          const activeEntries = Array.from(this.sessions.entries());
          this.sessions.clear();
          for (const [sessionId, session] of activeEntries) {
            try {
              await session.close();
            } catch (error) {
              log.warning(`  ⚠️  Error closing ${sessionId}: ${error}`);
            }
          }
        }
      }

      await this.sharedContextManager.closeContext({
        shutdown: this.pendingShutdown || shutdown,
      });

      if (!this.pendingShutdown && !this.closed) {
        this.closing = false;
      }

      log.success("✅ All sessions closed");
    };

    this.closeAllPromise = drain().finally(() => {
      this.closeAllPromise = null;
    });

    await this.closeAllPromise;
  }

  getAllSessionsInfo(): SessionInfo[] {
    return Array.from(this.sessions.values()).map((session) => session.getInfo());
  }

  getStats(): {
    active_sessions: number;
    pending_sessions: number;
    max_sessions: number;
    session_timeout: number;
    oldest_session_seconds: number;
    total_messages: number;
  } {
    const sessionsInfo = this.getAllSessionsInfo();

    const totalMessages = sessionsInfo.reduce(
      (sum, info) => sum + info.message_count,
      0
    );
    const oldestSessionSeconds = Math.max(
      ...sessionsInfo.map((info) => info.age_seconds),
      0
    );

    return {
      active_sessions: sessionsInfo.length,
      pending_sessions: this.reservedIds.size,
      max_sessions: this.maxSessions,
      session_timeout: this.sessionTimeout,
      oldest_session_seconds: oldestSessionSeconds,
      total_messages: totalMessages,
    };
  }
}
