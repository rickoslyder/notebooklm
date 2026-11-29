----------------------- MODULE BrowserSessionLifecycle -----------------------
(*
  Formal concurrent model of MCP SessionManager + SharedContextManager lifecycle.

  Models:
    - Concurrent StartSession requests racing against MaxSessions capacity
    - Same-ID URL replacement with concurrent callers racing during existing.close()
    - Single-flight SharedContextManager initialization (initPromise dedup)
    - Context launch failure & retry from `failed` state
    - Non-shutdown mode-switch release (`closeAllSessions({ shutdown: false })`)
    - Active session TTL/LRU eviction
    - Concurrent CloseAll / Shutdown racing with in-flight startups & browser launches

  Safety invariants:
    - TypeOK: structural domain invariant
    - CapacityBound: total live unclosed session instances never exceed MaxSessions
    - NoDuplicateSessionInstance: at most one live unclosed instance per sessionId
    - SingleSharedContext: at most one live shared browser context exists
    - NoOrphanAfterShutdown: once shutdown completes, zero live/pending sessions
      and zero live browser contexts remain
*)
EXTENDS FiniteSets, Integers

CONSTANTS
  Sessions,
  MaxSessions,
  MaxCtxFails,
  ReserveBeforeAwait,
  SingleFlightContext,
  ShutdownAwaitsPending,
  SerializeSameIdReplacement

VARIABLES
  sessionState,
  liveInstances,
  pendingOps,
  queuedWaiter,
  ctxState,
  ctxLaunchers,
  liveContexts,
  ctxFailBudget,
  shutdownState

vars == <<sessionState, liveInstances, pendingOps, queuedWaiter,
          ctxState, ctxLaunchers, liveContexts, ctxFailBudget, shutdownState>>

RECURSIVE SumOver(_, _)
SumOver(f, S) ==
  IF S = {} THEN 0
  ELSE LET x == CHOOSE y \in S : TRUE
       IN f[x] + SumOver(f, S \ {x})

TotalLiveSessions == SumOver(liveInstances, Sessions)
TotalPendingOps == SumOver(pendingOps, Sessions)

TypeOK ==
  /\ sessionState \in [Sessions -> {"idle", "starting", "active", "replacing_close", "closed"}]
  /\ liveInstances \in [Sessions -> 0..2]
  /\ pendingOps \in [Sessions -> 0..2]
  /\ queuedWaiter \in [Sessions -> BOOLEAN]
  /\ ctxState \in {"idle", "initializing", "ready", "closing", "closed", "failed"}
  /\ ctxLaunchers \subseteq Sessions
  /\ liveContexts \in 0..Cardinality(Sessions)
  /\ ctxFailBudget \in 0..MaxCtxFails
  /\ shutdownState \in {"running", "closing", "done"}

CapacityBound ==
  TotalLiveSessions <= MaxSessions

NoDuplicateSessionInstance ==
  \A s \in Sessions : liveInstances[s] <= 1

SingleSharedContext ==
  liveContexts <= 1

NoOrphanAfterShutdown ==
  (shutdownState = "done") =>
    (TotalLiveSessions = 0 /\ TotalPendingOps = 0 /\ liveContexts = 0 /\ ctxLaunchers = {})

Init ==
  /\ sessionState = [s \in Sessions |-> "idle"]
  /\ liveInstances = [s \in Sessions |-> 0]
  /\ pendingOps = [s \in Sessions |-> 0]
  /\ queuedWaiter = [s \in Sessions |-> FALSE]
  /\ ctxState = "idle"
  /\ ctxLaunchers = {}
  /\ liveContexts = 0
  /\ ctxFailBudget = MaxCtxFails
  /\ shutdownState = "running"

