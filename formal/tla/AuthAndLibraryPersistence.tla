---------------------- MODULE AuthAndLibraryPersistence ----------------------
(*
  Formal concurrent model of AuthManager + fs-safe atomic persistence & recovery.

  Models:
    - Concurrent auth/state writers capturing authEpoch before async work
    - Split CheckEpoch -> RenameToDisk window (modeling async atomicWriteFile!)
    - Async persistence mutex (withPersistenceLock) serializing writes & clearAllAuthData
    - Concurrent logout / clear_auth advancing authEpoch monotonically
    - Atomic temp-file + fsync + rename vs. direct in-place non-atomic writes
    - Split DetectCorrupt -> QuarantineRename window with (dev, ino) verification
      so a concurrent valid atomicWriteFile replacement is never quarantined

  Safety invariants:
    - TypeOK: structural domain invariant
    - NoTornRead: readers never observe a half-written torn JSON file
    - NoStaleAuthOverwrite: persisted auth state never holds an older epoch than authEpoch
    - AtomicRecovery: readers recover from external corruption instead of entering corrupt_fatal
    - NoQuarantineClobber: quarantine rename never clobbers a freshly written valid file
*)
EXTENDS Integers

CONSTANTS
  Workers,
  MaxEpoch,
  MaxCorruptions,
  AtomicWrite,
  EnforceAuthEpoch,
  SerializeAuthPersistence,
  RecoverCorruptFiles,
  VerifyInodeOnQuarantine

VARIABLES
  authEpoch,
  diskHasAuth,
  diskAuthEpoch,
  diskFile,
  corruptBudget,
  persistLock,
  workerState,
  workerEpoch,
  readerState,
  fileReplacedSinceDetect,
  lastReadOutcome

vars == <<authEpoch, diskHasAuth, diskAuthEpoch, diskFile, corruptBudget,
          persistLock, workerState, workerEpoch, readerState,
          fileReplacedSinceDetect, lastReadOutcome>>

TypeOK ==
  /\ authEpoch \in 0..MaxEpoch
  /\ diskHasAuth \in BOOLEAN
  /\ diskAuthEpoch \in 0..MaxEpoch
  /\ diskFile \in {"valid_clean", "torn_partial", "corrupt_unrecovered"}
  /\ corruptBudget \in 0..MaxCorruptions
  /\ persistLock \in ({"none"} \cup Workers)
  /\ workerState \in [Workers -> {"idle", "auth_in_flight", "writing", "epoch_checked"}]
  /\ workerEpoch \in [Workers -> 0..MaxEpoch]
  /\ readerState \in {"idle", "corrupt_detected"}
  /\ fileReplacedSinceDetect \in BOOLEAN
  /\ lastReadOutcome \in {
       "idle",
       "valid",
       "torn_read",
       "corrupt_quarantined",
       "quarantine_skipped_replaced",
       "corrupt_fatal",
       "clobbered_valid_file"
     }

NoTornRead ==
  lastReadOutcome /= "torn_read"

NoStaleAuthOverwrite ==
  diskHasAuth => (diskAuthEpoch = authEpoch)

AtomicRecovery ==
  lastReadOutcome /= "corrupt_fatal"

NoQuarantineClobber ==
  lastReadOutcome /= "clobbered_valid_file"

Init ==
  /\ authEpoch = 0
  /\ diskHasAuth = FALSE
  /\ diskAuthEpoch = 0
  /\ diskFile = "valid_clean"
  /\ corruptBudget = MaxCorruptions
  /\ persistLock = "none"
  /\ workerState = [w \in Workers |-> "idle"]
  /\ workerEpoch = [w \in Workers |-> 0]
  /\ readerState = "idle"
  /\ fileReplacedSinceDetect = FALSE
  /\ lastReadOutcome = "idle"

