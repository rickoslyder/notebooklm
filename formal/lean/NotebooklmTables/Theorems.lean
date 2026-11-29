import NotebooklmTables.Generated

namespace NotebooklmTables

/-!
# Formal Invariants over Live Production State & Policy Tables

All definitions in `NotebooklmTables.Generated` are directly exported from
live Layer-0 TypeScript modules in `mcp/src/core/`. Every theorem below is
kernel-checked without non-standard axioms.
-/

-- 1–9: Constructor-list completeness (proving exhaustive list coverage)
theorem allSessionStates_complete : ∀ s : SessionState, s ∈ allSessionStates := by
  intro s; cases s <;> decide

theorem allSessionEvents_complete : ∀ e : SessionEvent, e ∈ allSessionEvents := by
  intro e; cases e <;> decide

theorem allContextStates_complete : ∀ s : ContextState, s ∈ allContextStates := by
  intro s; cases s <;> decide

theorem allContextEvents_complete : ∀ e : ContextEvent, e ∈ allContextEvents := by
  intro e; cases e <;> decide

theorem allAdmissionDecisions_complete : ∀ d : AdmissionDecision, d ∈ allAdmissionDecisions := by
  intro d; cases d <;> decide

theorem allAuthStates_complete : ∀ s : AuthState, s ∈ allAuthStates := by
  intro s; cases s <;> decide

theorem allAuthEvents_complete : ∀ e : AuthEvent, e ∈ allAuthEvents := by
  intro e; cases e <;> decide

theorem allApiErrorKinds_complete : ∀ k : ApiErrorKind, k ∈ allApiErrorKinds := by
  intro k; cases k <;> decide

theorem allCleanupModes_and_categories_complete :
    (∀ m : CleanupMode, m ∈ allCleanupModes) ∧
    (∀ c : CleanupCategory, c ∈ allCleanupCategories) := by
  constructor
  · intro m; cases m <;> decide
  · intro c; cases c <;> decide

-- 10: Session terminal absorption (closed is an absorbing sink)
theorem session_closed_absorbing :
    ∀ e : SessionEvent, nextSessionState .closed e = none := by
  intro e; cases e <;> decide

-- 11: Session closing-gate safety (closing never returns to a live state)
theorem session_closing_never_revives :
    ∀ e : SessionEvent, ∀ s' : SessionState,
      nextSessionState .closing e = some s' -> isLiveSessionState s' = false := by
  intro e s' h
  cases e <;> simp [nextSessionState] at h <;> subst h <;> decide

-- 12: Session no-bypass (only ready can enter busy via begin_work; idle/failed cannot)
theorem session_begin_work_requires_ready :
    ∀ s : SessionState, ∀ s' : SessionState,
      nextSessionState s .begin_work = some s' -> s = .ready ∧ s' = .busy := by
  intro s s' h
  cases s <;> simp [nextSessionState] at h
  exact ⟨rfl, h.symm⟩

-- 13: Session live states are disjoint from terminal state
theorem session_live_disjoint_terminal :
    ∀ s : SessionState,
      !(isLiveSessionState s && isTerminalSessionState s) := by
  intro s; cases s <;> decide

-- 14: Context terminal absorption (closed shared context never transitions)
theorem context_closed_absorbing :
    ∀ e : ContextEvent, nextContextState .closed e = none := by
  intro e; cases e <;> decide

-- 15: Context closing gate rejects new acquisitions
theorem context_closing_rejects_acquire :
    nextContextState .closing .acquire = none := by
  decide

-- 16: Context single-flight init (initializing rejects duplicate acquire)
theorem context_initializing_rejects_acquire :
    nextContextState .initializing .acquire = none := by
  decide

-- 17: Admission gate closing safety (closing/closed ALWAYS returns reject_closing)
theorem admission_rejects_when_closing
    (active pending max evict : Nat) :
    decideSessionAdmission active pending max true evict = .reject_closing := by
  simp [decideSessionAdmission]

-- 18: Admission capacity safety (admit_new implies strict headroom; evict_then_admit implies exact full + evictable)
theorem admission_admit_preserves_capacity
    (active pending max evict : Nat) (closing : Bool) :
    decideSessionAdmission active pending max closing evict = .admit_new ->
      closing = false ∧ active + pending + 1 <= max := by
  intro h
  cases closing
  · unfold decideSessionAdmission at h
    simp only [Bool.false_eq_true, ↓reduceIte] at h
    split at h
    · cases h
    · split at h
      · exact ⟨rfl, by omega⟩
      · split at h <;> cases h
  · simp [decideSessionAdmission] at h

theorem admission_evict_preserves_capacity
    (active pending max evict : Nat) (closing : Bool) :
    decideSessionAdmission active pending max closing evict = .evict_then_admit ->
      closing = false ∧ active + pending = max ∧ active > 0 ∧ evict > 0 := by
  intro h
  cases closing
  · unfold decideSessionAdmission at h
    simp only [Bool.false_eq_true, ↓reduceIte] at h
    split at h
    · cases h
    · split at h
      · cases h
      · split at h
        · rename_i hcond
          simp only [Bool.and_eq_true, beq_iff_eq, decide_eq_true_eq] at hcond
          exact ⟨rfl, hcond.1.1, hcond.1.2, hcond.2⟩
        · cases h
  · simp [decideSessionAdmission] at h