(*
  SessionManager.getOrCreateSession() on an idle sessionId:
  Fixed (ReserveBeforeAwait = TRUE) reserves the slot synchronously against
  TotalLiveSessions + TotalPendingOps BEFORE awaiting browser init.
  Buggy (ReserveBeforeAwait = FALSE) only checks TotalLiveSessions before await.
*)
BeginStartSession(s) ==
  /\ shutdownState = "running"
  /\ sessionState[s] = "idle"
  /\ pendingOps[s] = 0
  /\ liveInstances[s] = 0
  /\ IF ReserveBeforeAwait
       THEN (TotalLiveSessions + TotalPendingOps) < MaxSessions
       ELSE TotalLiveSessions < MaxSessions
  /\ sessionState' = [sessionState EXCEPT ![s] = "starting"]
  /\ pendingOps' = [pendingOps EXCEPT ![s] = 1]
  /\ UNCHANGED <<liveInstances, queuedWaiter, ctxState, ctxLaunchers, liveContexts, ctxFailBudget, shutdownState>>

(*
  SessionManager.getOrCreateSession(s, newUrl) on an active sessionId with a new URL:
  Fixed (SerializeSameIdReplacement = TRUE) atomically swaps slot from active -> reserved
  synchronously BEFORE awaiting existing.close().
  Buggy (SerializeSameIdReplacement = FALSE) deletes from active map without reserving!
*)
BeginReplaceSession(s) ==
  /\ shutdownState = "running"
  /\ sessionState[s] = "active"
  /\ liveInstances[s] = 1
  /\ pendingOps[s] = 0
  /\ sessionState' = [sessionState EXCEPT ![s] = "replacing_close"]
  /\ liveInstances' = [liveInstances EXCEPT ![s] = 0]
  /\ pendingOps' = IF SerializeSameIdReplacement
                     THEN [pendingOps EXCEPT ![s] = 1]
                     ELSE pendingOps
  /\ UNCHANGED <<queuedWaiter, ctxState, ctxLaunchers, liveContexts, ctxFailBudget, shutdownState>>

(*
  Second concurrent caller arrives for the SAME sessionId while replacement is awaiting close:
  Fixed (SerializeSameIdReplacement = TRUE) chains onto sessionQueues (queuedWaiter = TRUE)
  without starting a duplicate creation or double-reserving.
  Buggy (SerializeSameIdReplacement = FALSE) observes no reservation and starts a concurrent
  duplicate creation for the same sessionId!
*)
ConcurrentSameIdCaller(s) ==
  /\ shutdownState = "running"
  /\ sessionState[s] = "replacing_close"
  /\ queuedWaiter[s] = FALSE
  /\ queuedWaiter' = [queuedWaiter EXCEPT ![s] = TRUE]
  /\ pendingOps' = IF SerializeSameIdReplacement
                     THEN pendingOps
                     ELSE [pendingOps EXCEPT ![s] = pendingOps[s] + 1]
  /\ UNCHANGED <<sessionState, liveInstances, ctxState, ctxLaunchers, liveContexts, ctxFailBudget, shutdownState>>

(*
  Replacement's `await existing.close()` finishes and moves to creating the replacement session.
  If buggy (SerializeSameIdReplacement = FALSE), Call A resumes without re-checking pendingOps
  and starts a SECOND concurrent creation alongside Call B!
*)
FinishReplaceClose(s) ==
  /\ sessionState[s] = "replacing_close"
  /\ IF shutdownState = "running"
       THEN /\ sessionState' = [sessionState EXCEPT ![s] = "starting"]
            /\ pendingOps' = IF SerializeSameIdReplacement
                               THEN pendingOps
                               ELSE [pendingOps EXCEPT ![s] = pendingOps[s] + 1]
            /\ UNCHANGED <<liveInstances, queuedWaiter, ctxState, ctxLaunchers, liveContexts, ctxFailBudget, shutdownState>>
       ELSE /\ sessionState' = [sessionState EXCEPT ![s] = "closed"]
            /\ pendingOps' = [pendingOps EXCEPT ![s] = 0]
            /\ queuedWaiter' = [queuedWaiter EXCEPT ![s] = FALSE]
            /\ UNCHANGED <<liveInstances, ctxState, ctxLaunchers, liveContexts, ctxFailBudget, shutdownState>>

