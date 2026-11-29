----------------------- MODULE BrowserSessionLifecycle -----------------------
(*
  Formal concurrent model of MCP SessionManager + SharedContextManager lifecycle.

  Models:
    - Concurrent StartSession requests racing against MaxSessions capacity
    - Single-flight SharedContextManager initialization (initPromise dedup)
    - Active session TTL/LRU eviction
    - Concurrent CloseAll / Shutdown racing with in-flight startups & browser launches

  Safety invariants:
    - TypeOK: structural domain invariant
    - CapacityBound: active sessions never exceed MaxSessions
    - SingleSharedContext: at most one live shared browser context exists
    - NoOrphanAfterShutdown: once shutdown completes, zero active/starting sessions
      and zero live browser contexts remain
*)
EXTENDS FiniteSets, Integers

CONSTANTS
  Sessions,
  MaxSessions,
  ReserveBeforeAwait,
  SingleFlightContext,
  ShutdownAwaitsPending

VARIABLES
  sessionState,
  ctxState,
  ctxLaunchers,
  liveContexts,
  shutdownState

vars == <<sessionState, ctxState, ctxLaunchers, liveContexts, shutdownState>>

ActiveSessions == {s \in Sessions : sessionState[s] = "active"}
StartingSessions == {s \in Sessions : sessionState[s] = "starting"}

TypeOK ==
  /\ sessionState \in [Sessions -> {"idle", "starting", "active", "closed"}]
  /\ ctxState \in {"idle", "initializing", "ready", "closing", "closed"}
  /\ ctxLaunchers \subseteq Sessions
  /\ liveContexts \in 0..Cardinality(Sessions)
  /\ shutdownState \in {"running", "closing", "done"}

CapacityBound ==
  Cardinality(ActiveSessions) <= MaxSessions

SingleSharedContext ==
  liveContexts <= 1

NoOrphanAfterShutdown ==
  (shutdownState = "done") =>
    (ActiveSessions = {} /\ StartingSessions = {} /\ liveContexts = 0 /\ ctxLaunchers = {})

Init ==
  /\ sessionState = [s \in Sessions |-> "idle"]
  /\ ctxState = "idle"
  /\ ctxLaunchers = {}
  /\ liveContexts = 0
  /\ shutdownState = "running"

(*
  SessionManager.getOrCreateSession():
  Fixed (ReserveBeforeAwait = TRUE) reserves the slot synchronously against
  ActiveSessions \cup StartingSessions BEFORE awaiting browser init.
  Buggy (ReserveBeforeAwait = FALSE) only checks ActiveSessions before await.
*)
BeginStartSession(s) ==
  /\ shutdownState = "running"
  /\ sessionState[s] = "idle"
  /\ IF ReserveBeforeAwait
       THEN Cardinality(ActiveSessions \cup StartingSessions) < MaxSessions
       ELSE Cardinality(ActiveSessions) < MaxSessions
  /\ sessionState' = [sessionState EXCEPT ![s] = "starting"]
  /\ UNCHANGED <<ctxState, ctxLaunchers, liveContexts, shutdownState>>

(*
  SharedContextManager.getOrCreateContext():
  Fixed (SingleFlightContext = TRUE) allows only one caller to launch when ctxState = "idle".
  Buggy (SingleFlightContext = FALSE) allows multiple callers to launch while ctxState = "initializing".
*)
BeginContextLaunch(s) ==
  /\ shutdownState = "running"
  /\ sessionState[s] = "starting"
  /\ s \notin ctxLaunchers
  /\ IF SingleFlightContext
       THEN ctxState = "idle"
       ELSE ctxState \in {"idle", "initializing"}
  /\ ctxState' = "initializing"
  /\ ctxLaunchers' = ctxLaunchers \cup {s}
  /\ UNCHANGED <<sessionState, liveContexts, shutdownState>>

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
            /\ UNCHANGED <<sessionState, shutdownState>>
       ELSE IF ShutdownAwaitsPending
              THEN /\ UNCHANGED <<sessionState, ctxState, liveContexts, shutdownState>>
              ELSE /\ liveContexts' = liveContexts + 1
                   /\ UNCHANGED <<sessionState, ctxState, shutdownState>>

(*
  Starting session finishes opening its tab once the shared context is ready.
*)
CompleteStartSession(s) ==
  /\ shutdownState = "running"
  /\ sessionState[s] = "starting"
  /\ s \notin ctxLaunchers
  /\ ctxState = "ready"
  /\ liveContexts >= 1
  /\ sessionState' = [sessionState EXCEPT ![s] = "active"]
  /\ UNCHANGED <<ctxState, ctxLaunchers, liveContexts, shutdownState>>

(*
  Idle/LRU eviction closes an active session and returns its slot to idle.
*)
EvictActiveSession(s) ==
  /\ shutdownState = "running"
  /\ sessionState[s] = "active"
  /\ sessionState' = [sessionState EXCEPT ![s] = "idle"]
  /\ UNCHANGED <<ctxState, ctxLaunchers, liveContexts, shutdownState>>

(*
  SessionManager.closeAllSessions({ shutdown: true }) begins shutdown:
  sets closing gate and closes currently active sessions while in-flight starts remain pending.
*)
BeginShutdown ==
  /\ shutdownState = "running"
  /\ shutdownState' = "closing"
  /\ sessionState' = [s \in Sessions |->
                        IF sessionState[s] = "active" THEN "closed" ELSE sessionState[s]]
  /\ ctxState' = IF ctxState \in {"initializing", "ready"} THEN "closing" ELSE "closed"
  /\ UNCHANGED <<ctxLaunchers, liveContexts>>

(*
  In-flight session startup observes closing gate and aborts cleanly.
*)
AbortPendingOnShutdown(s) ==
  /\ shutdownState = "closing"
  /\ sessionState[s] = "starting"
  /\ s \notin ctxLaunchers
  /\ sessionState' = [sessionState EXCEPT ![s] = "closed"]
  /\ UNCHANGED <<ctxState, ctxLaunchers, liveContexts, shutdownState>>

(*
  Shutdown finishes and marks runtime done.
  Fixed (ShutdownAwaitsPending = TRUE) awaits all pending starts & context launches first.
  Buggy (ShutdownAwaitsPending = FALSE) finishes immediately, stranding pending startups/launches.
*)
FinishShutdown ==
  /\ shutdownState = "closing"
  /\ (ShutdownAwaitsPending => (StartingSessions = {} /\ ctxLaunchers = {}))
  /\ shutdownState' = "done"
  /\ ctxState' = "closed"
  /\ liveContexts' = 0
  /\ UNCHANGED <<sessionState, ctxLaunchers>>

TerminalStutter ==
  /\ shutdownState = "done"
  /\ UNCHANGED vars

Next ==
  \/ \E s \in Sessions : BeginStartSession(s)
  \/ \E s \in Sessions : BeginContextLaunch(s)
  \/ \E s \in Sessions : FinishContextLaunch(s)
  \/ \E s \in Sessions : CompleteStartSession(s)
  \/ \E s \in Sessions : EvictActiveSession(s)
  \/ BeginShutdown
  \/ \E s \in Sessions : AbortPendingOnShutdown(s)
  \/ FinishShutdown
  \/ TerminalStutter

Spec == Init /\ [][Next]_vars

=============================================================================
