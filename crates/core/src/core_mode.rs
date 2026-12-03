#![forbid(unsafe_code)]

//! C-18 Core enforcement mode (`SEC-15` / `T15`):
//! - Release builds (`#[cfg(not(debug_assertions))]`) compile out `OBSERVE` mode entirely.
//! - Dev/debug builds (`#[cfg(debug_assertions)]`) allow switching to `OBSERVE` only via
//!   a WebAuthn-signed, fsynced `<data_root>/core.mode` record backed by a matching ledger event.
//! - Ambient environment variables (`ZAIN_CORE_ENFORCE`, `ZAIN_CORE_MODE`) NEVER disable enforcement.

use std::path::Path;

use zain_contracts::{CoreModeRequestPayload, CoreModeResponsePayload, FencingEpoch, ProtocolVersion};

use crate::effect_engine::EffectError;
use crate::ledger::LedgerStore;

#[cfg(debug_assertions)]
use std::fs::{File, OpenOptions};
#[cfg(debug_assertions)]
use std::io::Write;
#[cfg(debug_assertions)]
use std::time::{SystemTime, UNIX_EPOCH};
#[cfg(debug_assertions)]
use zain_contracts::WebAuthnAssertionWire;

#[cfg(debug_assertions)]
use crate::approval::{
    consume_verified_core_mode_challenge, verify_persisted_assertion_against_active_webauthn,
};

pub const CORE_MODE_FILE_NAME: &str = "core.mode";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoreOperatingMode {
    Enforce,
    #[cfg(debug_assertions)]
    Observe,
}

impl CoreOperatingMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Enforce => "ENFORCE",
            #[cfg(debug_assertions)]
            Self::Observe => "OBSERVE",
        }
    }
}

pub const fn observe_compiled_in() -> bool {
    cfg!(debug_assertions)
}

#[cfg(debug_assertions)]
struct PersistedDevCoreMode {
    mode: String,
    challenge_b64: String,
    rp_id: String,
    ledger_seq: u64,
    ledger_hash: String,
    assertion: WebAuthnAssertionWire,
}

#[cfg(debug_assertions)]
fn parse_persisted_dev_core_mode(raw: &str) -> Option<PersistedDevCoreMode> {
    let val = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    Some(PersistedDevCoreMode {
        mode: val.get("mode")?.as_str()?.to_string(),
        challenge_b64: val.get("challenge_b64")?.as_str()?.to_string(),
        rp_id: val.get("rp_id")?.as_str()?.to_string(),
        ledger_seq: val.get("ledger_seq")?.as_u64()?,
        ledger_hash: val.get("ledger_hash")?.as_str()?.to_string(),
        assertion: serde_json::from_value::<WebAuthnAssertionWire>(val.get("assertion")?.clone())
            .ok()?,
    })
}

#[cfg(debug_assertions)]
fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(debug_assertions)]
fn fsync_core_mode_file(data_root: &Path, content: &[u8]) -> Result<(), EffectError> {
    std::fs::create_dir_all(data_root)
        .map_err(|e| EffectError::InvalidInput(format!("failed creating core data root: {e}")))?;
    let path = data_root.join(CORE_MODE_FILE_NAME);
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&path)
        .map_err(|e| EffectError::InvalidInput(format!("failed writing {CORE_MODE_FILE_NAME}: {e}")))?;
    file.write_all(content)
        .map_err(|e| EffectError::InvalidInput(format!("failed writing {CORE_MODE_FILE_NAME}: {e}")))?;
    file.sync_all()
        .map_err(|e| EffectError::InvalidInput(format!("failed fsyncing {CORE_MODE_FILE_NAME}: {e}")))?;
    if let Ok(dir) = File::open(data_root) {
        let _ = dir.sync_all();
    }
    Ok(())
}

#[cfg(debug_assertions)]
fn verify_ledger_core_mode_event(
    store: &LedgerStore,
    seq: u64,
    expected_hash: &str,
    expected_challenge_b64: &str,
) -> bool {
    if store.is_seq_tombstoned(seq).unwrap_or(true) {
        return false;
    }
    let Ok(Some((kind, payload_json, event_hash))) = store.get_event_record_by_seq(seq) else {
        return false;
    };
    if kind != "core.mode" || event_hash != expected_hash {
        return false;
    }
    if store
        .has_superseding_core_mode_or_recovery(seq)
        .unwrap_or(true)
    {
        return false;
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&payload_json) else {
        return false;
    };
    val.get("mode").and_then(|v| v.as_str()) == Some("OBSERVE")
        && val.get("challenge_b64").and_then(|v| v.as_str()) == Some(expected_challenge_b64)
}

pub fn load_effective_core_mode(store: &LedgerStore, data_root: Option<&Path>) -> CoreOperatingMode {
    #[cfg(not(debug_assertions))]
    {
        let _ = (store, data_root);
        CoreOperatingMode::Enforce
    }
    #[cfg(debug_assertions)]
    {
        let Some(root) = data_root else {
            return CoreOperatingMode::Enforce;
        };
        let path = root.join(CORE_MODE_FILE_NAME);
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return CoreOperatingMode::Enforce;
        };
        let Some(record) = parse_persisted_dev_core_mode(&raw) else {
            return CoreOperatingMode::Enforce;
        };
        if record.mode != "OBSERVE" || record.ledger_hash.trim().is_empty() {
            return CoreOperatingMode::Enforce;
        }
        if !verify_ledger_core_mode_event(
            store,
            record.ledger_seq,
            &record.ledger_hash,
            &record.challenge_b64,
        ) {
            return CoreOperatingMode::Enforce;
        }
        if verify_persisted_assertion_against_active_webauthn(
            store,
            &record.challenge_b64,
            &record.rp_id,
            &record.assertion,
        )
        .is_err()
        {
            return CoreOperatingMode::Enforce;
        }
        CoreOperatingMode::Observe
    }
}