(*
  SharedContextManager.getOrCreateContext():
  Fixed (SingleFlightContext = TRUE) allows only one caller to launch from idle/failed.
  Buggy (SingleFlightContext = FALSE) allows duplicate launches while initializing.
*)
BeginContextLaunch(s) ==
  /\ shutdownState = "running"
  /\ sessionState[s] = "starting"
  /\ pendingOps[s] > 0
  /\ s \notin ctxLaunchers
  /\ IF SingleFlightContext
       THEN ctxState \in {"idle", "failed"}
       ELSE ctxState \in {"idle", "failed", "initializing"}
  /\ ctxState' = "initializing"
  /\ ctxLaunchers' = ctxLaunchers \cup {s}
  /\ UNCHANGED <<sessionState, liveInstances, pendingOps, queuedWaiter, liveContexts, ctxFailBudget, shutdownState>>

(*
  Context launch fails transiently and transitions to `failed` (retryable by next acquire).
*)
FailContextLaunch(s) ==
  /\ ctxFailBudget > 0
  /\ s \in ctxLaunchers
  /\ ctxState = "initializing"
  /\ ctxFailBudget' = ctxFailBudget - 1
  /\ ctxLaunchers' = ctxLaunchers \ {s}
  /\ ctxState' = IF shutdownState = "running" THEN "failed" ELSE "closing"
  /\ UNCHANGED <<sessionState, liveInstances, pendingOps, queuedWaiter, liveContexts, shutdownState>>

(*
  Browser context launch completes.
  If shutdown began while launching:
    - Fixed (ShutdownAwaitsPending = TRUE) immediately closes the launched browser (no leak).
    - Buggy (ShutdownAwaitsPending = FALSE) leaks the newly launched context.
*)
FinishContextLaunch(s) ==
  /\ s \in ctxLaunchers
  /\ ctxLaunchers' = ctxLaunchers \ {s}
  /\ IF shutdownState = "running"
       THEN /\ liveContexts' = liveContexts + 1
            /\ ctxState' = "ready"
            /\ UNCHANGED <<sessionState, liveInstances, pendingOps, queuedWaiter, ctxFailBudget, shutdownState>>
       ELSE IF ShutdownAwaitsPending
              THEN /\ UNCHANGED <<sessionState, liveInstances, pendingOps, queuedWaiter, ctxState, liveContexts, ctxFailBudget, shutdownState>>
              ELSE /\ liveContexts' = liveContexts + 1
                   /\ UNCHANGED <<sessionState, liveInstances, pendingOps, queuedWaiter, ctxState, ctxFailBudget, shutdownState>>

(*
  Starting session finishes opening its tab once the shared context is ready.
  Any serialized queued waiter reuses the newly committed active session cleanly.
*)
CompleteStartSession(s) ==
  /\ shutdownState = "running"
  /\ sessionState[s] = "starting"
  /\ pendingOps[s] > 0
  /\ s \notin ctxLaunchers
  /\ ctxState = "ready"
  /\ liveContexts >= 1
  /\ liveInstances[s] < 2
  /\ liveInstances' = [liveInstances EXCEPT ![s] = liveInstances[s] + 1]
  /\ pendingOps' = [pendingOps EXCEPT ![s] = pendingOps[s] - 1]
  /\ sessionState' = [sessionState EXCEPT ![s] = IF pendingOps[s] = 1 THEN "active" ELSE "starting"]
  /\ queuedWaiter' = [queuedWaiter EXCEPT ![s] = IF pendingOps[s] = 1 THEN FALSE ELSE queuedWaiter[s]]
  /\ UNCHANGED <<ctxState, ctxLaunchers, liveContexts, ctxFailBudget, shutdownState>>

(*
  Idle/LRU eviction closes an active session and returns its slot to idle.
*)
EvictActiveSession(s) ==
  /\ shutdownState = "running"
  /\ sessionState[s] = "active"
  /\ liveInstances[s] > 0
  /\ sessionState' = [sessionState EXCEPT ![s] = "idle"]
  /\ liveInstances' = [liveInstances EXCEPT ![s] = 0]
  /\ UNCHANGED <<pendingOps, queuedWaiter, ctxState, ctxLaunchers, liveContexts, ctxFailBudget, shutdownState>>

