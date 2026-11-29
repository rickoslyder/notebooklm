/**
 * Session Manager
 *
 * Manages multiple parallel browser sessions for NotebookLM with:
 * - Synchronous capacity reservation via core/session-lifecycle.ts (`decideSessionAdmission`)
 *   BEFORE any `await`, strictly enforcing `active + pending <= maxSessions`
 * - Clean `closing` / `closed` gate awaiting all in-flight session startups so
 *   `closeAllSessions()` leaves ZERO orphan sessions or browsers
 * - Separation of visibility-mode switches (`shutdown: false`, preserves cleanup timer)
 *   from terminal server shutdown (`shutdown: true`, clears timer & permanently closes)
 * - Strict NotebookLM HTTPS URL validation on all sessions
 */

import { randomBytes } from "node:crypto";
import { AuthManager } from "../auth/auth-manager.js";
import { BrowserSession } from "./browser-session.js";
import { SharedContextManager } from "./shared-context-manager.js";
import { CONFIG } from "../config.js";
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
  private pendingSessions: Map<string, Promise<BrowserSession>> = new Map();
  private reservedIds: Set<string> = new Set();
  private maxSessions: number;
  private sessionTimeout: number;
  private cleanupInterval?: NodeJS.Timeout;
  private closing = false;
  private closed = false;
  private modeSwitchPromise: Promise<void> | null = null;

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

  /**
   * Get existing session or create a new one with synchronous capacity admission.
   */
  async getOrCreateSession(
    sessionId?: string,
    notebookUrl?: string,
    overrideHeadless?: boolean
  ): Promise<BrowserSession> {
    if (this.closing || this.closed) {
      throw new Error("SessionManager is closing or closed");
    }

    const rawUrl = (notebookUrl || CONFIG.notebookUrl || "").trim();
    if (!rawUrl) {
      throw new Error("Notebook URL is required to create a session");
    }
    const urlCheck = validateUrlForProfile(rawUrl, "notebooklm");
    if (!urlCheck.ok || !urlCheck.normalizedUrl) {
      throw new Error(urlCheck.error || "Invalid NotebookLM URL");
    }
    const targetUrl = urlCheck.normalizedUrl;

    if (sessionId !== undefined && !isValidSessionId(sessionId)) {
      throw new Error("Invalid session ID format");
    }

    const resolvedId = sessionId ?? this.generateSessionId();

    // Serialize headless visibility mode switch cleanly without killing the cleanup timer
    if (
      overrideHeadless !== undefined &&
      this.sharedContextManager.needsHeadlessModeChange(overrideHeadless)
    ) {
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
      await this.modeSwitchPromise;
      if (this.closing || this.closed) {
        throw new Error("SessionManager is closing or closed");
      }
    }

    // Join in-flight creation for the same sessionId
    const inFlight = this.pendingSessions.get(resolvedId);
    if (inFlight) {
      const existing = await inFlight;
      if (existing.notebookUrl === targetUrl && !this.closing && !this.closed) {
        existing.updateActivity();
        return existing;
      }
    }

    // Reuse existing session if found
    const existing = this.sessions.get(resolvedId);
    if (existing) {
      if (existing.notebookUrl !== targetUrl) {
        log.warning(`♻️  Replacing session ${resolvedId} with new notebook URL`);
        this.sessions.delete(resolvedId);
        try {
          await existing.close();
        } catch (error) {
          log.warning(`  ⚠️  Error closing replaced session ${resolvedId}: ${error}`);
        }
      } else {
        existing.updateActivity();
        log.success(`♻️  Reusing existing session ${resolvedId}`);
        return existing;
      }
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
      throw new Error("SessionManager is closing or closed");
    }
    if (decision === "reject_capacity") {
      throw new Error(
        `Max sessions (${this.maxSessions}) reached and no evictable sessions available`
      );
    }

    // Reserve slot SYNCHRONOUSLY before awaiting eviction or browser init
    let evictedSession: BrowserSession | null = null;
    if (decision === "evict_then_admit") {
      const oldestId = evictableCandidates[0];
      evictedSession = this.sessions.get(oldestId) ?? null;
      this.sessions.delete(oldestId);
      log.warning(`🗑️  Evicting oldest session ${oldestId} to free capacity`);
    }

    this.reservedIds.add(resolvedId);

    const creationPromise = (async (): Promise<BrowserSession> => {
      if (evictedSession) {
        try {
          await evictedSession.close();
        } catch (error) {
          log.warning(`  ⚠️  Error closing evicted session: ${error}`);
        }
      }

      if (this.closing || this.closed) {
        throw new Error("SessionManager closed before session initialization");
      }

      await this.sharedContextManager.getOrCreateContext(overrideHeadless);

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
        await session.init();
      } catch (err) {
        await session.close().catch(() => undefined);
        throw err;
      }

      // Final shutdown gate before committing session to active map
      if (this.closing || this.closed) {
        await session.close().catch(() => undefined);
        throw new Error("SessionManager closed while session was initializing");
      }

      this.sessions.set(resolvedId, session);
      log.success(
        `✅ Session ${resolvedId} created (${this.sessions.size}/${this.maxSessions} active)`
      );
      return session;
    })().finally(() => {
      this.reservedIds.delete(resolvedId);
      this.pendingSessions.delete(resolvedId);
    });

    this.pendingSessions.set(resolvedId, creationPromise);
    return creationPromise;
  }

  private getEvictableSessionIds(): string[] {
    const candidates: Array<{ id: string; createdAt: number }> = [];
    for (const [id, session] of this.sessions.entries()) {
      if (session.getState() !== "busy") {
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
  }

  async closeSessionsForNotebook(url: string): Promise<number> {
    let closedCount = 0;

    for (const [sessionId, session] of Array.from(this.sessions.entries())) {
      if (session.notebookUrl === url) {
        this.sessions.delete(sessionId);
        try {
          await session.close();
        } catch (error) {
          log.warning(`  ⚠️  Error closing ${sessionId}: ${error}`);
        } finally {
          closedCount++;
        }
      }
    }

    return closedCount;
  }

  async cleanupInactiveSessions(): Promise<number> {
    const inactiveIds: string[] = [];

    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.getState() !== "busy" && session.isExpired(this.sessionTimeout)) {
        inactiveIds.push(sessionId);
      }
    }

    if (inactiveIds.length === 0) {
      return 0;
    }

    let cleaned = 0;
    for (const sessionId of inactiveIds) {
      const session = this.sessions.get(sessionId);
      if (!session) continue;
      this.sessions.delete(sessionId);
      try {
        await session.close();
      } catch (error) {
        log.warning(`  ⚠️  Error cleaning up ${sessionId}: ${error}`);
      } finally {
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
   * - shutdown: true (default) permanently closes the manager and clears the cleanup timer.
   * - shutdown: false (used for headless mode switch / re_auth) closes sessions & releases
   *   the shared context while keeping the manager reusable and cleanup timer alive.
   */
  async closeAllSessions(options: { readonly shutdown?: boolean } = {}): Promise<void> {
    const shutdown = options.shutdown ?? true;

    this.closing = true;
    if (shutdown) {
      this.closed = true;
      if (this.cleanupInterval) {
        clearInterval(this.cleanupInterval);
        this.cleanupInterval = undefined;
      }
    }

    // Await all in-flight session creations so none can finish after close
    const pendingSnapshot = Array.from(this.pendingSessions.values());
    if (pendingSnapshot.length > 0) {
      await Promise.allSettled(pendingSnapshot);
    }

    // Drain and close every active session
    const activeEntries = Array.from(this.sessions.entries());
    this.sessions.clear();

    for (const [sessionId, session] of activeEntries) {
      try {
        await session.close();
      } catch (error) {
        log.warning(`  ⚠️  Error closing ${sessionId}: ${error}`);
      }
    }

    await this.sharedContextManager.closeContext({ shutdown });

    if (!shutdown && !this.closed) {
      this.closing = false;
    }

    log.success("✅ All sessions closed");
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
