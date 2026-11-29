/**
 * Canonical Pure Auth Lifecycle & API Retryability Tables (Layer 0)
 *
 * ZERO I/O imports. Live-called by AuthManager, NotebookLMAPIClient, and
 * http-safe, and exported directly to Lean 4 for formal verification.
 */

export const AUTH_STATES = [
  "unauthenticated",
  "authenticating",
  "authenticated",
  "expired",
  "failed",
] as const;

export type AuthState = (typeof AUTH_STATES)[number];

export const AUTH_EVENTS = [
  "begin_auth",
  "auth_ok",
  "auth_fail",
  "cookies_expired",
  "clear_auth",
  "reset",
] as const;

export type AuthEvent = (typeof AUTH_EVENTS)[number];

export const AUTH_TRANSITIONS: Readonly<
  Record<AuthState, Readonly<Partial<Record<AuthEvent, AuthState>>>>
> = {
  unauthenticated: {
    begin_auth: "authenticating",
    clear_auth: "unauthenticated",
    reset: "unauthenticated",
  },
  authenticating: {
    auth_ok: "authenticated",
    auth_fail: "failed",
    clear_auth: "unauthenticated",
    reset: "unauthenticated",
  },
  authenticated: {
    begin_auth: "authenticating",
    cookies_expired: "expired",
    clear_auth: "unauthenticated",
    reset: "unauthenticated",
  },
  expired: {
    begin_auth: "authenticating",
    clear_auth: "unauthenticated",
    reset: "unauthenticated",
  },
  failed: {
    begin_auth: "authenticating",
    clear_auth: "unauthenticated",
    reset: "unauthenticated",
  },
} as const;

export function nextAuthState(state: AuthState, event: AuthEvent): AuthState | null {
  const row = AUTH_TRANSITIONS[state];
  if (!Object.hasOwn(row, event)) {
    return null;
  }
  return row[event] ?? null;
}

/**
 * Epoch guard preventing stale concurrent auth refresh from overwriting
 * a newer logout, reset, or account-switch epoch.
 */
export function canCommitAuthEpoch(writeEpoch: number, currentEpoch: number): boolean {
  return Number.isInteger(writeEpoch) &&
    Number.isInteger(currentEpoch) &&
    currentEpoch >= 0 &&
    writeEpoch === currentEpoch;
}

export const CRITICAL_GOOGLE_COOKIE_NAMES = [
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "OSID",
  "__Secure-OSID",
  "__Secure-1PSID",
  "__Secure-3PSID",
] as const;

export const API_ERROR_KINDS = [
  "ok",
  "rate_limited",
  "auth_expired",
  "transient_network",
  "server_5xx",
  "bad_request",
  "not_found",
  "policy_blocked",
  "oversized_response",
  "parse_error",
] as const;

export type ApiErrorKind = (typeof API_ERROR_KINDS)[number];

export interface ApiErrorPolicyEntry {
  readonly retryable: boolean;
  readonly requiresReauth: boolean;
  readonly terminalForRequest: boolean;
}

export const API_ERROR_POLICY: Readonly<Record<ApiErrorKind, ApiErrorPolicyEntry>> = {
  ok: { retryable: false, requiresReauth: false, terminalForRequest: false },
  rate_limited: { retryable: false, requiresReauth: false, terminalForRequest: true },
  auth_expired: { retryable: false, requiresReauth: true, terminalForRequest: true },
  transient_network: { retryable: true, requiresReauth: false, terminalForRequest: false },
  server_5xx: { retryable: true, requiresReauth: false, terminalForRequest: false },
  bad_request: { retryable: false, requiresReauth: false, terminalForRequest: true },
  not_found: { retryable: false, requiresReauth: false, terminalForRequest: true },
  policy_blocked: { retryable: false, requiresReauth: false, terminalForRequest: true },
  oversized_response: { retryable: false, requiresReauth: false, terminalForRequest: true },
  parse_error: { retryable: false, requiresReauth: false, terminalForRequest: true },
} as const;

export function classifyHttpStatus(status: number): ApiErrorKind {
  if (status >= 200 && status < 300) return "ok";
  if (status === 401 || status === 403) return "auth_expired";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status < 600) return "server_5xx";
  if (status >= 400 && status < 500) return "bad_request";
  return "transient_network";
}

export function getApiErrorPolicy(kind: ApiErrorKind): ApiErrorPolicyEntry {
  return API_ERROR_POLICY[kind];
}