(*
  Non-shutdown context release for headless mode switch / re_auth (`shutdown: false`):
  closes all active sessions & releases the shared context while keeping manager reusable.
*)
ReleaseContextModeSwitch ==
  /\ shutdownState = "running"
  /\ ctxState = "ready"
  /\ TotalPendingOps = 0
  /\ ctxLaunchers = {}
  /\ TotalLiveSessions > 0
  /\ sessionState' = [s \in Sessions |-> "idle"]
  /\ liveInstances' = [s \in Sessions |-> 0]
  /\ queuedWaiter' = [s \in Sessions |-> FALSE]
  /\ ctxState' = "idle"
  /\ liveContexts' = 0
  /\ UNCHANGED <<pendingOps, ctxLaunchers, ctxFailBudget, shutdownState>>

(*
  SessionManager.closeAllSessions({ shutdown: true }) begins permanent shutdown:
  sets closing gate and closes currently active sessions while in-flight starts remain pending.
*)
BeginShutdown ==
  /\ shutdownState = "running"
  /\ shutdownState' = "closing"
  /\ sessionState' = [s \in Sessions |->
                        IF sessionState[s] = "active" THEN "closed" ELSE sessionState[s]]
  /\ liveInstances' = [s \in Sessions |->
                        IF sessionState[s] = "active" THEN 0 ELSE liveInstances[s]]
  /\ ctxState' = IF ctxState \in {"initializing", "ready"} THEN "closing" ELSE "closed"
  /\ UNCHANGED <<pendingOps, queuedWaiter, ctxLaunchers, liveContexts, ctxFailBudget>>

(*
  In-flight session startup observes closing gate and aborts cleanly.
*)
AbortPendingOnShutdown(s) ==
  /\ shutdownState = "closing"
  /\ sessionState[s] = "starting"
  /\ s \notin ctxLaunchers
  /\ sessionState' = [sessionState EXCEPT ![s] = "closed"]
  /\ pendingOps' = [pendingOps EXCEPT ![s] = 0]
  /\ queuedWaiter' = [queuedWaiter EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<liveInstances, ctxState, ctxLaunchers, liveContexts, ctxFailBudget, shutdownState>>

(*
  Shutdown finishes and marks runtime done.
  Fixed (ShutdownAwaitsPending = TRUE) awaits all pending starts, replacements, & context launches first.
  Buggy (ShutdownAwaitsPending = FALSE) finishes immediately, stranding pending ops/launches.
*)
FinishShutdown ==
  /\ shutdownState = "closing"
  /\ (ShutdownAwaitsPending => (TotalPendingOps = 0 /\ ctxLaunchers = {} /\ \A s \in Sessions : sessionState[s] \in {"idle", "closed"}))
  /\ shutdownState' = "done"
  /\ ctxState' = "closed"
  /\ liveContexts' = 0
  /\ UNCHANGED <<sessionState, liveInstances, pendingOps, queuedWaiter, ctxLaunchers, ctxFailBudget>>

TerminalStutter ==
  /\ shutdownState = "done"
  /\ UNCHANGED vars

Next ==
  \/ \E s \in Sessions : BeginStartSession(s)
  \/ \E s \in Sessions : BeginReplaceSession(s)
  \/ \E s \in Sessions : ConcurrentSameIdCaller(s)
  \/ \E s \in Sessions : FinishReplaceClose(s)
  \/ \E s \in Sessions : BeginContextLaunch(s)
  \/ \E s \in Sessions : FailContextLaunch(s)
  \/ \E s \in Sessions : FinishContextLaunch(s)
  \/ \E s \in Sessions : CompleteStartSession(s)
  \/ \E s \in Sessions : EvictActiveSession(s)
  \/ ReleaseContextModeSwitch
  \/ BeginShutdown
  \/ \E s \in Sessions : AbortPendingOnShutdown(s)
  \/ FinishShutdown
  \/ TerminalStutter

Spec == Init /\ [][Next]_vars

=============================================================================