(*
  Worker begins authentication/refresh and captures the current authEpoch.
*)
BeginAuth(w) ==
  /\ workerState[w] = "idle"
  /\ workerState' = [workerState EXCEPT ![w] = "auth_in_flight"]
  /\ workerEpoch' = [workerEpoch EXCEPT ![w] = authEpoch]
  /\ UNCHANGED <<authEpoch, diskHasAuth, diskAuthEpoch, diskFile, corruptBudget,
                 persistLock, readerState, fileReplacedSinceDetect, lastReadOutcome>>

(*
  Worker prepares persistence:
    - AtomicWrite = TRUE: writes to isolated O_EXCL temp file; live diskFile is untouched.
    - AtomicWrite = FALSE: truncates/overwrites live diskFile in place, exposing torn_partial.
*)
PrepareWrite(w) ==
  /\ workerState[w] = "auth_in_flight"
  /\ workerState' = [workerState EXCEPT ![w] = "writing"]
  /\ diskFile' = IF AtomicWrite THEN diskFile ELSE "torn_partial"
  /\ UNCHANGED <<authEpoch, diskHasAuth, diskAuthEpoch, corruptBudget,
                 persistLock, workerEpoch, readerState, fileReplacedSinceDetect, lastReadOutcome>>

(*
  Step 1 of commit: CheckEpoch(w).
    - Fixed (SerializeAuthPersistence = TRUE): acquires persistence mutex before checking
      canCommitAuthEpoch(workerEpoch[w], authEpoch) so ClearAuth cannot interleave before rename.
    - Buggy (SerializeAuthPersistence = FALSE): checks epoch WITHOUT holding mutex,
      exposing the async CheckEpoch -> RenameToDisk race (Finding #3)!
    - Buggy (EnforceAuthEpoch = FALSE): skips epoch check entirely.
*)
CheckEpoch(w) ==
  /\ workerState[w] = "writing"
  /\ (SerializeAuthPersistence => persistLock = "none")
  /\ IF EnforceAuthEpoch /\ (workerEpoch[w] /= authEpoch)
       THEN /\ workerState' = [workerState EXCEPT ![w] = "idle"]
            /\ diskFile' = IF AtomicWrite THEN diskFile ELSE "valid_clean"
            /\ UNCHANGED <<persistLock>>
       ELSE /\ workerState' = [workerState EXCEPT ![w] = "epoch_checked"]
            /\ persistLock' = IF SerializeAuthPersistence THEN w ELSE persistLock
            /\ UNCHANGED <<diskFile>>
  /\ UNCHANGED <<authEpoch, diskHasAuth, diskAuthEpoch, corruptBudget,
                 workerEpoch, readerState, fileReplacedSinceDetect, lastReadOutcome>>

(*
  Step 2 of commit: RenameToDisk(w).
  Atomically renames temp file onto state.json, updates diskFile to valid_clean,
  marks fileReplacedSinceDetect if a reader is between DetectCorrupt and QuarantineRename,
  and releases persistLock.
*)
RenameToDisk(w) ==
  /\ workerState[w] = "epoch_checked"
  /\ (SerializeAuthPersistence => persistLock = w)
  /\ workerState' = [workerState EXCEPT ![w] = "idle"]
  /\ diskHasAuth' = TRUE
  /\ diskAuthEpoch' = workerEpoch[w]
  /\ diskFile' = "valid_clean"
  /\ persistLock' = IF persistLock = w THEN "none" ELSE persistLock
  /\ fileReplacedSinceDetect' = IF readerState = "corrupt_detected" THEN TRUE ELSE fileReplacedSinceDetect
  /\ UNCHANGED <<authEpoch, corruptBudget, workerEpoch, readerState, lastReadOutcome>>

(*
  clearAllAuthData / logout / account switch bumps authEpoch and clears persisted auth.
  Fixed (SerializeAuthPersistence = TRUE) serializes behind persistLock so it cannot
  interleave between CheckEpoch and RenameToDisk.
*)
ClearAuth ==
  /\ authEpoch < MaxEpoch
  /\ (SerializeAuthPersistence => persistLock = "none")
  /\ authEpoch' = authEpoch + 1
  /\ diskHasAuth' = FALSE
  /\ diskAuthEpoch' = authEpoch + 1
  /\ UNCHANGED <<diskFile, corruptBudget, persistLock, workerState, workerEpoch,
                 readerState, fileReplacedSinceDetect, lastReadOutcome>>

(*
  External crash / disk corruption corrupts a clean file (bounded by MaxCorruptions).
*)
ExternalCorruption ==
  /\ corruptBudget > 0
  /\ diskFile = "valid_clean"
  /\ diskFile' = "corrupt_unrecovered"
  /\ corruptBudget' = corruptBudget - 1
  /\ UNCHANGED <<authEpoch, diskHasAuth, diskAuthEpoch, persistLock, workerState,
                 workerEpoch, readerState, fileReplacedSinceDetect, lastReadOutcome>>

(*
  Reader reads diskFile (clean or torn), or detects corruption and enters corrupt_detected.
*)
ReadOrDetectCorrupt ==
  /\ readerState = "idle"
  /\ IF diskFile = "valid_clean"
       THEN /\ lastReadOutcome' = "valid"
            /\ UNCHANGED <<readerState, fileReplacedSinceDetect>>
       ELSE IF diskFile = "torn_partial"
              THEN /\ lastReadOutcome' = "torn_read"
                   /\ UNCHANGED <<readerState, fileReplacedSinceDetect>>
              ELSE IF RecoverCorruptFiles
                     THEN /\ readerState' = "corrupt_detected"
                          /\ fileReplacedSinceDetect' = FALSE
                          /\ UNCHANGED <<lastReadOutcome>>
                     ELSE /\ lastReadOutcome' = "corrupt_fatal"
                          /\ UNCHANGED <<readerState, fileReplacedSinceDetect>>
  /\ UNCHANGED <<authEpoch, diskHasAuth, diskAuthEpoch, diskFile, corruptBudget,
                 persistLock, workerState, workerEpoch>>

(*
  Reader executes quarantine rename after DetectCorrupt:
    - Fixed (VerifyInodeOnQuarantine = TRUE): re-checks (dev, ino) before renaming;
      if a concurrent atomicWriteFile replaced the corrupt file with a fresh valid inode,
      quarantine is safely skipped without clobbering the new valid file.
    - Buggy (VerifyInodeOnQuarantine = FALSE): blindly renames the path, clobbering
      the newly written valid file (violating NoQuarantineClobber!).
*)
QuarantineRename ==
  /\ readerState = "corrupt_detected"
  /\ readerState' = "idle"
  /\ fileReplacedSinceDetect' = FALSE
  /\ IF fileReplacedSinceDetect
       THEN IF VerifyInodeOnQuarantine
              THEN /\ lastReadOutcome' = "quarantine_skipped_replaced"
                   /\ UNCHANGED <<diskHasAuth, diskAuthEpoch, diskFile>>
              ELSE /\ lastReadOutcome' = "clobbered_valid_file"
                   /\ diskHasAuth' = FALSE
                   /\ diskAuthEpoch' = authEpoch
                   /\ diskFile' = "valid_clean"
       ELSE /\ diskFile' = "valid_clean"
            /\ diskHasAuth' = FALSE
            /\ diskAuthEpoch' = authEpoch
            /\ lastReadOutcome' = "corrupt_quarantined"
  /\ UNCHANGED <<authEpoch, corruptBudget, persistLock, workerState, workerEpoch>>

Next ==
  \/ \E w \in Workers : BeginAuth(w)
  \/ \E w \in Workers : PrepareWrite(w)
  \/ \E w \in Workers : CheckEpoch(w)
  \/ \E w \in Workers : RenameToDisk(w)
  \/ ClearAuth
  \/ ExternalCorruption
  \/ ReadOrDetectCorrupt
  \/ QuarantineRename

Spec == Init /\ [][Next]_vars

=============================================================================
