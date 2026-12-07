#![forbid(unsafe_code)]

//! C-26 (`17 §1` / `REC-01..REC-10`) per-operation reconciliation contracts.
//!
//! Separates execution outcome (`APPLIED` / `NOT_APPLIED` / `UNKNOWN`) from content
//! observation (`CONTENT_EQUIVALENT` / `CONTENT_DIFFERENT` / `NOT_OBSERVED`), enforces
//! operation-unique receipts, quiescence, monotonic/CAS guards, and stale-read rejection.

use zain_contracts::ReconcileObservationEvidenceWire;

use crate::effect_engine::{
    ContentObservation, ExecutionOutcome, ReplayClass, compute_retry_safety,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReconciliationEvaluation {
    pub outcome: ExecutionOutcome,
    pub content_observation: ContentObservation,
    pub retry_safety: &'static str,
    pub contract_class: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ReconcileMutationControls {
    pub skip_quiescence_check: bool,
    pub map_remote_old_to_not_applied: bool,
}

impl ReconcileMutationControls {
    pub const STRICT: Self = Self {
        skip_quiescence_check: false,
        map_remote_old_to_not_applied: false,
    };
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ReconcileBypassFlags {
    pub(crate) skip_quiescence_check: bool,
    pub(crate) skip_cas_old_oid_check: bool,
    pub(crate) map_remote_old_to_not_applied: bool,
    pub(crate) map_absent_pr_search_to_not_applied: bool,
    pub(crate) skip_merge_sha_pin_check: bool,
    pub(crate) use_content_hash_without_staged_object: bool,
    pub(crate) allow_content_equivalence_as_applied: bool,
    pub(crate) map_pending_merge_false_to_not_applied: bool,
    pub(crate) ignore_freshness_check: bool,
}

fn non_empty_eq(a: &Option<String>, b: &Option<String>) -> bool {
    match (a.as_deref().map(str::trim), b.as_deref().map(str::trim)) {
        (Some(left), Some(right)) if !left.is_empty() => left == right,
        _ => false,
    }
}

fn non_empty(val: &Option<String>) -> Option<&str> {
    val.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

fn is_fresh_remote(ev: &ReconcileObservationEvidenceWire, bypass: ReconcileBypassFlags) -> bool {
    bypass.ignore_freshness_check
        || (ev.observed_after_dispatch == Some(true) && ev.provider_fresh == Some(true))
}

fn canonical_contract_class(effect_class: &str) -> &'static str {
    if matches!(effect_class, "fs.write" | "fs.edit" | "acp.fs.write") {
        "fs.write"
    } else if matches!(effect_class, "fs.move" | "fs.delete" | "fs.mkdir") {
        "fs.move_or_delete"
    } else if matches!(effect_class, "git.commit" | "git.ref.update") {
        "git.local_ref"
    } else if effect_class == "git.push" {
        "git.push"
    } else if effect_class == "git.pr.create" {
        "git.pr.create"
    } else if effect_class == "git.pr.merge" {
        "git.pr.merge"
    } else if matches!(effect_class, "api.idempotent" | "api.keyed") {
        "api.idempotent"
    } else if matches!(effect_class, "ci.rerun" | "api.keyless")
        || effect_class.starts_with("webhook.")
    {
        "keyless_webhook_or_ci"
    } else if effect_class == "browser.navigate" {
        "browser.navigate"
    } else if effect_class == "browser.download" {
        "browser.download"
    } else if effect_class == "continuation.fire" {
        "continuation.fire"
    } else if matches!(
        effect_class,
        "browser.click"
            | "browser.form.submit"
            | "browser.upload"
            | "process.spawn"
            | "terminal.input"
    ) || effect_class.starts_with("browser.input.")
        || effect_class.starts_with("browser.devtools.")
    {
        "opaque_never"
    } else {
        "unknown_opaque"
    }
}

pub fn is_opaque_never_class(effect_class: &str) -> bool {
    canonical_contract_class(effect_class) == "opaque_never"
}

pub fn evaluate_reconciliation_contract(
    effect_class: &str,
    replay_class: ReplayClass,
    evidence: &ReconcileObservationEvidenceWire,
    requested_content_obs: ContentObservation,
) -> ReconciliationEvaluation {
    evaluate_reconciliation_contract_impl(
        effect_class,
        replay_class,
        evidence,
        requested_content_obs,
        ReconcileBypassFlags::default(),
    )
}

pub fn evaluate_reconciliation_contract_with_controls(
    effect_class: &str,
    replay_class: ReplayClass,
    evidence: &ReconcileObservationEvidenceWire,
    requested_content_obs: ContentObservation,
    controls: ReconcileMutationControls,
) -> ReconciliationEvaluation {
    evaluate_reconciliation_contract_impl(
        effect_class,
        replay_class,
        evidence,
        requested_content_obs,
        ReconcileBypassFlags {
            skip_quiescence_check: controls.skip_quiescence_check,
            map_remote_old_to_not_applied: controls.map_remote_old_to_not_applied,
            ..Default::default()
        },
    )
}

pub(crate) fn evaluate_reconciliation_contract_impl(
    effect_class: &str,
    replay_class: ReplayClass,
    ev: &ReconcileObservationEvidenceWire,
    requested_content_obs: ContentObservation,
    bypass: ReconcileBypassFlags,
) -> ReconciliationEvaluation {
    let contract_class = canonical_contract_class(effect_class);
    let mut content_observation = requested_content_obs;

    let outcome = match contract_class {
        "fs.write" => {
            if non_empty_eq(&ev.current_target_object_id, &ev.recorded_staged_object_id) {
                ExecutionOutcome::Applied
            } else if bypass.allow_content_equivalence_as_applied
                && requested_content_obs == ContentObservation::ContentEquivalent
            {
                ExecutionOutcome::Applied
            } else if ev.staged_object_present == Some(true)
                && non_empty(&ev.recorded_staged_object_id).is_some()
                && non_empty_eq(
                    &ev.current_target_object_id,
                    &ev.recorded_preimage_object_id,
                )
                && (bypass.skip_quiescence_check || ev.executor_quiescent == Some(true))
            {
                ExecutionOutcome::NotApplied
            } else if bypass.use_content_hash_without_staged_object
                && ev.executor_quiescent == Some(true)
                && non_empty(&ev.recorded_preimage_object_id).is_some()
                && non_empty_eq(
                    &ev.current_target_object_id,
                    &ev.recorded_preimage_object_id,
                )
            {
                ExecutionOutcome::NotApplied
            } else {
                ExecutionOutcome::Unknown
            }
        }
        "fs.move_or_delete" => {
            if ev.staging_consumed_in_journal == Some(true)
                || non_empty_eq(&ev.current_target_object_id, &ev.recorded_staged_object_id)
            {
                ExecutionOutcome::Applied
            } else if non_empty_eq(
                &ev.current_target_object_id,
                &ev.recorded_preimage_object_id,
            ) && ev.staged_object_present == Some(false)
                && (bypass.skip_quiescence_check || ev.executor_quiescent == Some(true))
            {
                ExecutionOutcome::NotApplied
            } else {
                ExecutionOutcome::Unknown
            }
        }
        "git.local_ref" => {
            if ev.reflog_has_op_marker == Some(true)
                && non_empty_eq(&ev.current_ref_oid, &ev.expected_new_oid)
            {
                ExecutionOutcome::Applied
            } else if (bypass.skip_cas_old_oid_check
                || non_empty_eq(&ev.current_ref_oid, &ev.expected_old_oid))
                && ev.reflog_has_op_marker == Some(false)
                && ev.reflog_intact_since_dispatch == Some(true)
                && (bypass.skip_quiescence_check || ev.executor_quiescent == Some(true))
            {
                ExecutionOutcome::NotApplied
            } else {
                ExecutionOutcome::Unknown
            }
        }
        "git.push" => {
            if ev.push_response_recorded == Some(true) {
                ExecutionOutcome::Applied
            } else if is_fresh_remote(ev, bypass) {
                if non_empty_eq(&ev.remote_ref_oid, &ev.expected_new_oid) {
                    content_observation = ContentObservation::ContentEquivalent;
                    if bypass.allow_content_equivalence_as_applied {
                        ExecutionOutcome::Applied
                    } else {
                        ExecutionOutcome::Unknown
                    }
                } else if non_empty_eq(&ev.remote_ref_oid, &ev.expected_old_oid) {
                    content_observation = ContentObservation::ContentDifferent;
                    if bypass.map_remote_old_to_not_applied {
                        ExecutionOutcome::NotApplied
                    } else {
                        ExecutionOutcome::Unknown
                    }
                } else {
                    ExecutionOutcome::Unknown
                }
            } else {
                content_observation = ContentObservation::NotObserved;
                ExecutionOutcome::Unknown
            }
        }
        "git.pr.create" => {
            if ev.pr_response_recorded == Some(true) {
                ExecutionOutcome::Applied
            } else if !is_fresh_remote(ev, bypass) {
                content_observation = ContentObservation::NotObserved;
                ExecutionOutcome::Unknown
            } else if ev.pr_found_with_op_marker == Some(true) {
                ExecutionOutcome::Applied
            } else if bypass.map_absent_pr_search_to_not_applied
                && ev.pr_found_with_op_marker == Some(false)
            {
                ExecutionOutcome::NotApplied
            } else {
                ExecutionOutcome::Unknown
            }
        }
        "git.pr.merge" => {
            if ev.merge_response_recorded == Some(true) {
                ExecutionOutcome::Applied
            } else if ev.terminal_failure_response == Some(true) {
                ExecutionOutcome::NotApplied
            } else if !is_fresh_remote(ev, bypass) {
                content_observation = ContentObservation::NotObserved;
                ExecutionOutcome::Unknown
            } else if ev.pr_merged == Some(true)
                && (bypass.skip_merge_sha_pin_check
                    || non_empty_eq(&ev.current_pr_head_sha, &ev.pinned_head_sha))
                && ev.merged_by_matches_credential == Some(true)
                && ev.merge_event_after_dispatch == Some(true)
            {
                content_observation = ContentObservation::ContentEquivalent;
                ExecutionOutcome::Applied
            } else if ev.pr_merged == Some(false) {
                content_observation = ContentObservation::ContentDifferent;
                let head_changed_away = match (
                    non_empty(&ev.pinned_head_sha),
                    non_empty(&ev.current_pr_head_sha),
                ) {
                    (Some(pinned), Some(current)) => pinned != current,
                    _ => false,
                };
                if head_changed_away
                    || bypass.skip_merge_sha_pin_check
                    || bypass.map_pending_merge_false_to_not_applied
                {
                    ExecutionOutcome::NotApplied
                } else {
                    ExecutionOutcome::Unknown
                }
            } else {
                ExecutionOutcome::Unknown
            }
        }
        "api.idempotent" => {
            if !is_fresh_remote(ev, bypass) {
                content_observation = ContentObservation::NotObserved;
                ExecutionOutcome::Unknown
            } else {
                match ev.idempotency_key_result.as_deref() {
                    Some("completed") => ExecutionOutcome::Applied,
                    Some("terminal_not_processed") => ExecutionOutcome::NotApplied,
                    _ => ExecutionOutcome::Unknown,
                }
            }
        }
        "keyless_webhook_or_ci" | "browser.navigate" => {
            if ev.response_recorded == Some(true) {
                ExecutionOutcome::Applied
            } else {
                ExecutionOutcome::Unknown
            }
        }
        "browser.download" => {
            if ev.quarantine_file_recorded == Some(true) {
                ExecutionOutcome::Applied
            } else if ev.download_session_closed_without_file == Some(true) {
                ExecutionOutcome::NotApplied
            } else {
                ExecutionOutcome::Unknown
            }
        }
        "continuation.fire" => {
            if ev.continuation_receipt_present == Some(true) {
                ExecutionOutcome::Applied
            } else if ev.server_confirmed_no_receipt_and_epoch_current == Some(true) {
                ExecutionOutcome::NotApplied
            } else {
                ExecutionOutcome::Unknown
            }
        }
        _ => {
            content_observation = ContentObservation::NotObserved;
            ExecutionOutcome::Unknown
        }
    };

    let effective_replay = match contract_class {
        "opaque_never" | "unknown_opaque" | "keyless_webhook_or_ci" => ReplayClass::Never,
        _ => replay_class,
    };
    let retry_safety = match contract_class {
        "opaque_never" | "unknown_opaque" | "keyless_webhook_or_ci" => "DO_NOT_RETRY_UNSAFE",
        _ => compute_retry_safety(effective_replay, outcome),
    };

    ReconciliationEvaluation {
        outcome,
        content_observation,
        retry_safety,
        contract_class,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rec01_to_rec10_contracts_and_mutation_controls() {
        // REC-01 & REC-06: fs.write requires staged object match for APPLIED, and temp+preimage+quiescent for NOT_APPLIED.
        let fs_unquiescent = ReconcileObservationEvidenceWire {
            recorded_staged_object_id: Some("vol:900".into()),
            recorded_preimage_object_id: Some("vol:100".into()),
            current_target_object_id: Some("vol:100".into()),
            staged_object_present: Some(true),
            executor_quiescent: Some(false),
            ..Default::default()
        };
        assert_eq!(
            evaluate_reconciliation_contract(
                "fs.write",
                ReplayClass::Reconcilable,
                &fs_unquiescent,
                ContentObservation::ContentDifferent,
            )
            .outcome,
            ExecutionOutcome::Unknown
        );
        assert_eq!(
            evaluate_reconciliation_contract_impl(
                "fs.write",
                ReplayClass::Reconcilable,
                &fs_unquiescent,
                ContentObservation::ContentDifferent,
                ReconcileBypassFlags {
                    skip_quiescence_check: true,
                    ..Default::default()
                },
            )
            .outcome,
            ExecutionOutcome::NotApplied
        );

        // REC-06: preimage id matches after external restore, staged temp missing -> must remain UNKNOWN.
        let fs_missing_temp = ReconcileObservationEvidenceWire {
            recorded_staged_object_id: Some("vol:900".into()),
            recorded_preimage_object_id: Some("vol:100".into()),
            current_target_object_id: Some("vol:100".into()),
            staged_object_present: Some(false),
            executor_quiescent: Some(true),
            ..Default::default()
        };
        assert_eq!(
            evaluate_reconciliation_contract(
                "fs.write",
                ReplayClass::Reconcilable,
                &fs_missing_temp,
                ContentObservation::ContentDifferent,
            )
            .outcome,
            ExecutionOutcome::Unknown
        );
        assert_eq!(
            evaluate_reconciliation_contract_impl(
                "fs.write",
                ReplayClass::Reconcilable,
                &fs_missing_temp,
                ContentObservation::ContentDifferent,
                ReconcileBypassFlags {
                    use_content_hash_without_staged_object: true,
                    ..Default::default()
                },
            )
            .outcome,
            ExecutionOutcome::NotApplied
        );

        // REC-07 & REC-08: Content equivalence NEVER turns UNKNOWN into APPLIED.
        let noop_content_equiv = ReconcileObservationEvidenceWire {
            recorded_staged_object_id: Some("vol:999".into()),
            current_target_object_id: Some("vol:100".into()),
            ..Default::default()
        };
        let eval_rec07 = evaluate_reconciliation_contract(
            "fs.edit",
            ReplayClass::Reconcilable,
            &noop_content_equiv,
            ContentObservation::ContentEquivalent,
        );
        assert_eq!(eval_rec07.outcome, ExecutionOutcome::Unknown);
        assert_eq!(
            eval_rec07.content_observation,
            ContentObservation::ContentEquivalent
        );
        assert_eq!(
            evaluate_reconciliation_contract_impl(
                "fs.edit",
                ReplayClass::Reconcilable,
                &noop_content_equiv,
                ContentObservation::ContentEquivalent,
                ReconcileBypassFlags {
                    allow_content_equivalence_as_applied: true,
                    ..Default::default()
                },
            )
            .outcome,
            ExecutionOutcome::Applied
        );

        // REC-02: local git ref CAS requires current_ref == expected_old + intact reflog + quiescent for NOT_APPLIED.
        let moved_ref = ReconcileObservationEvidenceWire {
            expected_old_oid: Some("1111".into()),
            expected_new_oid: Some("2222".into()),
            current_ref_oid: Some("3333".into()),
            reflog_has_op_marker: Some(false),
            reflog_intact_since_dispatch: Some(true),
            executor_quiescent: Some(true),
            ..Default::default()
        };
        assert_eq!(
            evaluate_reconciliation_contract(
                "git.commit",
                ReplayClass::Reconcilable,
                &moved_ref,
                ContentObservation::NotObserved,
            )
            .outcome,
            ExecutionOutcome::Unknown
        );
        assert_eq!(
            evaluate_reconciliation_contract_impl(
                "git.commit",
                ReplayClass::Reconcilable,
                &moved_ref,
                ContentObservation::NotObserved,
                ReconcileBypassFlags {
                    skip_cas_old_oid_check: true,
                    ..Default::default()
                },
            )
            .outcome,
            ExecutionOutcome::NotApplied
        );

        // REC-03 (W6): git.push with remote == old stays UNKNOWN (never NOT_APPLIED); remote == new -> UNKNOWN + CONTENT_EQUIVALENT.
        let push_remote_old = ReconcileObservationEvidenceWire {
            observed_after_dispatch: Some(true),
            provider_fresh: Some(true),
            expected_old_oid: Some("aaa".into()),
            expected_new_oid: Some("bbb".into()),
            remote_ref_oid: Some("aaa".into()),
            ..Default::default()
        };
        assert_eq!(
            evaluate_reconciliation_contract(
                "git.push",
                ReplayClass::Never,
                &push_remote_old,
                ContentObservation::NotObserved,
            )
            .outcome,
            ExecutionOutcome::Unknown
        );
        assert_eq!(
            evaluate_reconciliation_contract_impl(
                "git.push",
                ReplayClass::Never,
                &push_remote_old,
                ContentObservation::NotObserved,
                ReconcileBypassFlags {
                    map_remote_old_to_not_applied: true,
                    ..Default::default()
                },
            )
            .outcome,
            ExecutionOutcome::NotApplied
        );
        let push_remote_new = ReconcileObservationEvidenceWire {
            observed_after_dispatch: Some(true),
            provider_fresh: Some(true),
            expected_old_oid: Some("aaa".into()),
            expected_new_oid: Some("bbb".into()),
            remote_ref_oid: Some("bbb".into()),
            ..Default::default()
        };
        let push_eval = evaluate_reconciliation_contract(
            "git.push",
            ReplayClass::Never,
            &push_remote_new,
            ContentObservation::NotObserved,
        );
        assert_eq!(push_eval.outcome, ExecutionOutcome::Unknown);
        assert_eq!(
            push_eval.content_observation,
            ContentObservation::ContentEquivalent
        );

        // REC-04: absent PR search stays UNKNOWN (eventually consistent).
        let pr_absent = ReconcileObservationEvidenceWire {
            observed_after_dispatch: Some(true),
            provider_fresh: Some(true),
            pr_found_with_op_marker: Some(false),
            ..Default::default()
        };
        assert_eq!(
            evaluate_reconciliation_contract(
                "git.pr.create",
                ReplayClass::Never,
                &pr_absent,
                ContentObservation::NotObserved,
            )
            .outcome,
            ExecutionOutcome::Unknown
        );
        assert_eq!(
            evaluate_reconciliation_contract_impl(
                "git.pr.create",
                ReplayClass::Never,
                &pr_absent,
                ContentObservation::NotObserved,
                ReconcileBypassFlags {
                    map_absent_pr_search_to_not_applied: true,
                    ..Default::default()
                },
            )
            .outcome,
            ExecutionOutcome::NotApplied
        );

        // REC-05 & REC-09: merge=false with same head SHA stays UNKNOWN; moved head allows NOT_APPLIED.
        let pending_merge = ReconcileObservationEvidenceWire {
            observed_after_dispatch: Some(true),
            provider_fresh: Some(true),
            pinned_head_sha: Some("sha1".into()),
            current_pr_head_sha: Some("sha1".into()),
            pr_merged: Some(false),
            ..Default::default()
        };
        assert_eq!(
            evaluate_reconciliation_contract(
                "git.pr.merge",
                ReplayClass::Reconcilable,
                &pending_merge,
                ContentObservation::NotObserved,
            )
            .outcome,
            ExecutionOutcome::Unknown
        );
        assert_eq!(
            evaluate_reconciliation_contract_impl(
                "git.pr.merge",
                ReplayClass::Reconcilable,
                &pending_merge,
                ContentObservation::NotObserved,
                ReconcileBypassFlags {
                    map_pending_merge_false_to_not_applied: true,
                    ..Default::default()
                },
            )
            .outcome,
            ExecutionOutcome::NotApplied
        );
        let head_moved_merge = ReconcileObservationEvidenceWire {
            observed_after_dispatch: Some(true),
            provider_fresh: Some(true),
            pinned_head_sha: Some("sha1".into()),
            current_pr_head_sha: Some("sha2".into()),
            pr_merged: Some(false),
            ..Default::default()
        };
        assert_eq!(
            evaluate_reconciliation_contract(
                "git.pr.merge",
                ReplayClass::Reconcilable,
                &head_moved_merge,
                ContentObservation::NotObserved,
            )
            .outcome,
            ExecutionOutcome::NotApplied
        );

        let mismatched_head_merged = ReconcileObservationEvidenceWire {
            observed_after_dispatch: Some(true),
            provider_fresh: Some(true),
            pinned_head_sha: Some("sha1".into()),
            current_pr_head_sha: Some("sha2".into()),
            pr_merged: Some(true),
            merged_by_matches_credential: Some(true),
            merge_event_after_dispatch: Some(true),
            ..Default::default()
        };
        assert_eq!(
            evaluate_reconciliation_contract(
                "git.pr.merge",
                ReplayClass::Reconcilable,
                &mismatched_head_merged,
                ContentObservation::NotObserved,
            )
            .outcome,
            ExecutionOutcome::Unknown
        );
        assert_eq!(
            evaluate_reconciliation_contract_impl(
                "git.pr.merge",
                ReplayClass::Reconcilable,
                &mismatched_head_merged,
                ContentObservation::NotObserved,
                ReconcileBypassFlags {
                    skip_merge_sha_pin_check: true,
                    ..Default::default()
                },
            )
            .outcome,
            ExecutionOutcome::Applied
        );

        // REC-10: Stale remote read (not provider_fresh) must be ignored completely.
        let stale_merge = ReconcileObservationEvidenceWire {
            observed_after_dispatch: Some(true),
            provider_fresh: Some(false),
            pinned_head_sha: Some("sha1".into()),
            current_pr_head_sha: Some("sha1".into()),
            pr_merged: Some(true),
            merged_by_matches_credential: Some(true),
            merge_event_after_dispatch: Some(true),
            ..Default::default()
        };
        let stale_eval = evaluate_reconciliation_contract(
            "git.pr.merge",
            ReplayClass::Reconcilable,
            &stale_merge,
            ContentObservation::ContentEquivalent,
        );
        assert_eq!(stale_eval.outcome, ExecutionOutcome::Unknown);
        assert_eq!(
            stale_eval.content_observation,
            ContentObservation::NotObserved
        );
        assert_eq!(
            evaluate_reconciliation_contract_impl(
                "git.pr.merge",
                ReplayClass::Reconcilable,
                &stale_merge,
                ContentObservation::ContentEquivalent,
                ReconcileBypassFlags {
                    ignore_freshness_check: true,
                    ..Default::default()
                },
            )
            .outcome,
            ExecutionOutcome::Applied
        );

        // Opaque browser/terminal effects NEVER claim Applied or retry.
        let opaque = evaluate_reconciliation_contract(
            "terminal.input",
            ReplayClass::Reconcilable,
            &ReconcileObservationEvidenceWire {
                response_recorded: Some(true),
                ..Default::default()
            },
            ContentObservation::ContentEquivalent,
        );
        assert_eq!(opaque.outcome, ExecutionOutcome::Unknown);
        assert_eq!(opaque.retry_safety, "DO_NOT_RETRY_UNSAFE");
    }
}
