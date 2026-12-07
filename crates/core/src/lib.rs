#![deny(unsafe_code)]

pub mod approval;
pub mod approval_crypto;
pub mod cli;
pub mod core_mode;
pub mod coverage;
pub mod data_root_lock;
pub mod doctor;
pub mod effect_engine;
pub mod effect_spike;
pub mod effect_spike_rpc;
pub mod evidence_store;
pub mod fencing_epoch_store;
pub mod fs_gate;
pub mod git_topology;
pub mod host_cli;
pub mod identity;
pub mod inbox;
pub mod ledger;
pub mod ledger_anchor;
pub mod plan_mode;
pub mod policy;
pub mod process_host;
pub mod project;
pub mod reconcile_contracts;
pub mod role_pins;
pub mod s2_cli;
pub mod state;

pub use fs_gate::{
    DiskQuotaOverride, DiskReserveStatus, FileObjectId, FsGateError, FsGateRoot,
    FsGateWriteReceipt, MIN_DISK_RESERVE_BYTES, check_path_disk_reserve,
    compute_disk_reserve_bytes, is_cloud_reparse_tag,
};
pub use process_host::{
    JobContainedChild, ProcessHostError, ProcessIdentity, ProcessWaitHandle, QuiescenceStatus,
    SpawnContainedOptions, attest_quiescence, classify_escape_risk, spawn_parent_death_watchdog,
};
pub use reconcile_contracts::{
    ReconcileMutationControls, ReconciliationEvaluation, evaluate_reconciliation_contract,
    evaluate_reconciliation_contract_with_controls,
};
pub use role_pins::{
    ALLOWED_MODEL_ROLES, RoleIndependenceMutationControls, canonicalize_endpoint,
    canonicalize_model_slug, list_role_pins, set_role_pin, verify_role_independence,
    verify_role_independence_with_controls,
};

pub use approval::{
    ApprovalLevel, ApprovalMutationControls, ApprovalScope, CLAIM_TEMPLATE_A1, CLAIM_TEMPLATE_A2,
    CLAIM_TEMPLATE_A3, CLAIM_TEMPLATE_UNENROLLED, RP_ID_A1_CORE, RP_ID_A2_DESKTOP, RP_ID_A3_TOTP,
    approval_op, approval_op_with_controls, compute_canonical_challenge,
    compute_canonical_challenge_with_grant_ttl, render_canonical_display_text,
    render_canonical_display_text_with_grant_ttl,
};
pub use core_mode::{
    CORE_MODE_FILE_NAME, CoreOperatingMode, core_mode_op, load_effective_core_mode,
    observe_compiled_in,
};
pub use effect_engine::{
    ContentObservation, EffectError, ExecutionOutcome, ReplayClass as EffectReplayClass,
    compute_allow_grant_id, dispatch_effect, list_grants, list_open_dispatches, propose_effect,
    propose_effect_with_plan_controls, propose_effect_with_reviewer_floor_control,
    reconcile_effects, reconcile_effects_with_controls, report_effect,
    resolve_approved_proposal_in_tx_args, resolve_approved_proposal_in_tx_args_with_expiry,
    revoke_grants, set_project_policy,
};
pub use plan_mode::{
    PlanReadonlyMutationControls, close_plan_session, evaluate_plan_readonly_effect_with_controls,
    get_plan_session, invalidate_plan_session, is_plan_readonly_safe_read, open_plan_session,
};
pub use effect_spike::{
    DecisionKind, DispatchRequest, DispatchResult, EFFECT_CLASS_ACP_FS_WRITE,
    EFFECT_CLASS_CODEX_APPROVAL_EXEC, EffectSpikeCore, OpenDispatch, OutcomeClass, ProposeRequest,
    ProposeResult, RECEIPTS_FILE, ReplayClass, ReportRequest, ReportResult, SPIKE_RECEIPT_SCHEMA,
    SpikeError,
};
pub use evidence_store::{
    EvidenceStore, Freshness, LOCK_ACQUIRE_DEADLINE_MS, LOCK_POLL_INTERVAL_MS, MAX_CURRENT_BYTES,
    MAX_MANIFEST_BYTES, MAX_RECORD_BYTES, PRODUCER_CONTRACT_VERSION, PublishedGeneration,
    StoreDefect, StoreError, StoreLock, build_manifest, busy_error_code, content_digest,
    now_unix_millis, redacted_summary, safe_path_segment,
};
pub use fencing_epoch_store::{
    EPOCH_FILE_NAME, FencingEpochStoreError, load_fencing_epoch, mint_fencing_epoch,
};
pub use identity::{
    IdentityCandidate, IdentityError, OPAQUE_ID_RANDOM_BYTES, ProjectMatchFacts,
    RESERVATION_KEY_VERSION, ReservationRecovery, allocate_generation_id, allocate_project_id,
    allocate_record_id, allocate_worktree_id, build_identity_record, build_reservation, busy,
    compare_match_strength, complete_reservation, match_strength_rank, recover_reservation,
    resolve_identity,
};
pub use inbox::build_core_inbox_snapshot;
pub use ledger::{
    HashHex, LEDGER_DB_FILE_NAME, LEDGER_ENVELOPE_VERSION, LEDGER_SCHEMA_VERSION,
    LedgerChainSummary, LedgerEnvelope, LedgerExportBundle, LedgerHashError, LedgerStore,
    LedgerStoreError, StoredApprovalChallenge, StoredApprovalConfig, StoredApprovalCredential,
    StoredDispatch, StoredExecutionContext, StoredGrant, StoredInboxExpiredItem,
    StoredInboxOutcomeRecord, StoredInboxPendingApproval, StoredInboxUnknownOutcome,
    StoredLocalAnchor, StoredMediatedWrite, StoredPlanSession, StoredPolicy, envelope_hash,
    genesis_prev_hash,
    payload_digest, verify_envelope_hash,
};
pub use ledger_anchor::{
    DEFAULT_ALLOWED_SIGNERS_REL_PATH, LEDGER_ANCHOR_NOTE_REF, LEDGER_ANCHOR_TAG_PREFIX,
    anchor_ledger, verify_ledger_with_anchors, verify_ledger_with_anchors_internal,
};
pub use coverage::{
    CoverageLevel, CoverageMutationControls, CoverageTuple, evaluate_coverage_and_ace,
    evaluate_coverage_and_ace_with_controls, initial_coverage_for_context_kind,
    normalize_tree_relative_path, record_execution_context, required_dimensions_for_scopes,
};
pub use policy::{
    ExplicitDecision, MANDATORY_CRITICAL_SCOPES, PermissionMode, PolicyDecision, PolicyEvalInput,
    PolicyRule, ProjectPolicy, RuleEffect, evaluate_policy, evaluate_policy_for_mutation_test,
};
pub use project::{
    DataRootInputs, DataRootObservation, DataRootSource, MAX_PATH_COMPONENT_OBSERVATIONS,
    NonGitProjectRoot, PathEntryKind, PathMetadataObservation, PathMetadataTrail,
    ProjectObservationError, ProjectRootBasis, classify_path_io_error, lexical_absolute_path,
    machine_path_from_path, observe_non_git_project_root, observe_path_metadata,
    observe_project_locator, platform_data_root,
};
pub use state::{
    CoreProfile, HandshakeState, MAX_HEALTH_WATCHES, MAX_IN_FLIGHT_REQUESTS, MAX_TERMINAL_RESULTS,
    PendingPayload, PendingRequest, StateError,
};