-- 20: Auth lifecycle soundness (cannot reach authenticated without passing through authenticating)
theorem auth_authenticated_requires_authenticating :
    ∀ s : AuthState, ∀ e : AuthEvent,
      nextAuthState s e = some .authenticated -> s = .authenticating ∧ e = .auth_ok := by
  intro s e h
  cases s <;> cases e <;> simp [nextAuthState] at h
  exact ⟨rfl, rfl⟩

-- 21: Auth clear_auth & reset total resets (from every auth state, including authenticating, both land in unauthenticated)
theorem auth_clear_always_unauthenticates :
    ∀ s : AuthState, nextAuthState s .clear_auth = some .unauthenticated := by
  intro s; cases s <;> decide

theorem auth_reset_always_unauthenticates :
    ∀ s : AuthState, nextAuthState s .reset = some .unauthenticated := by
  intro s; cases s <;> decide

-- 22: Auth epoch commit anti-staleness (commits iff exact epoch match)
theorem auth_epoch_commit_iff (w c : Nat) :
    canCommitAuthEpoch w c = true ↔ w = c := by
  simp [canCommitAuthEpoch]

-- 23: API error policy soundness (retryable and terminalForRequest are mutually exclusive; auth_expired requires reauth & never blind-retries; policy_blocked/oversized are terminal & non-retryable)
theorem api_error_policy_soundness :
    (∀ k : ApiErrorKind, !((apiErrorPolicy k).retryable && (apiErrorPolicy k).terminalForRequest)) ∧
    ((apiErrorPolicy .auth_expired).requiresReauth = true ∧ (apiErrorPolicy .auth_expired).retryable = false) ∧
    ((apiErrorPolicy .policy_blocked).terminalForRequest = true ∧ (apiErrorPolicy .policy_blocked).retryable = false) ∧
    ((apiErrorPolicy .oversized_response).terminalForRequest = true ∧ (apiErrorPolicy .oversized_response).retryable = false) := by
  refine ⟨?_, ?_, ?_, ?_⟩
  · intro k; cases k <;> decide
  · decide
  · decide
  · decide

-- 24: HTTP status classifier soundness (2xx -> ok; 401/403 -> auth_expired; 429 -> rate_limited; 5xx -> server_5xx)
theorem http_status_classifier_soundness (status : Nat) :
    ((200 <= status ∧ status < 300) -> classifyHttpStatus status = .ok) ∧
    ((status = 401 ∨ status = 403) -> classifyHttpStatus status = .auth_expired) ∧
    (status = 429 -> classifyHttpStatus status = .rate_limited) ∧
    ((500 <= status ∧ status < 600) -> classifyHttpStatus status = .server_5xx) := by
  refine ⟨?_, ?_, ?_, ?_⟩
  · intro ⟨h1, h2⟩
    unfold classifyHttpStatus
    have : (decide (200 ≤ status) && decide (status < 300)) = true := by
      simp [h1, h2]
    simp [this]
  · intro h
    rcases h with rfl | rfl <;> decide
  · intro h; subst h; decide
  · intro ⟨h1, h2⟩
    unfold classifyHttpStatus
    have hnot2xx : (decide (200 ≤ status) && decide (status < 300)) = false := by
      have : ¬(status < 300) := by omega
      simp [this]
    have hnot401 : (status == 401 || status == 403) = false := by
      have hne1 : status ≠ 401 := by omega
      have hne2 : status ≠ 403 := by omega
      simp [hne1, hne2]
    have hnot404 : (status == 404) = false := by
      have : status ≠ 404 := by omega
      simp [this]
    have hnot429 : (status == 429) = false := by
      have : status ≠ 429 := by omega
      simp [this]
    have h5xx : (decide (500 ≤ status) && decide (status < 600)) = true := by
      simp [h1, h2]
    simp [hnot2xx, hnot401, hnot404, hnot429, h5xx]

-- 25: Cleanup policy monotonicity (legacy ⊆ all ⊆ deep) and legacy preservation
theorem cleanup_mode_monotonicity :
    (∀ c : CleanupCategory,
      isCleanupCategoryAllowed .legacy c = true -> isCleanupCategoryAllowed .all c = true) ∧
    (∀ c : CleanupCategory,
      isCleanupCategoryAllowed .all c = true -> isCleanupCategoryAllowed .deep c = true) ∧
    isCleanupCategoryAllowed .legacy .current_installation = false := by
  refine ⟨?_, ?_, ?_⟩
  · intro c; cases c <;> decide
  · intro c; cases c <;> decide
  · decide

-- 26: Security policy & limits soundness (schemes, host allowlists, positive bounded ceilings)
theorem security_policy_and_limits_sound :
    ("https:" ∈ allowedStrictSchemes) ∧
    (!("http:" ∈ allowedStrictSchemes)) ∧
    (!("javascript:" ∈ allowedPublicSourceSchemes)) ∧
    (!("file:" ∈ allowedPublicSourceSchemes)) ∧
    ("notebooklm.google.com" ∈ notebooklmAllowedHosts) ∧
    ("www.youtube.com" ∈ youtubeAllowedHosts) ∧
    ("SID" ∈ criticalGoogleCookieNames) ∧
    (securityLimits.maxHttpResponseBytes > 0) ∧
    (securityLimits.maxAudioDownloadBytes >= securityLimits.maxHttpResponseBytes) ∧
    (securityLimits.maxRedirects > 0 ∧ securityLimits.maxRedirects <= 10) ∧
    (securityLimits.maxSessionsCeiling > 0 ∧ securityLimits.maxSessionsCeiling <= 50) := by
  decide

end NotebooklmTables
