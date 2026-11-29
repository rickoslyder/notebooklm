/**
 * Canonical Pure Browser Context & Session Lifecycle State Machines (Layer 0)
 *
 * ZERO I/O imports. Live-called by SessionManager, SharedContextManager, and
 * BrowserSession, and exported directly to Lean 4 for formal verification.
 */

export const SESSION_STATES = [
  "idle",
  "initializing",
  "ready",
  "busy",
  "closing",
  "closed",
  "failed",
] as const;

export type SessionState = (typeof SESSION_STATES)[number];

export const SESSION_EVENTS = [
  "start",
  "init_ok",
  "init_fail",
  "begin_work",
  "end_work",
  "close_req",
  "close_done",
  "crash",
] as const;

export type SessionEvent = (typeof SESSION_EVENTS)[number];

export const SESSION_TRANSITIONS: Readonly<
  Record<SessionState, Readonly<Partial<Record<SessionEvent, SessionState>>>>
> = {
  idle: {
    start: "initializing",
    close_req: "closed",
  },
  initializing: {
    init_ok: "ready",
    init_fail: "failed",
    close_req: "closing",
    crash: "failed",
  },
  ready: {
    begin_work: "busy",
    close_req: "closing",
    crash: "failed",
  },
  busy: {
    end_work: "ready",
    close_req: "closing",
    crash: "failed",
  },
  closing: {
    init_ok: "closing",
    init_fail: "closed",
    end_work: "closing",
    close_done: "closed",
    crash: "closed",
  },
  closed: {},
  failed: {
    start: "initializing",
    close_req: "closing",
    close_done: "closed",
  },
} as const;

export function nextSessionState(
  state: SessionState,
  event: SessionEvent
): SessionState | null {
  const row = SESSION_TRANSITIONS[state];
  if (!Object.hasOwn(row, event)) {
    return null;
  }
  return row[event] ?? null;
}

export function isTerminalSessionState(state: SessionState): boolean {
  return state === "closed";
}

export function isLiveSessionState(state: SessionState): boolean {
  return state === "initializing" || state === "ready" || state === "busy";
}

export const CONTEXT_STATES = [
  "idle",
  "initializing",
  "ready",
  "closing",
  "closed",
  "failed",
] as const;

export type ContextState = (typeof CONTEXT_STATES)[number];

export const CONTEXT_EVENTS = [
  "acquire",
  "init_ok",
  "init_fail",
  "release_req",
  "release_done",
  "shutdown_req",
  "shutdown_done",
  "external_close",
] as const;

export type ContextEvent = (typeof CONTEXT_EVENTS)[number];

export const CONTEXT_TRANSITIONS: Readonly<
  Record<ContextState, Readonly<Partial<Record<ContextEvent, ContextState>>>>
> = {
  idle: {
    acquire: "initializing",
    release_req: "idle",
    shutdown_req: "closed",
  },
  initializing: {
    init_ok: "ready",
    init_fail: "failed",
    release_req: "closing",
    shutdown_req: "closing",
    external_close: "failed",
  },
  ready: {
    acquire: "ready",
    release_req: "closing",
    shutdown_req: "closing",
    external_close: "idle",
  },
  closing: {
    release_done: "idle",
    shutdown_done: "closed",
    init_fail: "idle",
    external_close: "idle",
  },
  closed: {},
  failed: {
    acquire: "initializing",
    release_req: "idle",
    shutdown_req: "closed",
  },
} as const;

export function nextContextState(
  state: ContextState,
  event: ContextEvent
): ContextState | null {
  const row = CONTEXT_TRANSITIONS[state];
  if (!Object.hasOwn(row, event)) {
    return null;
  }
  return row[event] ?? null;
}

export function isTerminalContextState(state: ContextState): boolean {
  return state === "closed";
}

export const ADMISSION_DECISIONS = [
  "admit",
  "evict_then_admit",
  "reject_closing",
  "reject_capacity",
] as const;

export type AdmissionDecision = (typeof ADMISSION_DECISIONS)[number];

/**
 * Pure synchronous capacity gate evaluated BEFORE any async browser work.
 * Guarantees activeCount + pendingCount never exceeds maxSessions.
 */
export function decideSessionAdmission(
  activeCount: number,
  pendingCount: number,
  maxSessions: number,
  isClosingOrClosed: boolean,
  evictableCount: number
): AdmissionDecision {
  if (isClosingOrClosed) {
    return "reject_closing";
  }
  if (maxSessions <= 0 || activeCount < 0 || pendingCount < 0) {
    return "reject_capacity";
  }
  const reserved = activeCount + pendingCount;
  if (reserved < maxSessions) {
    return "admit";
  }
  if (reserved === maxSessions && activeCount > 0 && evictableCount > 0) {
    return "evict_then_admit";
  }
  return "reject_capacity";
}
