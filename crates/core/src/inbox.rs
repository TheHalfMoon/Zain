#![forbid(unsafe_code)]

//! C-14 Core Inbox & Trust Indicator snapshot (`PR-23`, `SEC-05`, `INBOX-01`).
//! Every item, outcome, expiry, and trust claim is read exclusively from Core ledger state.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use zain_contracts::{
    ApprovalRequestPayload, CoreInboxExpiredItemWire, CoreInboxOutcomeRecordWire,
    CoreInboxPendingApprovalWire, CoreInboxSnapshotRequestPayload,
    CoreInboxSnapshotResponsePayload, CoreInboxUnknownOutcomeWire, CoreTrustIndicatorWire,
    FencingEpoch, LedgerVerifyRequestPayload, ProtocolVersion,
};

use crate::approval::approval_op;
use crate::core_mode::{load_effective_core_mode, observe_compiled_in};
use crate::effect_engine::EffectError;
use crate::ledger::LedgerStore;
use crate::ledger_anchor::verify_ledger_with_anchors;

const DEFAULT_INBOX_LIMIT: usize = 100;
const MAX_INBOX_LIMIT: usize = 500;

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn build_core_inbox_snapshot(
    store: &mut LedgerStore,
    pv: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    payload: &CoreInboxSnapshotRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
) -> Result<CoreInboxSnapshotResponsePayload, EffectError> {
    let now_ms = now_millis();
    let limit = payload
        .limit
        .map(|n| (n as usize).clamp(1, MAX_INBOX_LIMIT))
        .unwrap_or(DEFAULT_INBOX_LIMIT);
    let project_filter = payload
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let core_mode = load_effective_core_mode(store, data_root);
    let mode_str = core_mode.as_str().to_string();
    let observe_in = observe_compiled_in();
    let approval_status = approval_op(
        store,
        pv,
        fencing_epoch,
        &ApprovalRequestPayload {
            op: "status".to_string(),
            ..Default::default()
        },
        principal_wire,
        data_root,
    )?;

    let verify_req = LedgerVerifyRequestPayload {
        repo_path: payload.repo_path.clone(),
        allowed_signers_path: payload.allowed_signers_path.clone(),
    };
    let ledger_integrity = verify_ledger_with_anchors(store, &verify_req, data_root)?;

    let banner_required = mode_str == "OBSERVE"
        || approval_status.downgraded_from.is_some()
        || approval_status
            .recovery_banner_until_ms
            .is_some_and(|until| until > now_ms)
        || !ledger_integrity.valid;

    let mediation_summary = if mode_str == "OBSERVE" {
        "OBSERVE mode active (dev-only) — gated effects are logged, not blocked."
    } else {
        "Mediated effects decided by Core; shells and CLI agents have UNKNOWN coverage and are never silently trusted."
    }
    .to_string();

    let trust_indicator = CoreTrustIndicatorWire {
        core_mode: mode_str,
        observe_compiled_in: observe_in,
        banner_required,
        enrolled: approval_status.enrolled,
        active_level: approval_status.active_level,
        claim_template: approval_status.claim_template,
        mediation_summary,
        downgraded_from: approval_status.downgraded_from,
        recovery_banner_until_ms: approval_status.recovery_banner_until_ms,
        ledger_integrity,
    };

    let pending_approvals = store
        .list_inbox_pending_approvals(project_filter, now_ms, limit)?
        .into_iter()
        .map(|row| CoreInboxPendingApprovalWire {
            proposal_id: row.proposal_id,
            logical_operation_id: row.logical_operation_id,
            project_id: row.project_id,
            mission_id: row.mission_id,
            effect_class: row.effect_class,
            exact_target: row.exact_target,
            principal_id: row.principal_id,
            replay_class: row.replay_class,
            fencing_epoch: row.fencing_epoch,
            expires_at_ms: row.expires_at_ms,
            ledger_seq: row.ledger_seq,
            ledger_hash: row.ledger_hash,
        })
        .collect();

    let unknown_outcomes = store
        .list_inbox_unknown_outcomes(project_filter, limit)?
        .into_iter()
        .map(|row| CoreInboxUnknownOutcomeWire {
            dispatch_id: row.dispatch_id,
            grant_id: row.grant_id,
            logical_operation_id: row.logical_operation_id,
            project_id: row.project_id,
            mission_id: row.mission_id,
            effect_class: row.effect_class,
            exact_target: row.exact_target,
            execution_identity: row.execution_identity,
            replay_class: row.replay_class,
            fencing_epoch: row.fencing_epoch,
            outcome_state: row.outcome_state,
            content_observation: row.content_observation,
            retry_safety: row.retry_safety,
            ledger_seq: row.ledger_seq,
            ledger_hash: row.ledger_hash,
        })
        .collect();

    let expired_items = store
        .list_inbox_expired_items(project_filter, now_ms, limit)?
        .into_iter()
        .map(|row| CoreInboxExpiredItemWire {
            item_id: row.item_id,
            item_kind: row.item_kind,
            project_id: row.project_id,
            effect_class: row.effect_class,
            exact_target: row.exact_target,
            expired_at_ms: row.expired_at_ms,
            ledger_seq: row.ledger_seq,
            ledger_hash: row.ledger_hash,
        })
        .collect();

    let recent_outcomes = store
        .list_inbox_recent_outcomes(project_filter, limit)?
        .into_iter()
        .map(|row| CoreInboxOutcomeRecordWire {
            record_id: row.record_id,
            record_kind: row.record_kind,
            project_id: row.project_id,
            mission_id: row.mission_id,
            effect_class: row.effect_class,
            exact_target: row.exact_target,
            status: row.status,
            replay_class: row.replay_class,
            ledger_seq: row.ledger_seq,
            ledger_hash: row.ledger_hash,
        })
        .collect();

    Ok(CoreInboxSnapshotResponsePayload {
        generated_at_ms: now_ms,
        trust_indicator,
        pending_approvals,
        unknown_outcomes,
        expired_items,
        recent_outcomes,
    })
}
