---------------------- MODULE AuthAndLibraryPersistence ----------------------
(*
  Formal concurrent model of AuthManager + fs-safe atomic persistence & recovery.

  Models:
    - Concurrent auth/state writers capturing authEpoch before async work
    - Concurrent logout / clear_auth advancing authEpoch monotonically
    - Atomic temp-file + fsync + rename vs. direct in-place non-atomic writes
    - Crash/external JSON corruption and atomic quarantine + recovery on read

  Safety invariants:
    - TypeOK: structural domain invariant
    - NoTornRead: readers never observe a half-written torn JSON file
    - NoStaleAuthOverwrite: persisted auth state never holds an older epoch than authEpoch
    - AtomicRecovery: readers recover from external corruption instead of entering corrupt_fatal
*)
EXTENDS Integers

CONSTANTS
  Workers,
  MaxEpoch,
  MaxCorruptions,
  AtomicWrite,
  EnforceAuthEpoch,
  RecoverCorruptFiles

VARIABLES
  authEpoch,
  diskHasAuth,
  diskAuthEpoch,
  diskFile,
  corruptBudget,
  workerState,
  workerEpoch,
  lastReadOutcome

vars == <<authEpoch, diskHasAuth, diskAuthEpoch, diskFile, corruptBudget, workerState, workerEpoch, lastReadOutcome>>

TypeOK ==
  /\ authEpoch \in 0..MaxEpoch
  /\ diskHasAuth \in BOOLEAN
  /\ diskAuthEpoch \in 0..MaxEpoch
  /\ diskFile \in {"valid_clean", "torn_partial", "corrupt_unrecovered"}
  /\ corruptBudget \in 0..MaxCorruptions
  /\ workerState \in [Workers -> {"idle", "auth_in_flight", "writing"}]
  /\ workerEpoch \in [Workers -> 0..MaxEpoch]
  /\ lastReadOutcome \in {"idle", "valid", "torn_read", "corrupt_quarantined", "corrupt_fatal"}

NoTornRead ==
  lastReadOutcome /= "torn_read"

NoStaleAuthOverwrite ==
  diskHasAuth => (diskAuthEpoch = authEpoch)

AtomicRecovery ==
  lastReadOutcome /= "corrupt_fatal"

Init ==
  /\ authEpoch = 0
  /\ diskHasAuth = FALSE
  /\ diskAuthEpoch = 0
  /\ diskFile = "valid_clean"
  /\ corruptBudget = MaxCorruptions
  /\ workerState = [w \in Workers |-> "idle"]
  /\ workerEpoch = [w \in Workers |-> 0]
  /\ lastReadOutcome = "idle"

(*
  Worker begins authentication/refresh and captures the current authEpoch.
*)
BeginAuth(w) ==
  /\ workerState[w] = "idle"
  /\ workerState' = [workerState EXCEPT ![w] = "auth_in_flight"]
  /\ workerEpoch' = [workerEpoch EXCEPT ![w] = authEpoch]
  /\ UNCHANGED <<authEpoch, diskHasAuth, diskAuthEpoch, diskFile, corruptBudget, lastReadOutcome>>

(*
  Worker prepares persistence:
    - AtomicWrite = TRUE: writes to isolated O_EXCL temp file; live diskFile is untouched.
    - AtomicWrite = FALSE: truncates/overwrites live diskFile in place, exposing torn_partial.
*)
PrepareWrite(w) ==
  /\ workerState[w] = "auth_in_flight"
  /\ workerState' = [workerState EXCEPT ![w] = "writing"]
  /\ diskFile' = IF AtomicWrite THEN diskFile ELSE "torn_partial"
  /\ UNCHANGED <<authEpoch, diskHasAuth, diskAuthEpoch, corruptBudget, workerEpoch, lastReadOutcome>>

(*
  Worker commits persistence:
    - EnforceAuthEpoch = TRUE: checks canCommitAuthEpoch(workerEpoch[w], authEpoch).
      Stale workers discard their write without modifying persisted auth.
    - EnforceAuthEpoch = FALSE: blindly commits stale workerEpoch[w], overwriting newer logout!
*)
CommitWrite(w) ==
  /\ workerState[w] = "writing"
  /\ workerState' = [workerState EXCEPT ![w] = "idle"]
  /\ IF EnforceAuthEpoch /\ (workerEpoch[w] /= authEpoch)
       THEN /\ diskFile' = IF AtomicWrite THEN diskFile ELSE "valid_clean"
            /\ UNCHANGED <<diskHasAuth, diskAuthEpoch>>
       ELSE /\ diskHasAuth' = TRUE
            /\ diskAuthEpoch' = workerEpoch[w]
            /\ diskFile' = "valid_clean"
  /\ UNCHANGED <<authEpoch, corruptBudget, workerEpoch, lastReadOutcome>>

(*
  clearAllAuthData / logout / account switch bumps authEpoch and clears persisted auth.
*)
ClearAuth ==
  /\ authEpoch < MaxEpoch
  /\ authEpoch' = authEpoch + 1
  /\ diskHasAuth' = FALSE
  /\ diskAuthEpoch' = authEpoch + 1
  /\ UNCHANGED <<diskFile, corruptBudget, workerState, workerEpoch, lastReadOutcome>>

(*
  External crash / disk corruption corrupts a clean file (bounded by MaxCorruptions).
*)
ExternalCorruption ==
  /\ corruptBudget > 0
  /\ diskFile = "valid_clean"
  /\ diskFile' = "corrupt_unrecovered"
  /\ corruptBudget' = corruptBudget - 1
  /\ UNCHANGED <<authEpoch, diskHasAuth, diskAuthEpoch, workerState, workerEpoch, lastReadOutcome>>

(*
  readJsonSafe reads diskFile:
    - valid_clean -> valid
    - torn_partial -> torn_read (violates NoTornRead!)
    - corrupt_unrecovered:
        - RecoverCorruptFiles = TRUE -> quarantine & atomically reset to clean defaults
        - RecoverCorruptFiles = FALSE -> corrupt_fatal (violates AtomicRecovery!)
*)
ReadDiskState ==
  /\ IF diskFile = "valid_clean"
       THEN /\ lastReadOutcome' = "valid"
            /\ UNCHANGED <<diskHasAuth, diskAuthEpoch, diskFile>>
       ELSE IF diskFile = "torn_partial"
              THEN /\ lastReadOutcome' = "torn_read"
                   /\ UNCHANGED <<diskHasAuth, diskAuthEpoch, diskFile>>
              ELSE IF RecoverCorruptFiles
                     THEN /\ diskFile' = "valid_clean"
                          /\ diskHasAuth' = FALSE
                          /\ diskAuthEpoch' = authEpoch
                          /\ lastReadOutcome' = "corrupt_quarantined"
                     ELSE /\ lastReadOutcome' = "corrupt_fatal"
                          /\ UNCHANGED <<diskHasAuth, diskAuthEpoch, diskFile>>
  /\ UNCHANGED <<authEpoch, corruptBudget, workerState, workerEpoch>>

Next ==
  \/ \E w \in Workers : BeginAuth(w)
  \/ \E w \in Workers : PrepareWrite(w)
  \/ \E w \in Workers : CommitWrite(w)
  \/ ClearAuth
  \/ ExternalCorruption
  \/ ReadDiskState

Spec == Init /\ [][Next]_vars

=============================================================================
