#!/usr/bin/env node
/**
 * Live State-Table Exporter (TypeScript Layer 0 -> Lean 4.16.0)
 *
 * Directly imports LIVE production tables & pure functions from mcp/src/core/
 * using bare Node 22 native TypeScript execution (zero shadow copies).
 *
 * Usage:
 *   node scripts/export_state_tables.mjs          # regenerate Generated.lean
 *   node scripts/export_state_tables.mjs --check  # fail non-zero if drifted
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SESSION_STATES,
  SESSION_EVENTS,
  SESSION_TRANSITIONS,
  nextSessionState,
  isTerminalSessionState,
  isLiveSessionState,
  CONTEXT_STATES,
  CONTEXT_EVENTS,
  CONTEXT_TRANSITIONS,
  nextContextState,
  isTerminalContextState,
  ADMISSION_DECISIONS,
  decideSessionAdmission,
} from "../mcp/src/core/session-lifecycle.ts";

import {
  AUTH_STATES,
  AUTH_EVENTS,
  AUTH_TRANSITIONS,
  nextAuthState,
  canCommitAuthEpoch,
  CRITICAL_GOOGLE_COOKIE_NAMES,
  API_ERROR_KINDS,
  API_ERROR_POLICY,
  classifyHttpStatus,
  getApiErrorPolicy,
} from "../mcp/src/core/auth-lifecycle.ts";

import {
  ALLOWED_STRICT_SCHEMES,
  ALLOWED_PUBLIC_SOURCE_SCHEMES,
  NOTEBOOKLM_ALLOWED_HOSTS,
  YOUTUBE_ALLOWED_HOSTS,
  GOOGLE_MEDIA_ALLOWED_HOST_SUFFIXES,
  CLEANUP_MODES,
  CLEANUP_CATEGORY_IDS,
  CLEANUP_MODE_MATRIX,
  isCleanupCategoryAllowed,
  SECURITY_LIMITS,
  ALLOWED_PROFILES,
} from "../mcp/src/core/security-policy.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const OUTPUT_PATH = path.join(
  REPO_ROOT,
  "formal",
  "lean",
  "NotebooklmTables",
  "Generated.lean"
);

const LEAN_RESERVED_CTOR_MAP = new Map([
  // Avoid colliding with Lean 4's built-in `admit` tactic keyword so the lexical
  // ratchet can ban `admit` unconditionally across all .lean files.
  ["admit", "admit_new"],
]);

function toLeanCtor(name) {
  if (LEAN_RESERVED_CTOR_MAP.has(name)) {
    return LEAN_RESERVED_CTOR_MAP.get(name);
  }
  // Convert snake_case or lowercase to valid Lean constructor name
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

function leanString(str) {
  return JSON.stringify(str);
}

function leanStringList(items) {
  return `[${items.map(leanString).join(", ")}]`;
}

function leanBool(v) {
  return v ? "true" : "false";
}

function assertLiveConsistency() {
  for (const s of SESSION_STATES) {
    for (const e of SESSION_EVENTS) {
      const fromTable = Object.hasOwn(SESSION_TRANSITIONS[s], e)
        ? SESSION_TRANSITIONS[s][e]
        : null;
      const fromFn = nextSessionState(s, e);
      if (fromTable !== fromFn) {
        throw new Error(
          `Session transition mismatch for (${s}, ${e}): table=${fromTable}, fn=${fromFn}`
        );
      }
    }
  }

  for (const s of CONTEXT_STATES) {
    for (const e of CONTEXT_EVENTS) {
      const fromTable = Object.hasOwn(CONTEXT_TRANSITIONS[s], e)
        ? CONTEXT_TRANSITIONS[s][e]
        : null;
      const fromFn = nextContextState(s, e);
      if (fromTable !== fromFn) {
        throw new Error(
          `Context transition mismatch for (${s}, ${e}): table=${fromTable}, fn=${fromFn}`
        );
      }
    }
  }

  for (const s of AUTH_STATES) {
    for (const e of AUTH_EVENTS) {
      const fromTable = Object.hasOwn(AUTH_TRANSITIONS[s], e)
        ? AUTH_TRANSITIONS[s][e]
        : null;
      const fromFn = nextAuthState(s, e);
      if (fromTable !== fromFn) {
        throw new Error(
          `Auth transition mismatch for (${s}, ${e}): table=${fromTable}, fn=${fromFn}`
        );
      }
    }
  }

  for (const k of API_ERROR_KINDS) {
    const fromTable = API_ERROR_POLICY[k];
    const fromFn = getApiErrorPolicy(k);
    if (
      fromTable.retryable !== fromFn.retryable ||
      fromTable.requiresReauth !== fromFn.requiresReauth ||
      fromTable.terminalForRequest !== fromFn.terminalForRequest
    ) {
      throw new Error(`API error policy mismatch for ${k}`);
    }
  }

  for (const m of CLEANUP_MODES) {
    for (const c of CLEANUP_CATEGORY_IDS) {
      if (CLEANUP_MODE_MATRIX[m][c] !== isCleanupCategoryAllowed(m, c)) {
        throw new Error(`Cleanup matrix mismatch for (${m}, ${c})`);
      }
    }
  }

  // Reference formulas matching the exact Lean definitions emitted below;
  // assert exact output equality against the live TypeScript implementations.
  const expectedAdmission = (active, pending, max, closing, evict) => {
    if (closing) return "reject_closing";
    if (max <= 0) return "reject_capacity";
    const reserved = active + pending;
    if (reserved < max) return "admit";
    if (reserved === max && active > 0 && evict > 0) return "evict_then_admit";
    return "reject_capacity";
  };

  for (let active = 0; active <= 4; active++) {
    for (let pending = 0; pending <= 4; pending++) {
      for (let max = 0; max <= 4; max++) {
        for (const closing of [false, true]) {
          for (let evict = 0; evict <= 3; evict++) {
            const actual = decideSessionAdmission(active, pending, max, closing, evict);
            const expected = expectedAdmission(active, pending, max, closing, evict);
            if (!ADMISSION_DECISIONS.includes(actual) || actual !== expected) {
              throw new Error(
                `decideSessionAdmission drift for (${active},${pending},${max},${closing},${evict}): ` +
                  `ts=${actual}, leanModel=${expected}`
              );
            }
          }
        }
      }
    }
  }

  for (let e1 = 0; e1 <= 5; e1++) {
    for (let e2 = 0; e2 <= 5; e2++) {
      if (canCommitAuthEpoch(e1, e2) !== (e1 === e2)) {
        throw new Error(`canCommitAuthEpoch mismatch for (${e1}, ${e2})`);
      }
    }
  }
  if (canCommitAuthEpoch(-1, -1) !== false || canCommitAuthEpoch(1.5, 1.5) !== false) {
    throw new Error("canCommitAuthEpoch must reject negative and non-integer epochs");
  }

  const expectedHttpKind = (status) => {
    if (200 <= status && status < 300) return "ok";
    if (status === 401 || status === 403) return "auth_expired";
    if (status === 404) return "not_found";
    if (status === 429) return "rate_limited";
    if (500 <= status && status < 600) return "server_5xx";
    if (400 <= status && status < 500) return "bad_request";
    return "transient_network";
  };

  for (let code = 0; code <= 699; code++) {
    const actual = classifyHttpStatus(code);
    const expected = expectedHttpKind(code);
    if (!API_ERROR_KINDS.includes(actual) || actual !== expected) {
      throw new Error(
        `classifyHttpStatus drift for HTTP ${code}: ts=${actual}, leanModel=${expected}`
      );
    }
  }
}

function renderInductive(typeName, listName, values) {
  const ctors = values.map((v) => `  | ${toLeanCtor(v)}`).join("\n");
  const items = values.map((v) => `.${toLeanCtor(v)}`).join(", ");
  return [
    `inductive ${typeName} where`,
    ctors,
    `  deriving DecidableEq, Repr`,
    ``,
    `def ${listName} : List ${typeName} := [${items}]`,
  ].join("\n");
}

function renderTransitionFn(fnName, stateType, eventType, states, events, transitions) {
  const lines = [
    `def ${fnName} (s : ${stateType}) (e : ${eventType}) : Option ${stateType} :=`,
    `  match s, e with`,
  ];
  for (const s of states) {
    const row = transitions[s];
    for (const e of events) {
      if (Object.hasOwn(row, e) && row[e] !== undefined) {
        lines.push(
          `  | .${toLeanCtor(s)}, .${toLeanCtor(e)} => some .${toLeanCtor(row[e])}`
        );
      }
    }
  }
  lines.push(`  | _, _ => none`);
  return lines.join("\n");
}

function generateLeanSource() {
  assertLiveConsistency();

  const sessionTerminalArms = SESSION_STATES.map(
    (s) => `  | .${toLeanCtor(s)} => ${leanBool(isTerminalSessionState(s))}`
  ).join("\n");

  const sessionLiveArms = SESSION_STATES.map(
    (s) => `  | .${toLeanCtor(s)} => ${leanBool(isLiveSessionState(s))}`
  ).join("\n");

  const contextTerminalArms = CONTEXT_STATES.map(
    (s) => `  | .${toLeanCtor(s)} => ${leanBool(isTerminalContextState(s))}`
  ).join("\n");

  const apiPolicyArms = API_ERROR_KINDS.map((k) => {
    const p = API_ERROR_POLICY[k];
    return `  | .${toLeanCtor(k)} => { retryable := ${leanBool(p.retryable)}, requiresReauth := ${leanBool(p.requiresReauth)}, terminalForRequest := ${leanBool(p.terminalForRequest)} }`;
  }).join("\n");

  const cleanupMatrixArms = [];
  for (const m of CLEANUP_MODES) {
    for (const c of CLEANUP_CATEGORY_IDS) {
      cleanupMatrixArms.push(
        `  | .${toLeanCtor(m)}, .${toLeanCtor(c)} => ${leanBool(CLEANUP_MODE_MATRIX[m][c])}`
      );
    }
  }

  return `-- AUTO-GENERATED by scripts/export_state_tables.mjs from LIVE mcp/src/core/*.ts.
-- DO NOT EDIT BY HAND. Run \`node scripts/export_state_tables.mjs\` to regenerate.

namespace NotebooklmTables

${renderInductive("SessionState", "allSessionStates", SESSION_STATES)}

${renderInductive("SessionEvent", "allSessionEvents", SESSION_EVENTS)}

${renderTransitionFn(
  "nextSessionState",
  "SessionState",
  "SessionEvent",
  SESSION_STATES,
  SESSION_EVENTS,
  SESSION_TRANSITIONS
)}

def isTerminalSessionState : SessionState -> Bool
${sessionTerminalArms}

def isLiveSessionState : SessionState -> Bool
${sessionLiveArms}

${renderInductive("ContextState", "allContextStates", CONTEXT_STATES)}

${renderInductive("ContextEvent", "allContextEvents", CONTEXT_EVENTS)}

${renderTransitionFn(
  "nextContextState",
  "ContextState",
  "ContextEvent",
  CONTEXT_STATES,
  CONTEXT_EVENTS,
  CONTEXT_TRANSITIONS
)}

def isTerminalContextState : ContextState -> Bool
${contextTerminalArms}

${renderInductive("AdmissionDecision", "allAdmissionDecisions", ADMISSION_DECISIONS)}

def decideSessionAdmission
    (activeCount pendingCount maxSessions : Nat)
    (isClosingOrClosed : Bool)
    (evictableCount : Nat) : AdmissionDecision :=
  if isClosingOrClosed then
    .reject_closing
  else if maxSessions == 0 then
    .reject_capacity
  else
    let reserved := activeCount + pendingCount
    if reserved < maxSessions then
      .admit_new
    else if reserved == maxSessions && activeCount > 0 && evictableCount > 0 then
      .evict_then_admit
    else
      .reject_capacity

${renderInductive("AuthState", "allAuthStates", AUTH_STATES)}

${renderInductive("AuthEvent", "allAuthEvents", AUTH_EVENTS)}

${renderTransitionFn(
  "nextAuthState",
  "AuthState",
  "AuthEvent",
  AUTH_STATES,
  AUTH_EVENTS,
  AUTH_TRANSITIONS
)}

def canCommitAuthEpoch (writeEpoch currentEpoch : Nat) : Bool :=
  writeEpoch == currentEpoch

${renderInductive("ApiErrorKind", "allApiErrorKinds", API_ERROR_KINDS)}

structure ApiErrorPolicyEntry where
  retryable : Bool
  requiresReauth : Bool
  terminalForRequest : Bool
  deriving DecidableEq, Repr

def apiErrorPolicy : ApiErrorKind -> ApiErrorPolicyEntry
${apiPolicyArms}

def classifyHttpStatus (status : Nat) : ApiErrorKind :=
  if 200 <= status && status < 300 then .ok
  else if status == 401 || status == 403 then .auth_expired
  else if status == 404 then .not_found
  else if status == 429 then .rate_limited
  else if 500 <= status && status < 600 then .server_5xx
  else if 400 <= status && status < 500 then .bad_request
  else .transient_network

${renderInductive("CleanupMode", "allCleanupModes", CLEANUP_MODES)}

${renderInductive("CleanupCategory", "allCleanupCategories", CLEANUP_CATEGORY_IDS)}

def isCleanupCategoryAllowed : CleanupMode -> CleanupCategory -> Bool
${cleanupMatrixArms.join("\n")}

def allowedStrictSchemes : List String := ${leanStringList(ALLOWED_STRICT_SCHEMES)}
def allowedPublicSourceSchemes : List String := ${leanStringList(ALLOWED_PUBLIC_SOURCE_SCHEMES)}
def notebooklmAllowedHosts : List String := ${leanStringList(NOTEBOOKLM_ALLOWED_HOSTS)}
def youtubeAllowedHosts : List String := ${leanStringList(YOUTUBE_ALLOWED_HOSTS)}
def googleMediaAllowedHostSuffixes : List String := ${leanStringList(GOOGLE_MEDIA_ALLOWED_HOST_SUFFIXES)}
def criticalGoogleCookieNames : List String := ${leanStringList(CRITICAL_GOOGLE_COOKIE_NAMES)}
def allowedProfiles : List String := ${leanStringList(ALLOWED_PROFILES)}

structure SecurityLimits where
  maxHttpResponseBytes : Nat
  maxAudioDownloadBytes : Nat
  maxRedirects : Nat
  defaultHttpTimeoutMs : Nat
  maxBulkSources : Nat
  maxQuestionChars : Nat
  maxTextSourceChars : Nat
  maxNoteChars : Nat
  maxPlaylistVideos : Nat
  maxRssItems : Nat
  maxSessionsCeiling : Nat
  maxNotebookIdLen : Nat
  maxSessionIdLen : Nat
  maxTitleChars : Nat
  maxDescriptionChars : Nat
  maxTopicsCount : Nat
  deriving DecidableEq, Repr

def securityLimits : SecurityLimits := {
  maxHttpResponseBytes := ${SECURITY_LIMITS.maxHttpResponseBytes},
  maxAudioDownloadBytes := ${SECURITY_LIMITS.maxAudioDownloadBytes},
  maxRedirects := ${SECURITY_LIMITS.maxRedirects},
  defaultHttpTimeoutMs := ${SECURITY_LIMITS.defaultHttpTimeoutMs},
  maxBulkSources := ${SECURITY_LIMITS.maxBulkSources},
  maxQuestionChars := ${SECURITY_LIMITS.maxQuestionChars},
  maxTextSourceChars := ${SECURITY_LIMITS.maxTextSourceChars},
  maxNoteChars := ${SECURITY_LIMITS.maxNoteChars},
  maxPlaylistVideos := ${SECURITY_LIMITS.maxPlaylistVideos},
  maxRssItems := ${SECURITY_LIMITS.maxRssItems},
  maxSessionsCeiling := ${SECURITY_LIMITS.maxSessionsCeiling},
  maxNotebookIdLen := ${SECURITY_LIMITS.maxNotebookIdLen},
  maxSessionIdLen := ${SECURITY_LIMITS.maxSessionIdLen},
  maxTitleChars := ${SECURITY_LIMITS.maxTitleChars},
  maxDescriptionChars := ${SECURITY_LIMITS.maxDescriptionChars},
  maxTopicsCount := ${SECURITY_LIMITS.maxTopicsCount},
}

end NotebooklmTables
`;
}

const isCheckMode = process.argv.includes("--check");
const generated = generateLeanSource();

if (isCheckMode) {
  if (!fs.existsSync(OUTPUT_PATH)) {
    console.error(`DRIFT: ${OUTPUT_PATH} does not exist. Run: node scripts/export_state_tables.mjs`);
    process.exit(1);
  }
  const existing = fs.readFileSync(OUTPUT_PATH, "utf-8");
  if (existing !== generated) {
    console.error(
      `DRIFT: ${OUTPUT_PATH} is out of date with live mcp/src/core/*.ts tables. Run: node scripts/export_state_tables.mjs`
    );
    process.exit(1);
  }
  console.log("OK: formal/lean/NotebooklmTables/Generated.lean matches live mcp/src/core/*.ts tables.");
} else {
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, generated, "utf-8");
  console.log(`Generated ${OUTPUT_PATH} (${generated.length} bytes).`);
}