pub fn core_mode_op(
    store: &mut LedgerStore,
    _protocol_version: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    payload: &CoreModeRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
) -> Result<CoreModeResponsePayload, EffectError> {
    match payload.op.trim() {
        "get" => {
            let mode = load_effective_core_mode(store, data_root);
            Ok(CoreModeResponsePayload {
                mode: mode.as_str().to_string(),
                observe_compiled_in: observe_compiled_in(),
                banner_required: mode != CoreOperatingMode::Enforce,
                ledger_seq: None,
                ledger_hash: None,
            })
        }
        "set" => {
            let target = payload
                .mode
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    EffectError::InvalidInput("mode (`ENFORCE` or `OBSERVE`) is required".to_string())
                })?;
            #[cfg(not(debug_assertions))]
            {
                let _ = (fencing_epoch, principal_wire, store, data_root);
                if target == "ENFORCE" {
                    return Ok(CoreModeResponsePayload {
                        mode: "ENFORCE".to_string(),
                        observe_compiled_in: false,
                        banner_required: false,
                        ledger_seq: None,
                        ledger_hash: None,
                    });
                }
                Err(EffectError::InvalidInput(
                    "UNSUPPORTED_OPERATION: OBSERVE mode is compiled out of release builds (`C-18` / `T15`)"
                        .to_string(),
                ))
            }
            #[cfg(debug_assertions)]
            {
                match target {
                    "ENFORCE" => {
                        let event_payload = serde_json::json!({ "mode": "ENFORCE" }).to_string();
                        let (seq, hash) = store.append_event(
                            "core.mode",
                            "_core",
                            CORE_MODE_FILE_NAME,
                            principal_wire,
                            event_payload,
                            now_millis(),
                        )?;
                        if let Some(root) = data_root {
                            fsync_core_mode_file(root, br#"{"mode":"ENFORCE"}"#)?;
                        }
                        Ok(CoreModeResponsePayload {
                            mode: "ENFORCE".to_string(),
                            observe_compiled_in: true,
                            banner_required: false,
                            ledger_seq: Some(seq),
                            ledger_hash: Some(hash),
                        })
                    }
                    "OBSERVE" => {
                        let root = data_root.ok_or_else(|| {
                            EffectError::InvalidInput(
                                "OBSERVE mode requires a persistent --data-root to fsync signed core.mode"
                                    .to_string(),
                            )
                        })?;
                        let challenge_id = payload.challenge_id.as_deref().ok_or_else(|| {
                            EffectError::InvalidGrant(
                                "challenge_id is required to set dev OBSERVE mode".to_string(),
                            )
                        })?;
                        let assertion = payload.assertion.as_ref().ok_or_else(|| {
                            EffectError::InvalidGrant(
                                "WebAuthn assertion is required to switch dev core.mode to OBSERVE"
                                    .to_string(),
                            )
                        })?;
                        let (challenge, used_cred_id, new_sc) = consume_verified_core_mode_challenge(
                            store,
                            challenge_id,
                            "OBSERVE",
                            fencing_epoch,
                            assertion,
                        )?;
                        let event_payload = serde_json::json!({
                            "mode": "OBSERVE",
                            "challenge_id": challenge_id,
                            "challenge_b64": challenge.challenge_b64,
                            "rp_id": challenge.rp_id,
                            "used_credential_id": used_cred_id,
                            "new_sign_count": new_sc,
                        })
                        .to_string();
                        let (seq, hash) = store.append_event(
                            "core.mode",
                            "_core",
                            CORE_MODE_FILE_NAME,
                            principal_wire,
                            event_payload,
                            now_millis(),
                        )?;
                        let record_json = serde_json::json!({
                            "mode": "OBSERVE",
                            "challenge_b64": challenge.challenge_b64,
                            "rp_id": challenge.rp_id,
                            "ledger_seq": seq,
                            "ledger_hash": hash,
                            "assertion": assertion,
                        });
                        let bytes = serde_json::to_vec_pretty(&record_json).map_err(|e| {
                            EffectError::InvalidInput(format!("serialize core.mode: {e}"))
                        })?;
                        fsync_core_mode_file(root, &bytes)?;
                        Ok(CoreModeResponsePayload {
                            mode: "OBSERVE".to_string(),
                            observe_compiled_in: true,
                            banner_required: true,
                            ledger_seq: Some(seq),
                            ledger_hash: Some(hash),
                        })
                    }
                    other => Err(EffectError::InvalidInput(format!(
                        "unknown core.mode `{other}` (expected ENFORCE or OBSERVE)"
                    ))),
                }
            }
        }
        other => Err(EffectError::InvalidInput(format!(
            "unknown core.mode op `{other}`"
        ))),
    }
}
