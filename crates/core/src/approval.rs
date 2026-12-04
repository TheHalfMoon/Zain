#![forbid(unsafe_code)]

//! C-13 Core-owned approval binding, verification, enrollment, and recovery (17 §4, 07 §6).
//!
//! - Renders canonical `display_text` strictly inside Core (`APR-01`).
//! - Binds canonical CBOR challenge `SHA-256("zain-approval-v1" || CBOR_canonical{...})` (`17 §4.2`, `APR-02`).
//! - Verifies WebAuthn `P-256` `ES256` assertions (`A1`/`A2`, `UP=1`) and `A3` TOTP (`APR-07`, `APR-08`, `CLM-02`).
//! - Enforces current-level assertions on downgrades (`APR-09`) and revokes grants + bumps fencing epoch on recovery (`APR-04`).

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use zain_contracts::{
    ApprovalCredentialSummaryWire, ApprovalRequestPayload, ApprovalResponsePayload, FencingEpoch,
    ProtocolVersion, WebAuthnAssertionWire,
};

use crate::approval_crypto::{
    CborValue, CryptoError, P256CosePublicKey, cbor_encode_canonical, decode_base64url,
    decode_p256_cose_key, decode_spki_p256_der, encode_base32, encode_base64url, encode_hex,
    encode_p256_cose_key, extract_auth_data_from_attestation_object, hash_recovery_code_phc,
    parse_authenticator_data, random_bytes, verify_client_data_json, verify_recovery_code_phc,
    verify_totp_code_with_step, verify_webauthn_assertion,
};
use crate::effect_engine::{
    EffectError, compute_allow_grant_id, resolve_approved_proposal_in_tx_args_with_expiry,
};
use crate::fencing_epoch_store::mint_fencing_epoch;
use crate::ledger::{LedgerStore, StoredApprovalChallenge, StoredApprovalConfig, StoredApprovalCredential};

pub const RP_ID_A1_CORE: &str = "zain-approve.core";
pub const RP_ID_A2_DESKTOP: &str = "localhost";
pub const RP_ID_A3_TOTP: &str = "totp.zain.local";

pub const CLAIM_TEMPLATE_A1: &str = "Approved with your device authenticator in a window drawn by Zain Core; the text you saw is bound to the approval.";
pub const CLAIM_TEMPLATE_A2: &str = "Approved with your device authenticator in an isolated Zain window; the desktop process is trusted for what you saw.";
pub const CLAIM_TEMPLATE_A3: &str = "Approved with a one-time code. No device-bound user presence; codes can be phished.";
pub const CLAIM_TEMPLATE_UNENROLLED: &str = "Unenrolled fallback mode (Server-trusted development compatibility only; enroll WebAuthn for hardware-bound approvals).";

const DEFAULT_CHALLENGE_TTL_MS: u64 = 5 * 60 * 1000;
const MIN_CHALLENGE_TTL_MS: u64 = 1_000;
const MAX_CHALLENGE_TTL_MS: u64 = 30 * 60 * 1000;
const RECOVERY_BANNER_DURATION_MS: u64 = 7 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ApprovalLevel {
    A3 = 1,
    A2 = 2,
    A1 = 3,
}

impl ApprovalLevel {
    pub fn parse(raw: &str) -> Result<Self, EffectError> {
        match raw.trim() {
            "A1" => Ok(Self::A1),
            "A2" => Ok(Self::A2),
            "A3" => Ok(Self::A3),
            other => Err(EffectError::InvalidInput(format!(
                "unknown approval_level `{other}` (expected A1, A2, or A3)"
            ))),
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::A1 => "A1",
            Self::A2 => "A2",
            Self::A3 => "A3",
        }
    }

    pub const fn rp_id(self) -> &'static str {
        match self {
            Self::A1 => RP_ID_A1_CORE,
            Self::A2 => RP_ID_A2_DESKTOP,
            Self::A3 => RP_ID_A3_TOTP,
        }
    }

    pub const fn claim_template(self) -> &'static str {
        match self {
            Self::A1 => CLAIM_TEMPLATE_A1,
            Self::A2 => CLAIM_TEMPLATE_A2,
            Self::A3 => CLAIM_TEMPLATE_A3,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalScope {
    Once,
    Session,
    Persistent,
}

impl ApprovalScope {
    pub fn parse(raw: &str) -> Result<Self, EffectError> {
        match raw.trim() {
            "once" => Ok(Self::Once),
            "session" => Ok(Self::Session),
            "persistent" => Ok(Self::Persistent),
            other => Err(EffectError::InvalidInput(format!(
                "unknown approval scope `{other}` (expected once, session, or persistent)"
            ))),
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Session => "session",
            Self::Persistent => "persistent",
        }
    }
}

/// Deterministic test-only mutation controls (`APR-01..09`, `T3`). Zero production callers modify `STRICT`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ApprovalMutationControls {
    pub skip_assertion_verification: bool,
    pub drop_scope_from_challenge: bool,
    pub skip_expiry_check: bool,
    pub skip_epoch_check: bool,
    pub force_level_a1_in_report: bool,
    pub skip_downgrade_assertion: bool,
    pub skip_recovery_grant_revocation: bool,
    pub skip_credential_manage_auth: bool,
}

impl ApprovalMutationControls {
    pub const STRICT: Self = Self {
        skip_assertion_verification: false,
        drop_scope_from_challenge: false,
        skip_expiry_check: false,
        skip_epoch_check: false,
        force_level_a1_in_report: false,
        skip_downgrade_assertion: false,
        skip_recovery_grant_revocation: false,
        skip_credential_manage_auth: false,
    };
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest: [u8; 32] = Sha256::digest(bytes).into();
    encode_hex(&digest)
}

fn generate_random_id(prefix: &str) -> Result<String, EffectError> {
    let mut bytes = [0u8; 16];
    random_bytes(&mut bytes).map_err(map_crypto_err)?;
    Ok(format!("{prefix}-{}", encode_hex(&bytes)))
}

fn generate_recovery_code() -> Result<String, EffectError> {
    let mut raw = [0u8; 10];
    random_bytes(&mut raw).map_err(map_crypto_err)?;
    let hex = encode_hex(&raw).to_ascii_uppercase();
    Ok(format!(
        "ZAIN-{}-{}-{}-{}-{}",
        &hex[0..4],
        &hex[4..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
    ))
}

fn map_crypto_err(err: CryptoError) -> EffectError {
    match err {
        CryptoError::InvalidKey(m) | CryptoError::RandomUnavailable(m) => {
            EffectError::InvalidInput(m)
        }
        CryptoError::InvalidSignature(m)
        | CryptoError::InvalidWebAuthn(m)
        | CryptoError::InvalidBase64(m)
        | CryptoError::InvalidBase32(m)
        | CryptoError::InvalidCbor(m)
        | CryptoError::InvalidArgon2(m) => EffectError::InvalidGrant(m),
    }
}

pub fn claim_template_for_config(
    enrolled: bool,
    config: Option<&StoredApprovalConfig>,
) -> (&'static str, String) {
    if !enrolled {
        return ("UNENROLLED", CLAIM_TEMPLATE_UNENROLLED.to_string());
    }
    let level_str = config.map(|c| c.active_level.as_str()).unwrap_or("A2");
    let level = ApprovalLevel::parse(level_str).unwrap_or(ApprovalLevel::A2);
    (level.as_str(), level.claim_template().to_string())
}

#[allow(clippy::too_many_arguments)]
pub fn render_canonical_display_text(
    op_kind: &str,
    proposal_id: &str,
    logical_operation_id: &str,
    effect_class: &str,
    exact_target: &str,
    input_digest: &str,
    decision: &str,
    scope: &str,
    principal: &str,
    mission_id: &str,
    expires_at_ms: u64,
    fencing_epoch: u64,
    approval_level: ApprovalLevel,
    target_level: Option<&str>,
) -> String {
    render_canonical_display_text_with_grant_ttl(
        op_kind,
        proposal_id,
        logical_operation_id,
        effect_class,
        exact_target,
        input_digest,
        decision,
        scope,
        principal,
        mission_id,
        expires_at_ms,
        fencing_epoch,
        approval_level,
        target_level,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn render_canonical_display_text_with_grant_ttl(
    op_kind: &str,
    proposal_id: &str,
    logical_operation_id: &str,
    effect_class: &str,
    exact_target: &str,
    input_digest: &str,
    decision: &str,
    scope: &str,
    principal: &str,
    mission_id: &str,
    expires_at_ms: u64,
    fencing_epoch: u64,
    approval_level: ApprovalLevel,
    target_level: Option<&str>,
    grant_ttl_ms: Option<u64>,
) -> String {
    match op_kind {
        "approve" => {
            let mut text = format!(
                "ZAIN CORE APPROVAL REQUEST\n\
                 Proposal ID: {proposal_id}\n\
                 Operation ID: {logical_operation_id}\n\
                 Effect Class: {effect_class}\n\
                 Exact Target: {exact_target}\n\
                 Input Digest: {input_digest}\n\
                 Decision: {decision}\n\
                 Scope: {scope}\n\
                 Principal: {principal}\n\
                 Mission: {mission_id}\n\
                 Expiry (ms): {expires_at_ms}\n\
                 Fencing Epoch: {fencing_epoch}\n\
                 Approval Level: {} ({})",
                approval_level.as_str(),
                approval_level.rp_id()
            );
            if let Some(grant_ttl) = grant_ttl_ms {
                text.push_str(&format!("\nGrant TTL (ms): {grant_ttl}"));
            }
            text
        }
        "set_level" => format!(
            "ZAIN CORE SECURITY LEVEL CHANGE\n\
             Target Level: {}\n\
             Current Level: {} ({})\n\
             Expiry (ms): {expires_at_ms}\n\
             Fencing Epoch: {fencing_epoch}",
            target_level.unwrap_or("A3"),
            approval_level.as_str(),
            approval_level.rp_id()
        ),
        "core_mode_set" => format!(
            "ZAIN CORE ENFORCEMENT MODE CHANGE\n\
             Requested Mode: {}\n\
             Approval Level: {} ({})\n\
             Expiry (ms): {expires_at_ms}\n\
             Fencing Epoch: {fencing_epoch}",
            decision,
            approval_level.as_str(),
            approval_level.rp_id()
        ),
        other => format!(
            "ZAIN CORE APPROVAL CREDENTIAL OPERATION\n\
             Operation: {other}\n\
             Approval Level: {} ({})\n\
             Target: {exact_target}\n\
             Expiry (ms): {expires_at_ms}\n\
             Fencing Epoch: {fencing_epoch}",
            approval_level.as_str(),
            approval_level.rp_id()
        ),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn compute_canonical_challenge(
    op_kind: &str,
    proposal_id: &str,
    logical_operation_id: &str,
    effect_class: &str,
    exact_target: &str,
    input_digest: &str,
    decision: &str,
    scope: &str,
    principal: &str,
    mission_id: &str,
    expiry_ms: u64,
    fencing_epoch: u64,
    display_text_digest: &str,
    approval_level: ApprovalLevel,
    include_scope_in_binding: bool,
) -> Result<[u8; 32], EffectError> {
    compute_canonical_challenge_with_grant_ttl(
        op_kind,
        proposal_id,
        logical_operation_id,
        effect_class,
        exact_target,
        input_digest,
        decision,
        scope,
        principal,
        mission_id,
        expiry_ms,
        fencing_epoch,
        display_text_digest,
        approval_level,
        include_scope_in_binding,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn compute_canonical_challenge_with_grant_ttl(
    op_kind: &str,
    proposal_id: &str,
    logical_operation_id: &str,
    effect_class: &str,
    exact_target: &str,
    input_digest: &str,
    decision: &str,
    scope: &str,
    principal: &str,
    mission_id: &str,
    expiry_ms: u64,
    fencing_epoch: u64,
    display_text_digest: &str,
    approval_level: ApprovalLevel,
    include_scope_in_binding: bool,
    grant_ttl_ms: Option<u64>,
) -> Result<[u8; 32], EffectError> {
    let mut entries = vec![
        (
            CborValue::Text("approval_level".into()),
            CborValue::Text(approval_level.as_str().into()),
        ),
        (
            CborValue::Text("decision".into()),
            CborValue::Text(decision.into()),
        ),
        (
            CborValue::Text("display_text_digest".into()),
            CborValue::Text(display_text_digest.into()),
        ),
        (
            CborValue::Text("effect_class".into()),
            CborValue::Text(effect_class.into()),
        ),
        (
            CborValue::Text("exact_target".into()),
            CborValue::Text(exact_target.into()),
        ),
        (
            CborValue::Text("expiry".into()),
            CborValue::Int(i128::from(expiry_ms)),
        ),
        (
            CborValue::Text("fencing_epoch".into()),
            CborValue::Int(i128::from(fencing_epoch)),
        ),
    ];
    if let Some(grant_ttl) = grant_ttl_ms {
        entries.push((
            CborValue::Text("grant_ttl_ms".into()),
            CborValue::Int(i128::from(grant_ttl)),
        ));
    }
    entries.extend([
        (
            CborValue::Text("input_digest".into()),
            CborValue::Text(input_digest.into()),
        ),
        (
            CborValue::Text("logical_operation_id".into()),
            CborValue::Text(logical_operation_id.into()),
        ),
        (
            CborValue::Text("mission_id".into()),
            CborValue::Text(mission_id.into()),
        ),
        (
            CborValue::Text("op_kind".into()),
            CborValue::Text(op_kind.into()),
        ),
        (
            CborValue::Text("principal".into()),
            CborValue::Text(principal.into()),
        ),
        (
            CborValue::Text("proposal_id".into()),
            CborValue::Text(proposal_id.into()),
        ),
    ]);
    if include_scope_in_binding {
        entries.push((CborValue::Text("scope".into()), CborValue::Text(scope.into())));
    }
    let cbor = cbor_encode_canonical(&CborValue::Map(entries)).map_err(map_crypto_err)?;
    let mut h = Sha256::new();
    h.update(b"zain-approval-v1");
    h.update(&cbor);
    Ok(h.finalize().into())
}

fn summarize_credentials(
    creds: &[StoredApprovalCredential],
) -> Vec<ApprovalCredentialSummaryWire> {
    creds
        .iter()
        .map(|c| ApprovalCredentialSummaryWire {
            credential_id: c.credential_id.clone(),
            kind: c.kind.clone(),
            level: c.enrolled_level.clone(),
            rp_id: c.rp_id.clone(),
            label: c.label.clone(),
            sign_count: c.sign_count,
            created_seq: c.created_seq,
        })
        .collect()
}

fn active_banner_until(config: Option<&StoredApprovalConfig>, now: u64) -> Option<u64> {
    config
        .and_then(|c| c.recovery_banner_until_ms)
        .filter(|&until| until > now)
}

fn base_status_response(
    store: &LedgerStore,
    op: &str,
) -> Result<ApprovalResponsePayload, EffectError> {
    let creds = store.list_active_approval_credentials()?;
    let config = store.get_approval_config()?;
    let enrolled = !creds.is_empty();
    let (active_level, claim_template) = claim_template_for_config(enrolled, config.as_ref());
    let downgraded_from = if enrolled {
        config.as_ref().and_then(|c| c.downgraded_from.clone())
    } else {
        None
    };
    Ok(ApprovalResponsePayload {
        op: op.to_string(),
        enrolled,
        active_level: active_level.to_string(),
        claim_template,
        credentials: summarize_credentials(&creds),
        downgraded_from,
        recovery_banner_until_ms: active_banner_until(config.as_ref(), now_millis()),
        ..Default::default()
    })
}

fn parse_enrolled_webauthn_credential(
    wire: &WebAuthnAssertionWire,
    expected_rp_id: &str,
    expected_challenge_b64: &str,
) -> Result<(String, P256CosePublicKey, u32), EffectError> {
    if wire.credential_id.trim().is_empty() {
        return Err(EffectError::InvalidInput(
            "WebAuthn registration missing credential_id".to_string(),
        ));
    }
    let client_data_bytes = decode_base64url(&wire.client_data_json_b64).map_err(map_crypto_err)?;
    let client_json: serde_json::Value = serde_json::from_slice(&client_data_bytes).map_err(|e| {
        EffectError::InvalidGrant(format!("registration clientDataJSON invalid: {e}"))
    })?;
    let client_type = client_json
        .get("type")
        .and_then(|v| v.as_str())
        .ok_or_else(|| EffectError::InvalidGrant("clientDataJSON missing type".to_string()))?;
    if client_type != "webauthn.create"
        && !(client_type == "webauthn.get" && !wire.signature_b64.trim().is_empty())
    {
        return Err(EffectError::InvalidGrant(format!(
            "invalid WebAuthn registration ceremony type `{client_type}`"
        )));
    }
    verify_client_data_json(
        &client_data_bytes,
        client_type,
        expected_challenge_b64,
        expected_rp_id,
    )
    .map_err(map_crypto_err)?;

    let auth_data_bytes = if let Some(att_b64) = wire.attestation_object_b64.as_deref()
        && !att_b64.trim().is_empty()
    {
        let att = decode_base64url(att_b64).map_err(map_crypto_err)?;
        extract_auth_data_from_attestation_object(&att).map_err(map_crypto_err)?
    } else {
        decode_base64url(&wire.authenticator_data_b64).map_err(map_crypto_err)?
    };
    let parsed_auth = parse_authenticator_data(&auth_data_bytes).map_err(map_crypto_err)?;
    let expected_rp_hash: [u8; 32] = Sha256::digest(expected_rp_id.as_bytes()).into();
    if parsed_auth.rp_id_hash != expected_rp_hash {
        return Err(EffectError::InvalidGrant(format!(
            "registration rpIdHash mismatch for `{expected_rp_id}`"
        )));
    }
    if !parsed_auth.user_present() {
        return Err(EffectError::InvalidGrant(
            "WebAuthn registration missing User Presence (UP) flag".to_string(),
        ));
    }

    let pub_key = if let Some(pk) = parsed_auth.attested_public_key {
        if let Some(ref cred_bytes) = parsed_auth.attested_credential_id {
            let encoded = encode_base64url(cred_bytes);
            if encoded != wire.credential_id {
                return Err(EffectError::InvalidGrant(
                    "attested credentialId does not match credential_id".to_string(),
                ));
            }
        }
        pk
    } else if let Some(pk_b64) = wire.public_key_cose_b64.as_deref()
        && !pk_b64.trim().is_empty()
    {
        let raw_pk = decode_base64url(pk_b64).map_err(map_crypto_err)?;
        decode_p256_cose_key(&raw_pk)
            .or_else(|_| decode_spki_p256_der(&raw_pk))
            .map_err(map_crypto_err)?
    } else {
        return Err(EffectError::InvalidGrant(
            "registration missing attested COSE_Key or public_key_cose_b64".to_string(),
        ));
    };

    // If caller registered via signed assertion proof (`webauthn.get` or signature present), verify ES256 signature too.
    if client_type == "webauthn.get" || !wire.signature_b64.trim().is_empty() {
        let sig = decode_base64url(&wire.signature_b64).map_err(map_crypto_err)?;
        let client_data_hash: [u8; 32] = Sha256::digest(&client_data_bytes).into();
        let mut msg = Vec::with_capacity(auth_data_bytes.len() + 32);
        msg.extend_from_slice(&auth_data_bytes);
        msg.extend_from_slice(&client_data_hash);
        let digest: [u8; 32] = Sha256::digest(&msg).into();
        if !crate::approval_crypto::p256_verify_es256_digest(&pub_key.x, &pub_key.y, &digest, &sig)
            .map_err(map_crypto_err)?
        {
            return Err(EffectError::InvalidGrant(
                "registration signature proof verification failed".to_string(),
            ));
        }
    }

    Ok((wire.credential_id.clone(), pub_key, parsed_auth.sign_count))
}

pub fn verify_webauthn_assertion_against_stored(
    cred: &StoredApprovalCredential,
    expected_rp_id: &str,
    expected_challenge_b64: &str,
    wire: &WebAuthnAssertionWire,
) -> Result<u32, EffectError> {
    if cred.kind != "webauthn" || cred.revoked_seq.is_some() {
        return Err(EffectError::InvalidGrant(format!(
            "credential `{}` is not an active WebAuthn credential",
            cred.credential_id
        )));
    }
    if cred.rp_id != expected_rp_id {
        return Err(EffectError::InvalidGrant(format!(
            "credential `{}` is bound to RP `{}`, not `{expected_rp_id}`",
            cred.credential_id, cred.rp_id
        )));
    }
    let pk_bytes = decode_base64url(&cred.public_key_cose_b64).map_err(map_crypto_err)?;
    let pub_key = decode_p256_cose_key(&pk_bytes).map_err(map_crypto_err)?;
    let client_bytes = decode_base64url(&wire.client_data_json_b64).map_err(map_crypto_err)?;
    let auth_bytes = decode_base64url(&wire.authenticator_data_b64).map_err(map_crypto_err)?;
    let sig_bytes = decode_base64url(&wire.signature_b64).map_err(map_crypto_err)?;
    verify_webauthn_assertion(
        &pub_key,
        expected_rp_id,
        expected_challenge_b64,
        cred.sign_count,
        &client_bytes,
        &auth_bytes,
        &sig_bytes,
    )
    .map_err(map_crypto_err)
}

fn validate_pending_challenge(
    store: &LedgerStore,
    challenge_id: &str,
    expected_op_kind: &str,
    current_epoch: FencingEpoch,
    controls: &ApprovalMutationControls,
) -> Result<StoredApprovalChallenge, EffectError> {
    if challenge_id.trim().is_empty() {
        return Err(EffectError::InvalidInput(
            "challenge_id is required".to_string(),
        ));
    }
    let challenge = store
        .get_approval_challenge(challenge_id)?
        .ok_or_else(|| EffectError::InvalidGrant(format!("unknown challenge_id `{challenge_id}`")))?;
    if challenge.op_kind != expected_op_kind {
        return Err(EffectError::InvalidGrant(format!(
            "challenge `{challenge_id}` is for `{}`, not `{expected_op_kind}`",
            challenge.op_kind
        )));
    }
    if challenge.consumed_seq.is_some() {
        return Err(EffectError::InvalidGrant(format!(
            "challenge `{challenge_id}` has already been consumed"
        )));
    }
    if !controls.skip_expiry_check && now_millis() > challenge.expires_at_ms {
        return Err(EffectError::InvalidGrant(format!(
            "challenge `{challenge_id}` expired"
        )));
    }
    if !controls.skip_epoch_check && challenge.fencing_epoch != current_epoch.get() {
        return Err(EffectError::InvalidGrant(format!(
            "challenge `{challenge_id}` fencing_epoch {} is stale (current {})",
            challenge.fencing_epoch,
            current_epoch.get()
        )));
    }
    Ok(challenge)
}

pub fn consume_verified_core_mode_challenge(
    store: &LedgerStore,
    challenge_id: &str,
    requested_mode: &str,
    current_epoch: FencingEpoch,
    assertion: &WebAuthnAssertionWire,
) -> Result<(StoredApprovalChallenge, String, u32), EffectError> {
    let challenge = validate_pending_challenge(
        store,
        challenge_id,
        "core_mode_set",
        current_epoch,
        &ApprovalMutationControls::STRICT,
    )?;
    if challenge.decision.as_deref() != Some(requested_mode) {
        return Err(EffectError::InvalidGrant(
            "core.mode request does not match signed challenge mode".to_string(),
        ));
    }
    let cred = store
        .get_approval_credential(&assertion.credential_id)?
        .ok_or_else(|| {
            EffectError::InvalidGrant(format!(
                "unknown WebAuthn credential `{}`",
                assertion.credential_id
            ))
        })?;
    if cred.enrolled_level != "A1" && cred.enrolled_level != "A2" {
        return Err(EffectError::InvalidGrant(
            "core.mode changes require an A1/A2 WebAuthn credential (UP=1)".to_string(),
        ));
    }
    let new_sc = verify_webauthn_assertion_against_stored(
        &cred,
        &challenge.rp_id,
        &challenge.challenge_b64,
        assertion,
    )?;
    Ok((challenge, cred.credential_id, new_sc))
}

pub fn verify_persisted_assertion_against_active_webauthn(
    store: &LedgerStore,
    expected_challenge_b64: &str,
    expected_rp_id: &str,
    assertion: &WebAuthnAssertionWire,
) -> Result<(), EffectError> {
    let cred = store
        .get_approval_credential(&assertion.credential_id)?
        .ok_or_else(|| {
            EffectError::InvalidGrant("persisted core.mode credential no longer exists".to_string())
        })?;
    if cred.revoked_seq.is_some()
        || cred.kind != "webauthn"
        || (cred.enrolled_level != "A1" && cred.enrolled_level != "A2")
        || cred.rp_id != expected_rp_id
    {
        return Err(EffectError::InvalidGrant(
            "persisted core.mode credential is revoked, wrong RP, or non-A1/A2 WebAuthn"
                .to_string(),
        ));
    }
    let pk_bytes = decode_base64url(&cred.public_key_cose_b64).map_err(map_crypto_err)?;
    let pub_key = decode_p256_cose_key(&pk_bytes).map_err(map_crypto_err)?;
    let client_bytes = decode_base64url(&assertion.client_data_json_b64).map_err(map_crypto_err)?;
    let auth_bytes = decode_base64url(&assertion.authenticator_data_b64).map_err(map_crypto_err)?;
    let sig_bytes = decode_base64url(&assertion.signature_b64).map_err(map_crypto_err)?;
    verify_webauthn_assertion(
        &pub_key,
        expected_rp_id,
        expected_challenge_b64,
        0,
        &client_bytes,
        &auth_bytes,
        &sig_bytes,
    )
    .map_err(map_crypto_err)?;
    Ok(())
}

/// Process any `approval.op` V2 request through Trusted Core with strict production controls.
pub fn approval_op(
    store: &mut LedgerStore,
    protocol_version: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
) -> Result<ApprovalResponsePayload, EffectError> {
    approval_op_with_controls(
        store,
        protocol_version,
        fencing_epoch,
        payload,
        principal_wire,
        data_root,
        &ApprovalMutationControls::STRICT,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn approval_op_with_controls(
    store: &mut LedgerStore,
    _protocol_version: ProtocolVersion,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
    controls: &ApprovalMutationControls,
) -> Result<ApprovalResponsePayload, EffectError> {
    match payload.op.trim() {
        "status" => base_status_response(store, "status"),
        "prepare" => op_prepare(store, fencing_epoch, payload, principal_wire, controls),
        "enroll" => op_enroll(store, fencing_epoch, payload, principal_wire, controls),
        "credential_add" => {
            op_credential_add(store, fencing_epoch, payload, principal_wire, controls)
        }
        "credential_replace" => {
            op_credential_replace(store, fencing_epoch, payload, principal_wire, controls)
        }
        "credential_remove" => {
            op_credential_remove(store, fencing_epoch, payload, principal_wire, controls)
        }
        "set_level" => op_set_level(store, fencing_epoch, payload, principal_wire, controls),
        "recover" => op_recover(
            store,
            fencing_epoch,
            payload,
            principal_wire,
            data_root,
            controls,
        ),
        "resolve" => op_resolve(store, fencing_epoch, payload, principal_wire, controls),
        other => Err(EffectError::InvalidInput(format!(
            "unknown approval.op `{other}`"
        ))),
    }
}

fn select_signing_webauthn_credential<'a>(
    creds: &'a [StoredApprovalCredential],
    config: Option<&StoredApprovalConfig>,
) -> Result<&'a StoredApprovalCredential, EffectError> {
    let active_level = config.map(|c| c.active_level.as_str()).unwrap_or("A2");
    if (active_level == "A1" || active_level == "A2")
        && let Some(matched) = creds
            .iter()
            .find(|c| c.kind == "webauthn" && c.enrolled_level == active_level)
    {
        return Ok(matched);
    }
    creds
        .iter()
        .filter(|c| c.kind == "webauthn")
        .max_by_key(|c| ApprovalLevel::parse(&c.enrolled_level).ok())
        .ok_or_else(|| {
            EffectError::InvalidGrant(
                "no active WebAuthn credential available for approval operation".to_string(),
            )
        })
}

fn credential_add_target_binding(
    config: Option<&StoredApprovalConfig>,
    payload: &ApprovalRequestPayload,
) -> Result<(String, String, String), EffectError> {
    let kind = payload.credential_kind.as_deref().unwrap_or("webauthn").trim();
    match kind {
        "totp" => Ok((
            "totp".to_string(),
            "A3".to_string(),
            "add:totp:A3".to_string(),
        )),
        "webauthn" => {
            let default_level = config
                .map(|c| c.active_level.as_str())
                .filter(|&l| l == "A1" || l == "A2")
                .unwrap_or("A2");
            let level = ApprovalLevel::parse(payload.target_level.as_deref().unwrap_or(default_level))?;
            if level == ApprovalLevel::A3 {
                return Err(EffectError::InvalidInput(
                    "WebAuthn credential cannot be level A3".to_string(),
                ));
            }
            let lvl = level.as_str().to_string();
            let target = format!("add:webauthn:{lvl}");
            Ok(("webauthn".to_string(), lvl, target))
        }
        other => Err(EffectError::InvalidInput(format!(
            "unknown credential_kind `{other}`"
        ))),
    }
}

fn credential_replace_target_binding(
    store: &LedgerStore,
    payload: &ApprovalRequestPayload,
) -> Result<(StoredApprovalCredential, ApprovalLevel, String), EffectError> {
    let old_cred_id = payload
        .credential_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            EffectError::InvalidInput("credential_id to replace is required".to_string())
        })?;
    let old_cred = store
        .get_approval_credential(old_cred_id)?
        .ok_or_else(|| EffectError::InvalidGrant(format!("unknown credential `{old_cred_id}`")))?;
    if old_cred.revoked_seq.is_some() {
        return Err(EffectError::InvalidGrant(format!(
            "credential `{old_cred_id}` is already revoked"
        )));
    }
    let level = ApprovalLevel::parse(
        payload
            .target_level
            .as_deref()
            .unwrap_or(&old_cred.enrolled_level),
    )?;
    if level == ApprovalLevel::A3 {
        return Err(EffectError::InvalidInput(
            "replacement WebAuthn credential must be A1 or A2".to_string(),
        ));
    }
    let exact = format!("replace:{old_cred_id}:{}", level.as_str());
    Ok((old_cred, level, exact))
}

fn check_credential_remove_lockout_guards(
    store: &LedgerStore,
    target_cred: &StoredApprovalCredential,
) -> Result<(), EffectError> {
    let active_creds = store.list_active_approval_credentials()?;
    let active_webauthn_count = active_creds
        .iter()
        .filter(|c| c.kind == "webauthn")
        .count();
    if target_cred.kind == "webauthn" && active_webauthn_count <= 1 {
        return Err(EffectError::InvalidGrant(
            "cannot remove the last active WebAuthn credential; use recover or credential_replace"
                .to_string(),
        ));
    }
    if let Some(cfg) = store.get_approval_config()?
        && cfg.active_level == target_cred.enrolled_level
        && !active_creds
            .iter()
            .any(|c| c.enrolled_level == cfg.active_level && c.credential_id != target_cred.credential_id)
    {
        return Err(EffectError::InvalidGrant(format!(
            "cannot remove the last active `{}` credential while `{}` is the active approval level; run set_level or credential_replace first",
            cfg.active_level, cfg.active_level
        )));
    }
    Ok(())
}

fn op_prepare(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    principal_wire: &str,
    controls: &ApprovalMutationControls,
) -> Result<ApprovalResponsePayload, EffectError> {
    let op_kind = payload.op_kind.as_deref().unwrap_or("approve").trim();
    let creds = store.list_active_approval_credentials()?;
    let config = store.get_approval_config()?;
    let enrolled = !creds.is_empty();
    let enrollment_locked = config.is_some() || enrolled;
    let now = now_millis();
    let ttl = payload
        .ttl_ms
        .unwrap_or(DEFAULT_CHALLENGE_TTL_MS)
        .clamp(MIN_CHALLENGE_TTL_MS, MAX_CHALLENGE_TTL_MS);
    let mut expires_at_ms = now.saturating_add(ttl);
    let challenge_id = generate_random_id("chal")?;
    if let Some(grant_ttl) = payload.grant_ttl_ms {
        if op_kind != "approve" {
            return Err(EffectError::InvalidInput(
                "grant_ttl_ms is only supported on approve prepare challenges".to_string(),
            ));
        }
        if grant_ttl == 0 {
            return Err(EffectError::InvalidInput(
                "grant_ttl_ms must be greater than 0".to_string(),
            ));
        }
    }

    let (
        project_id,
        proposal_id,
        logical_operation_id,
        effect_class,
        exact_target,
        input_digest,
        decision,
        scope,
        principal,
        mission_id,
        approval_level,
        target_level,
    ): (
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        ApprovalLevel,
        Option<String>,
    ) = match op_kind {
        "approve" => {
            if !enrolled {
                return Err(EffectError::InvalidGrant(
                    "Core approvals are not enrolled; enroll a WebAuthn authenticator first"
                        .to_string(),
                ));
            }
            let pid = payload.proposal_id.as_deref().unwrap_or("").trim();
            if pid.is_empty() {
                return Err(EffectError::InvalidInput(
                    "proposal_id is required for approval prepare".to_string(),
                ));
            }
            let grant = store
                .get_grant_by_id(pid)?
                .ok_or_else(|| EffectError::InvalidGrant(format!("unknown proposal_id `{pid}`")))?;
            if grant.decision != "REQUIRE_APPROVAL" {
                return Err(EffectError::InvalidGrant(format!(
                    "proposal `{pid}` decision is `{}`, expected REQUIRE_APPROVAL",
                    grant.decision
                )));
            }
            if grant.revoked {
                return Err(EffectError::InvalidGrant(format!(
                    "proposal `{pid}` has been revoked"
                )));
            }
            if let Some(grant_exp) = grant.expires_at_ms {
                if !controls.skip_expiry_check && now > grant_exp {
                    return Err(EffectError::InvalidGrant(format!(
                        "proposal `{pid}` expired"
                    )));
                }
                expires_at_ms = expires_at_ms.min(grant_exp);
            }
            let decision_str = match payload.decision.as_deref().unwrap_or("ALLOW").trim() {
                "ALLOW" => "ALLOW".to_string(),
                "DENY" => "DENY".to_string(),
                other => {
                    return Err(EffectError::InvalidInput(format!(
                        "invalid approval decision `{other}`"
                    )));
                }
            };
            let scope_parsed =
                ApprovalScope::parse(payload.scope.as_deref().unwrap_or("once"))?;
            ensure_subagent_once_only_scope(&grant.principal_id, scope_parsed)?;
            let level = ApprovalLevel::parse(
                config
                    .as_ref()
                    .map(|c| c.active_level.as_str())
                    .unwrap_or("A2"),
            )?;
            if scope_parsed == ApprovalScope::Persistent && level == ApprovalLevel::A3 {
                return Err(EffectError::InvalidGrant(
                    "persistent grants require an A1 or A2 hardware WebAuthn assertion (`18 §3`)"
                        .to_string(),
                ));
            }
            (
                grant.project_id,
                grant.grant_id,
                grant.logical_operation_id,
                grant.effect_class,
                grant.exact_target,
                grant.input_digest,
                decision_str,
                scope_parsed.as_str().to_string(),
                grant.principal_id,
                grant.mission_id,
                level,
                None,
            )
        }
        "enroll" => {
            if enrollment_locked {
                return Err(EffectError::InvalidGrant(
                    "Core approvals already enrolled; use credential_add/replace or recover"
                        .to_string(),
                ));
            }
            let target = match payload.target_level.as_deref() {
                Some(raw) => ApprovalLevel::parse(raw)?,
                None => ApprovalLevel::A2,
            };
            if target == ApprovalLevel::A3 {
                return Err(EffectError::InvalidGrant(
                    "initial enrollment must register an A1 or A2 platform WebAuthn authenticator (UP=1)"
                        .to_string(),
                ));
            }
            (
                payload
                    .project_id
                    .clone()
                    .unwrap_or_else(|| "_core".to_string()),
                String::new(),
                challenge_id.clone(),
                "approval.enroll".to_string(),
                target.rp_id().to_string(),
                sha256_hex(target.as_str().as_bytes()),
                "ALLOW".to_string(),
                "once".to_string(),
                principal_wire.to_string(),
                String::new(),
                target,
                Some(target.as_str().to_string()),
            )
        }
        "recover" => {
            if !enrollment_locked {
                return Err(EffectError::InvalidGrant(
                    "no Core approval enrollment exists to recover".to_string(),
                ));
            }
            let target = match payload.target_level.as_deref() {
                Some(raw) => ApprovalLevel::parse(raw)?,
                None => ApprovalLevel::A2,
            };
            if target == ApprovalLevel::A3 {
                return Err(EffectError::InvalidInput(
                    "recovery replacement credential must be A1 or A2 WebAuthn".to_string(),
                ));
            }
            (
                payload
                    .project_id
                    .clone()
                    .unwrap_or_else(|| "_core".to_string()),
                String::new(),
                challenge_id.clone(),
                "approval.recover".to_string(),
                target.rp_id().to_string(),
                sha256_hex(target.as_str().as_bytes()),
                "ALLOW".to_string(),
                "once".to_string(),
                principal_wire.to_string(),
                String::new(),
                target,
                Some(target.as_str().to_string()),
            )
        }
        "credential_add" => {
            if !enrolled {
                return Err(EffectError::InvalidGrant(
                    "Core approvals must be enrolled before managing credentials".to_string(),
                ));
            }
            let active_webauthn = select_signing_webauthn_credential(&creds, config.as_ref())?;
            let level = ApprovalLevel::parse(&active_webauthn.enrolled_level)?;
            let (_kind, bound_level, target_str) =
                credential_add_target_binding(config.as_ref(), payload)?;
            (
                payload
                    .project_id
                    .clone()
                    .unwrap_or_else(|| "_core".to_string()),
                String::new(),
                challenge_id.clone(),
                "approval.credential_add".to_string(),
                target_str.clone(),
                sha256_hex(target_str.as_bytes()),
                "ALLOW".to_string(),
                "once".to_string(),
                principal_wire.to_string(),
                String::new(),
                level,
                Some(bound_level),
            )
        }
        "credential_replace" => {
            if !enrolled {
                return Err(EffectError::InvalidGrant(
                    "Core approvals must be enrolled before managing credentials".to_string(),
                ));
            }
            let active_webauthn = select_signing_webauthn_credential(&creds, config.as_ref())?;
            let level = ApprovalLevel::parse(&active_webauthn.enrolled_level)?;
            let (_old_cred, target, target_str) =
                credential_replace_target_binding(store, payload)?;
            (
                payload
                    .project_id
                    .clone()
                    .unwrap_or_else(|| "_core".to_string()),
                String::new(),
                challenge_id.clone(),
                "approval.credential_replace".to_string(),
                target_str.clone(),
                sha256_hex(target_str.as_bytes()),
                "ALLOW".to_string(),
                "once".to_string(),
                principal_wire.to_string(),
                String::new(),
                level,
                Some(target.as_str().to_string()),
            )
        }
        "credential_remove" => {
            if !enrolled {
                return Err(EffectError::InvalidGrant(
                    "Core approvals must be enrolled before managing credentials".to_string(),
                ));
            }
            let active_webauthn = select_signing_webauthn_credential(&creds, config.as_ref())?;
            let level = ApprovalLevel::parse(&active_webauthn.enrolled_level)?;
            let target_id = payload
                .credential_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    EffectError::InvalidInput(
                        "credential_id is required for credential_remove".to_string(),
                    )
                })?;
            let target_cred = store
                .get_approval_credential(target_id)?
                .ok_or_else(|| EffectError::InvalidGrant(format!("unknown credential `{target_id}`")))?;
            if target_cred.revoked_seq.is_some() {
                return Err(EffectError::InvalidGrant(format!(
                    "credential `{target_id}` is already revoked"
                )));
            }
            check_credential_remove_lockout_guards(store, &target_cred)?;
            let target_str = format!("remove:{target_id}");
            (
                payload
                    .project_id
                    .clone()
                    .unwrap_or_else(|| "_core".to_string()),
                String::new(),
                challenge_id.clone(),
                "approval.credential_remove".to_string(),
                target_str.clone(),
                sha256_hex(target_str.as_bytes()),
                "ALLOW".to_string(),
                "once".to_string(),
                principal_wire.to_string(),
                String::new(),
                level,
                Some(target_cred.enrolled_level),
            )
        }
        "set_level" => {
            if !enrolled {
                return Err(EffectError::InvalidGrant(
                    "Core approvals must be enrolled before switching approval level".to_string(),
                ));
            }
            let active_level = ApprovalLevel::parse(
                config
                    .as_ref()
                    .map(|c| c.active_level.as_str())
                    .unwrap_or("A2"),
            )?;
            let target = ApprovalLevel::parse(
                payload.target_level.as_deref().ok_or_else(|| {
                    EffectError::InvalidInput("target_level is required for set_level".to_string())
                })?,
            )?;
            // Downgrade (target < active) requires assertion at current higher level (`APR-09`);
            // Upgrade (target > active) requires assertion at target WebAuthn level.
            let signing_level = if target < active_level {
                active_level
            } else {
                target
            };
            if signing_level == ApprovalLevel::A3 {
                return Err(EffectError::InvalidGrant(
                    "changing security level requires an A1 or A2 WebAuthn authenticator".to_string(),
                ));
            }
            (
                payload
                    .project_id
                    .clone()
                    .unwrap_or_else(|| "_core".to_string()),
                String::new(),
                challenge_id.clone(),
                "approval.set_level".to_string(),
                target.as_str().to_string(),
                sha256_hex(target.as_str().as_bytes()),
                "ALLOW".to_string(),
                "once".to_string(),
                principal_wire.to_string(),
                String::new(),
                signing_level,
                Some(target.as_str().to_string()),
            )
        }
        "core_mode_set" => {
            if !enrolled {
                return Err(EffectError::InvalidGrant(
                    "Core WebAuthn must be enrolled to sign dev core.mode changes".to_string(),
                ));
            }
            let webauthn_cred = select_signing_webauthn_credential(&creds, config.as_ref())?;
            let level = ApprovalLevel::parse(&webauthn_cred.enrolled_level)?;
            let mode_str = payload.decision.as_deref().unwrap_or("OBSERVE").trim();
            (
                "_core".to_string(),
                String::new(),
                challenge_id.clone(),
                "core.mode".to_string(),
                mode_str.to_string(),
                sha256_hex(mode_str.as_bytes()),
                mode_str.to_string(),
                "once".to_string(),
                principal_wire.to_string(),
                String::new(),
                level,
                None,
            )
        }
        other => {
            return Err(EffectError::InvalidInput(format!(
                "unknown approval prepare op_kind `{other}`"
            )));
        }
    };

    let grant_ttl_ms = if op_kind == "approve" {
        payload.grant_ttl_ms
    } else {
        None
    };
    let display_text = render_canonical_display_text_with_grant_ttl(
        op_kind,
        &proposal_id,
        &logical_operation_id,
        &effect_class,
        &exact_target,
        &input_digest,
        &decision,
        &scope,
        &principal,
        &mission_id,
        expires_at_ms,
        fencing_epoch.get(),
        approval_level,
        target_level.as_deref(),
        grant_ttl_ms,
    );
    let display_text_digest = sha256_hex(display_text.as_bytes());
    let challenge_bytes = compute_canonical_challenge_with_grant_ttl(
        op_kind,
        &proposal_id,
        &logical_operation_id,
        &effect_class,
        &exact_target,
        &input_digest,
        &decision,
        &scope,
        &principal,
        &mission_id,
        expires_at_ms,
        fencing_epoch.get(),
        &display_text_digest,
        approval_level,
        !controls.drop_scope_from_challenge,
        grant_ttl_ms,
    )?;
    let challenge_b64 = encode_base64url(&challenge_bytes);

    let event_payload = serde_json::json!({
        "challenge_id": challenge_id,
        "op_kind": op_kind,
        "challenge_b64": challenge_b64,
        "rp_id": approval_level.rp_id(),
        "proposal_id": if proposal_id.is_empty() { None } else { Some(proposal_id.as_str()) },
        "logical_operation_id": if logical_operation_id.is_empty() { None } else { Some(logical_operation_id.as_str()) },
        "effect_class": effect_class,
        "exact_target": exact_target,
        "input_digest": input_digest,
        "decision": decision,
        "scope": scope,
        "principal": principal,
        "mission_id": mission_id,
        "display_text": display_text,
        "display_text_digest": display_text_digest,
        "approval_level": approval_level.as_str(),
        "target_level": target_level,
        "fencing_epoch": fencing_epoch.get(),
        "expires_at_ms": expires_at_ms,
        "grant_ttl_ms": grant_ttl_ms,
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "approval.challenge_prepared",
        &project_id,
        &challenge_id,
        principal_wire,
        event_payload,
        now,
    )?;

    let mut resp = base_status_response(store, "prepare")?;
    resp.challenge_id = Some(challenge_id);
    resp.challenge_base64url = Some(challenge_b64);
    resp.rp_id = Some(approval_level.rp_id().to_string());
    resp.display_text = Some(display_text);
    resp.display_text_digest = Some(display_text_digest);
    resp.expires_at_ms = Some(expires_at_ms);
    resp.fencing_epoch = Some(fencing_epoch.get());
    resp.approval_level = Some(approval_level.as_str().to_string());
    resp.decision = Some(decision);
    resp.scope = Some(scope);
    resp.ledger_seq = Some(ledger_seq);
    resp.ledger_hash = Some(ledger_hash);
    Ok(resp)
}

fn op_enroll(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    principal_wire: &str,
    controls: &ApprovalMutationControls,
) -> Result<ApprovalResponsePayload, EffectError> {
    if store.is_approval_enrollment_locked()? {
        return Err(EffectError::InvalidGrant(
            "Core approvals already enrolled; use credential_add, credential_replace, or recover"
                .to_string(),
        ));
    }
    let challenge_id = payload.challenge_id.as_deref().unwrap_or("");
    let challenge = validate_pending_challenge(
        store,
        challenge_id,
        "enroll",
        fencing_epoch,
        controls,
    )?;
    let reg = payload
        .new_credential
        .as_ref()
        .or(payload.assertion.as_ref())
        .ok_or_else(|| {
            EffectError::InvalidInput(
                "WebAuthn registration payload (new_credential/assertion) is required for enroll"
                    .to_string(),
            )
        })?;
    let enrolled_level = ApprovalLevel::parse(&challenge.approval_level)?;
    let (cred_id, pub_key, sign_count) =
        parse_enrolled_webauthn_credential(reg, enrolled_level.rp_id(), &challenge.challenge_b64)?;
    let pub_key_cose = encode_p256_cose_key(&pub_key).map_err(map_crypto_err)?;
    let pub_key_b64 = encode_base64url(&pub_key_cose);
    let recovery_code = generate_recovery_code()?;
    let recovery_hash_phc = hash_recovery_code_phc(&recovery_code).map_err(map_crypto_err)?;
    let label = payload
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Primary Device Passkey");

    let now = now_millis();
    let event_payload = serde_json::json!({
        "challenge_id": challenge_id,
        "credential_id": cred_id,
        "kind": "webauthn",
        "enrolled_level": enrolled_level.as_str(),
        "rp_id": enrolled_level.rp_id(),
        "public_key_cose_b64": pub_key_b64,
        "sign_count": sign_count,
        "label": label,
        "active_level": enrolled_level.as_str(),
        "recovery_hash_phc": recovery_hash_phc,
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        "approval.enrolled",
        payload.project_id.as_deref().unwrap_or("_core"),
        &cred_id,
        principal_wire,
        event_payload,
        now,
    )?;

    let mut resp = base_status_response(store, "enroll")?;
    resp.credential_id = Some(cred_id);
    resp.recovery_code = Some(recovery_code);
    resp.ledger_seq = Some(ledger_seq);
    resp.ledger_hash = Some(ledger_hash);
    Ok(resp)
}

fn verify_credential_management_auth(
    store: &LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    expected_op_kind: &str,
    controls: &ApprovalMutationControls,
) -> Result<(Option<StoredApprovalChallenge>, Option<String>, Option<u32>), EffectError> {
    if controls.skip_credential_manage_auth {
        return Ok((None, None, None));
    }
    if payload
        .recovery_code
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        return Err(EffectError::InvalidGrant(
            "recovery_code is only valid with atomic op='recover' (`APR-04`); provide a current WebAuthn assertion"
                .to_string(),
        ));
    }

    let challenge_id = payload
        .challenge_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            EffectError::InvalidGrant(
                "existing-credential WebAuthn assertion is required (`APR-03`)".to_string(),
            )
        })?;
    let assertion = payload.assertion.as_ref().ok_or_else(|| {
        EffectError::InvalidGrant(
            "existing-credential WebAuthn assertion is required (`APR-03`)".to_string(),
        )
    })?;
    let challenge =
        validate_pending_challenge(store, challenge_id, expected_op_kind, fencing_epoch, controls)?;
    let cred = store
        .get_approval_credential(&assertion.credential_id)?
        .ok_or_else(|| {
            EffectError::InvalidGrant(format!(
                "unknown credential `{}`",
                assertion.credential_id
            ))
        })?;
    if cred.enrolled_level != challenge.approval_level {
        return Err(EffectError::InvalidGrant(format!(
            "credential `{}` level `{}` does not match challenge level `{}`",
            cred.credential_id, cred.enrolled_level, challenge.approval_level
        )));
    }
    let new_sc = verify_webauthn_assertion_against_stored(
        &cred,
        &challenge.rp_id,
        &challenge.challenge_b64,
        assertion,
    )?;
    Ok((
        Some(challenge),
        Some(cred.credential_id),
        Some(new_sc),
    ))
}

fn op_credential_add(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    principal_wire: &str,
    controls: &ApprovalMutationControls,
) -> Result<ApprovalResponsePayload, EffectError> {
    if !store.has_enrolled_approval_credentials()? {
        return Err(EffectError::InvalidGrant(
            "must run initial enroll before credential_add".to_string(),
        ));
    }
    let config = store.get_approval_config()?;
    let (kind, bound_level, expected_exact_target) =
        credential_add_target_binding(config.as_ref(), payload)?;
    let (auth_challenge, used_cred_id, new_sign_count) = verify_credential_management_auth(
        store,
        fencing_epoch,
        payload,
        "credential_add",
        controls,
    )?;
    if let Some(ch) = auth_challenge.as_ref()
        && (ch.exact_target.as_deref() != Some(expected_exact_target.as_str())
            || ch.target_level.as_deref() != Some(bound_level.as_str()))
    {
        return Err(EffectError::InvalidGrant(
            "credential_add parameters do not match prepared approval challenge".to_string(),
        ));
    }
    let auth_challenge_id = auth_challenge.as_ref().map(|c| c.challenge_id.clone());
    let now = now_millis();

    match kind.as_str() {
        "totp" => {
            let mut secret = [0u8; 20];
            random_bytes(&mut secret).map_err(map_crypto_err)?;
            let cred_id = generate_random_id("totp")?;
            let secret_hex = encode_hex(&secret);
            let secret_sha256 = sha256_hex(&secret);
            let secret_base32 = encode_base32(&secret);
            let label = payload
                .label
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Authenticator App (TOTP)");

            // Keep raw TOTP secret strictly in non-exported local SQLite table (`T6`), never in ledger_events!
            store.put_local_totp_secret(&cred_id, &secret_hex, &secret_sha256)?;
            let event_payload = serde_json::json!({
                "challenge_id": auth_challenge_id,
                "used_credential_id": used_cred_id,
                "new_sign_count": new_sign_count,
                "credential_id": cred_id,
                "kind": "totp",
                "enrolled_level": "A3",
                "rp_id": RP_ID_A3_TOTP,
                "public_key_cose_b64": format!("totp-sha256:{secret_sha256}"),
                "sign_count": 0,
                "label": label,
            })
            .to_string();
            let (ledger_seq, ledger_hash) = store.append_event(
                "approval.credential_added",
                payload.project_id.as_deref().unwrap_or("_core"),
                &cred_id,
                principal_wire,
                event_payload,
                now,
            )?;

            let mut resp = base_status_response(store, "credential_add")?;
            resp.credential_id = Some(cred_id);
            resp.totp_secret_base32 = Some(secret_base32.clone());
            resp.otpauth_uri = Some(format!(
                "otpauth://totp/Zain:Approval?secret={secret_base32}&issuer=Zain&algorithm=SHA1&digits=6&period=30"
            ));
            resp.ledger_seq = Some(ledger_seq);
            resp.ledger_hash = Some(ledger_hash);
            Ok(resp)
        }
        "webauthn" => {
            let new_cred = payload.new_credential.as_ref().ok_or_else(|| {
                EffectError::InvalidInput("new_credential is required to add WebAuthn key".to_string())
            })?;
            let level = ApprovalLevel::parse(&bound_level)?;
            let expected_challenge_b64 = if let Some(ch) = auth_challenge.as_ref() {
                ch.challenge_b64.clone()
            } else {
                // Mutant-only skip_credential_manage_auth path
                let cid = payload.challenge_id.as_deref().unwrap_or("");
                store
                    .get_approval_challenge(cid)?
                    .ok_or_else(|| EffectError::InvalidGrant("prepared challenge required".to_string()))?
                    .challenge_b64
            };
            let (cred_id, pub_key, sign_count) =
                parse_enrolled_webauthn_credential(new_cred, level.rp_id(), &expected_challenge_b64)?;
            let pub_key_cose = encode_p256_cose_key(&pub_key).map_err(map_crypto_err)?;
            let label = payload
                .label
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Secondary Passkey");
            let event_payload = serde_json::json!({
                "challenge_id": auth_challenge_id,
                "used_credential_id": used_cred_id,
                "new_sign_count": new_sign_count,
                "credential_id": cred_id,
                "kind": "webauthn",
                "enrolled_level": level.as_str(),
                "rp_id": level.rp_id(),
                "public_key_cose_b64": encode_base64url(&pub_key_cose),
                "sign_count": sign_count,
                "label": label,
            })
            .to_string();
            let (ledger_seq, ledger_hash) = store.append_event(
                "approval.credential_added",
                payload.project_id.as_deref().unwrap_or("_core"),
                &cred_id,
                principal_wire,
                event_payload,
                now,
            )?;
            let mut resp = base_status_response(store, "credential_add")?;
            resp.credential_id = Some(cred_id);
            resp.ledger_seq = Some(ledger_seq);
            resp.ledger_hash = Some(ledger_hash);
            Ok(resp)
        }
        other => Err(EffectError::InvalidInput(format!(
            "unknown credential_kind `{other}`"
        ))),
    }
}

fn op_credential_replace(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    principal_wire: &str,
    controls: &ApprovalMutationControls,
) -> Result<ApprovalResponsePayload, EffectError> {
    let (old_cred, level, expected_exact_target) =
        credential_replace_target_binding(store, payload)?;
    let old_cred_id = old_cred.credential_id.as_str();
    let (auth_challenge, used_cred_id, new_sign_count) = verify_credential_management_auth(
        store,
        fencing_epoch,
        payload,
        "credential_replace",
        controls,
    )?;
    if let Some(ch) = auth_challenge.as_ref()
        && (ch.exact_target.as_deref() != Some(expected_exact_target.as_str())
            || ch.target_level.as_deref() != Some(level.as_str()))
    {
        return Err(EffectError::InvalidGrant(
            "credential_replace parameters do not match prepared approval challenge".to_string(),
        ));
    }
    let auth_challenge_id = auth_challenge.as_ref().map(|c| c.challenge_id.clone());
    let new_cred = payload.new_credential.as_ref().ok_or_else(|| {
        EffectError::InvalidInput("new_credential is required for credential_replace".to_string())
    })?;
    let expected_challenge_b64 = if let Some(ch) = auth_challenge.as_ref() {
        ch.challenge_b64.clone()
    } else {
        let cid = payload.challenge_id.as_deref().unwrap_or("");
        store
            .get_approval_challenge(cid)?
            .ok_or_else(|| EffectError::InvalidGrant("prepared challenge required".to_string()))?
            .challenge_b64
    };
    let (new_cred_id, pub_key, sign_count) =
        parse_enrolled_webauthn_credential(new_cred, level.rp_id(), &expected_challenge_b64)?;
    let pub_key_cose = encode_p256_cose_key(&pub_key).map_err(map_crypto_err)?;
    let label = payload
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&old_cred.label);

    let event_payload = serde_json::json!({
        "challenge_id": auth_challenge_id,
        "used_credential_id": used_cred_id,
        "new_sign_count": new_sign_count,
        "old_credential_id": old_cred_id,
        "new_credential": {
            "credential_id": new_cred_id,
            "kind": "webauthn",
            "enrolled_level": level.as_str(),
            "rp_id": level.rp_id(),
            "public_key_cose_b64": encode_base64url(&pub_key_cose),
            "sign_count": sign_count,
            "label": label,
        }
    })
    .to_string();

    if old_cred.kind == "totp" {
        store.delete_local_totp_secret(old_cred_id)?;
    }

    let (ledger_seq, ledger_hash) = store.append_event(
        "approval.credential_replaced",
        payload.project_id.as_deref().unwrap_or("_core"),
        &new_cred_id,
        principal_wire,
        event_payload,
        now_millis(),
    )?;

    let mut resp = base_status_response(store, "credential_replace")?;
    resp.credential_id = Some(new_cred_id);
    resp.ledger_seq = Some(ledger_seq);
    resp.ledger_hash = Some(ledger_hash);
    Ok(resp)
}

fn op_credential_remove(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    principal_wire: &str,
    controls: &ApprovalMutationControls,
) -> Result<ApprovalResponsePayload, EffectError> {
    let target_id = payload
        .credential_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            EffectError::InvalidInput("credential_id is required for credential_remove".to_string())
        })?;
    let target_cred = store
        .get_approval_credential(target_id)?
        .ok_or_else(|| EffectError::InvalidGrant(format!("unknown credential `{target_id}`")))?;
    if target_cred.revoked_seq.is_some() {
        return Err(EffectError::InvalidGrant(format!(
            "credential `{target_id}` is already revoked"
        )));
    }
    check_credential_remove_lockout_guards(store, &target_cred)?;

    // 17 §4.4: Remove requires an assertion (not recovery_code).
    let (auth_challenge, used_cred_id, new_sign_count) = verify_credential_management_auth(
        store,
        fencing_epoch,
        payload,
        "credential_remove",
        controls,
    )?;
    let expected_exact_target = format!("remove:{target_id}");
    if let Some(ch) = auth_challenge.as_ref()
        && ch.exact_target.as_deref() != Some(expected_exact_target.as_str())
    {
        return Err(EffectError::InvalidGrant(
            "credential_remove target credential_id does not match prepared approval challenge"
                .to_string(),
        ));
    }
    let auth_challenge_id = auth_challenge.as_ref().map(|c| c.challenge_id.clone());

    if target_cred.kind == "totp" {
        store.delete_local_totp_secret(target_id)?;
    }
    let event_payload = serde_json::json!({
        "challenge_id": auth_challenge_id,
        "used_credential_id": used_cred_id,
        "new_sign_count": new_sign_count,
        "credential_id": target_id,
    })
    .to_string();
    let (ledger_seq, ledger_hash) = store.append_event(
        "approval.credential_removed",
        payload.project_id.as_deref().unwrap_or("_core"),
        target_id,
        principal_wire,
        event_payload,
        now_millis(),
    )?;
    let mut resp = base_status_response(store, "credential_remove")?;
    resp.credential_id = Some(target_id.to_string());
    resp.ledger_seq = Some(ledger_seq);
    resp.ledger_hash = Some(ledger_hash);
    Ok(resp)
}

fn op_set_level(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    principal_wire: &str,
    controls: &ApprovalMutationControls,
) -> Result<ApprovalResponsePayload, EffectError> {
    let creds = store.list_active_approval_credentials()?;
    let config = store
        .get_approval_config()?
        .filter(|_| !creds.is_empty())
        .ok_or_else(|| {
            EffectError::InvalidGrant("Core approvals must be enrolled first".to_string())
        })?;
    let from_level = ApprovalLevel::parse(&config.active_level)?;
    let to_level = ApprovalLevel::parse(
        payload.target_level.as_deref().ok_or_else(|| {
            EffectError::InvalidInput("target_level is required for set_level".to_string())
        })?,
    )?;

    if to_level == ApprovalLevel::A3 && !creds.iter().any(|c| c.kind == "totp") {
        return Err(EffectError::InvalidGrant(
            "cannot switch to A3 before adding a TOTP credential".to_string(),
        ));
    }
    if (to_level == ApprovalLevel::A1 || to_level == ApprovalLevel::A2)
        && !creds
            .iter()
            .any(|c| c.kind == "webauthn" && c.enrolled_level == to_level.as_str())
    {
        return Err(EffectError::InvalidGrant(format!(
            "cannot switch to {} without an active {} WebAuthn credential",
            to_level.as_str(),
            to_level.as_str()
        )));
    }

    let mut used_cred_id = None;
    let mut new_sign_count = None;
    let mut challenge_id_str = None;
    if !controls.skip_downgrade_assertion {
        let cid = payload
            .challenge_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                EffectError::InvalidGrant(
                    "challenge_id and current-level WebAuthn assertion are required to change approval level (`APR-09`)"
                        .to_string(),
                )
            })?;
        let assertion = payload.assertion.as_ref().ok_or_else(|| {
            EffectError::InvalidGrant(
                "WebAuthn assertion at current level is required for level change (`APR-09`)"
                    .to_string(),
            )
        })?;
        let challenge = validate_pending_challenge(store, cid, "set_level", fencing_epoch, controls)?;
        if challenge.target_level.as_deref() != Some(to_level.as_str()) {
            return Err(EffectError::InvalidGrant(
                "set_level target_level does not match signed challenge".to_string(),
            ));
        }
        let expected_signer_level = if to_level < from_level {
            from_level
        } else {
            to_level
        };
        let cred = store
            .get_approval_credential(&assertion.credential_id)?
            .ok_or_else(|| {
                EffectError::InvalidGrant(format!("unknown credential `{}`", assertion.credential_id))
            })?;
        if cred.enrolled_level != expected_signer_level.as_str() {
            return Err(EffectError::InvalidGrant(format!(
                "level change requires assertion from `{}` credential, got `{}`",
                expected_signer_level.as_str(),
                cred.enrolled_level
            )));
        }
        let sc = verify_webauthn_assertion_against_stored(
            &cred,
            &challenge.rp_id,
            &challenge.challenge_b64,
            assertion,
        )?;
        used_cred_id = Some(cred.credential_id);
        new_sign_count = Some(sc);
        challenge_id_str = Some(cid.to_string());
    }

    let downgraded_from = if to_level < from_level {
        Some(
            config
                .downgraded_from
                .clone()
                .unwrap_or_else(|| from_level.as_str().to_string()),
        )
    } else if to_level == ApprovalLevel::A1 {
        None
    } else {
        config
            .downgraded_from
            .clone()
            .filter(|orig| ApprovalLevel::parse(orig).is_ok_and(|o| to_level < o))
    };
    let now = now_millis();
    let downgraded_seq = downgraded_from
        .as_ref()
        .map(|_| store.chain_summary().map(|s| s.head_seq + 1).unwrap_or(1));

    let event_payload = serde_json::json!({
        "challenge_id": challenge_id_str,
        "used_credential_id": used_cred_id,
        "new_sign_count": new_sign_count,
        "from_level": from_level.as_str(),
        "to_level": to_level.as_str(),
        "downgraded_from": downgraded_from,
        "downgraded_seq": downgraded_seq,
    })
    .to_string();
    let (ledger_seq, ledger_hash) = store.append_event(
        "approval.level_changed",
        payload.project_id.as_deref().unwrap_or("_core"),
        to_level.as_str(),
        principal_wire,
        event_payload,
        now,
    )?;

    let mut resp = base_status_response(store, "set_level")?;
    resp.approval_level = Some(to_level.as_str().to_string());
    resp.ledger_seq = Some(ledger_seq);
    resp.ledger_hash = Some(ledger_hash);
    Ok(resp)
}

fn op_recover(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    principal_wire: &str,
    data_root: Option<&Path>,
    controls: &ApprovalMutationControls,
) -> Result<ApprovalResponsePayload, EffectError> {
    if !store.is_approval_enrollment_locked()? {
        return Err(EffectError::InvalidGrant(
            "no Core approval enrollment exists to recover".to_string(),
        ));
    }
    let raw_code = payload
        .recovery_code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| EffectError::InvalidInput("recovery_code is required".to_string()))?;
    let config = store.get_approval_config()?.ok_or_else(|| {
        EffectError::InvalidGrant("no Core approval enrollment exists to recover".to_string())
    })?;
    let phc = config
        .recovery_hash_phc
        .as_deref()
        .ok_or_else(|| EffectError::InvalidGrant("no recovery code registered".to_string()))?;
    if !verify_recovery_code_phc(raw_code, phc).map_err(map_crypto_err)? {
        return Err(EffectError::InvalidGrant(
            "invalid recovery code (`APR-04`)".to_string(),
        ));
    }

    let challenge_id = payload
        .challenge_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            EffectError::InvalidInput(
                "challenge_id from op='prepare' (op_kind='recover') is required for recover (`P0-2`)"
                    .to_string(),
            )
        })?;
    let challenge =
        validate_pending_challenge(store, challenge_id, "recover", fencing_epoch, controls)?;
    let new_cred = payload.new_credential.as_ref().ok_or_else(|| {
        EffectError::InvalidInput(
            "new_credential WebAuthn registration is required for atomic recover (`P0-2`)"
                .to_string(),
        )
    })?;
    let target = ApprovalLevel::parse(
        payload
            .target_level
            .as_deref()
            .or(challenge.target_level.as_deref())
            .unwrap_or("A2"),
    )?;
    if target == ApprovalLevel::A3 {
        return Err(EffectError::InvalidInput(
            "recovery replacement credential must be A1 or A2 WebAuthn".to_string(),
        ));
    }
    if challenge.target_level.as_deref() != Some(target.as_str()) {
        return Err(EffectError::InvalidGrant(
            "recover target_level does not match prepared recovery challenge".to_string(),
        ));
    }
    let (cred_id, pub_key, sign_count) =
        parse_enrolled_webauthn_credential(new_cred, target.rp_id(), &challenge.challenge_b64)?;
    let cose = encode_p256_cose_key(&pub_key).map_err(map_crypto_err)?;
    let new_cred_json = serde_json::json!({
        "credential_id": cred_id,
        "kind": "webauthn",
        "enrolled_level": target.as_str(),
        "rp_id": target.rp_id(),
        "public_key_cose_b64": encode_base64url(&cose),
        "sign_count": sign_count,
        "label": payload.label.as_deref().unwrap_or("Recovered Device Passkey"),
    });

    let next_recovery_code = generate_recovery_code()?;
    let next_recovery_hash_phc =
        hash_recovery_code_phc(&next_recovery_code).map_err(map_crypto_err)?;
    let now = now_millis();
    let banner_until = now.saturating_add(RECOVERY_BANNER_DURATION_MS);

    let new_epoch = if let Some(root) = data_root {
        let mut minted =
            mint_fencing_epoch(root).map_err(|e| EffectError::InvalidInput(e.to_string()))?;
        while minted.get() <= fencing_epoch.get() {
            minted =
                mint_fencing_epoch(root).map_err(|e| EffectError::InvalidInput(e.to_string()))?;
        }
        minted
    } else {
        fencing_epoch.bump()
    };

    store.delete_all_local_totp_secrets()?;

    let event_kind = if controls.skip_recovery_grant_revocation {
        "approval.recovered_mutant_no_revoke"
    } else {
        "approval.recovered"
    };
    let event_payload = serde_json::json!({
        "challenge_id": challenge_id,
        "recovery_hash_phc": next_recovery_hash_phc,
        "recovery_banner_until_ms": banner_until,
        "revoke_existing_credentials": true,
        "new_fencing_epoch": new_epoch.get(),
        "active_level": target.as_str(),
        "new_credential": new_cred_json,
    })
    .to_string();

    let (ledger_seq, ledger_hash) = store.append_event(
        event_kind,
        payload.project_id.as_deref().unwrap_or("_core"),
        "recovery",
        principal_wire,
        event_payload,
        now,
    )?;

    let mut resp = base_status_response(store, "recover")?;
    resp.credential_id = Some(cred_id);
    resp.recovery_code = Some(next_recovery_code);
    resp.recovery_banner_until_ms = Some(banner_until);
    resp.new_fencing_epoch = Some(new_epoch.get());
    resp.fencing_epoch = Some(new_epoch.get());
    resp.ledger_seq = Some(ledger_seq);
    resp.ledger_hash = Some(ledger_hash);
    Ok(resp)
}

fn op_resolve(
    store: &mut LedgerStore,
    fencing_epoch: FencingEpoch,
    payload: &ApprovalRequestPayload,
    principal_wire: &str,
    controls: &ApprovalMutationControls,
) -> Result<ApprovalResponsePayload, EffectError> {
    if !store.has_enrolled_approval_credentials()? {
        return Err(EffectError::InvalidGrant(
            "Core approvals are not enrolled".to_string(),
        ));
    }
    let challenge_id = payload.challenge_id.as_deref().unwrap_or("");
    let challenge =
        validate_pending_challenge(store, challenge_id, "approve", fencing_epoch, controls)?;

    let challenge_proposal_id = challenge
        .proposal_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| EffectError::InvalidGrant("challenge missing proposal_id".to_string()))?;
    let challenge_op_id = challenge
        .logical_operation_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            EffectError::InvalidGrant("challenge missing logical_operation_id".to_string())
        })?;
    let challenge_decision = challenge.decision.as_deref().unwrap_or("ALLOW");
    let challenge_scope_raw = challenge.scope.as_deref().unwrap_or("once");

    // Enforce strict caller-request-vs-signed-challenge parity (`APR-02`, `T3`).
    if let Some(req_pid) = payload.proposal_id.as_deref().filter(|s| !s.trim().is_empty())
        && req_pid != challenge_proposal_id
    {
        return Err(EffectError::InvalidGrant(
            "proposal_id does not match signed approval challenge (`T3`)".to_string(),
        ));
    }
    if let Some(req_op) = payload
        .logical_operation_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        && req_op != challenge_op_id
    {
        return Err(EffectError::InvalidGrant(
            "logical_operation_id does not match signed approval challenge (`T3`)".to_string(),
        ));
    }
    if let Some(req_decision) = payload.decision.as_deref().filter(|s| !s.trim().is_empty())
        && req_decision != challenge_decision
    {
        return Err(EffectError::InvalidGrant(
            "decision does not match signed approval challenge".to_string(),
        ));
    }
    if let Some(req_scope) = payload.scope.as_deref().filter(|s| !s.trim().is_empty())
        && req_scope != challenge_scope_raw
        && !controls.drop_scope_from_challenge
    {
        return Err(EffectError::InvalidGrant(
            "scope does not match signed approval challenge (`APR-02`)".to_string(),
        ));
    }
    if let Some(req_grant_ttl) = payload.grant_ttl_ms
        && Some(req_grant_ttl) != challenge.grant_ttl_ms
    {
        return Err(EffectError::InvalidGrant(
            "grant_ttl_ms does not match signed approval challenge (`APR-02`)".to_string(),
        ));
    }
    if let Some(req_rp) = payload.expected_rp_id.as_deref().filter(|s| !s.trim().is_empty())
        && req_rp != challenge.rp_id
    {
        return Err(EffectError::InvalidGrant(
            "expected_rp_id does not match signed challenge RP".to_string(),
        ));
    }

    let grant = store
        .get_grant_by_id(challenge_proposal_id)?
        .ok_or_else(|| {
            EffectError::InvalidGrant(format!("proposal `{challenge_proposal_id}` missing"))
        })?;
    if grant.decision != "REQUIRE_APPROVAL" {
        return Err(EffectError::InvalidGrant(format!(
            "proposal `{challenge_proposal_id}` is already settled (`{}`)",
            grant.decision
        )));
    }
    if grant.revoked {
        return Err(EffectError::InvalidGrant(format!(
            "proposal `{challenge_proposal_id}` has been revoked"
        )));
    }
    let now_ms = now_millis();
    if !controls.skip_expiry_check
        && let Some(grant_exp) = grant.expires_at_ms
        && now_ms > grant_exp
    {
        return Err(EffectError::InvalidGrant(format!(
            "proposal `{challenge_proposal_id}` expired"
        )));
    }

    let challenge_level = ApprovalLevel::parse(&challenge.approval_level)?;
    if let Some(cfg) = store.get_approval_config()? {
        let active_level = ApprovalLevel::parse(&cfg.active_level)?;
        if challenge_level < active_level {
            return Err(EffectError::InvalidGrant(format!(
                "challenge `{challenge_id}` was prepared at lower level `{}` than current active level `{}` (`P1-3`)",
                challenge_level.as_str(),
                active_level.as_str()
            )));
        }
    }
    let verified_level: ApprovalLevel;
    let used_credential_id: String;
    let used_kind: String;
    let mut new_sign_count: Option<u32> = None;
    let mut totp_step: Option<u64> = None;

    if controls.skip_assertion_verification {
        verified_level = challenge_level;
        used_credential_id = "mutant-bypassed".to_string();
        used_kind = "mutant".to_string();
    } else {
        match challenge_level {
            ApprovalLevel::A1 | ApprovalLevel::A2 => {
                let assertion = payload.assertion.as_ref().ok_or_else(|| {
                    EffectError::InvalidGrant(format!(
                        "approval at level {} requires a hardware WebAuthn assertion (`T3`)",
                        challenge_level.as_str()
                    ))
                })?;
                let cred = store
                    .get_approval_credential(&assertion.credential_id)?
                    .ok_or_else(|| {
                        EffectError::InvalidGrant(format!(
                            "unknown WebAuthn credential `{}`",
                            assertion.credential_id
                        ))
                    })?;
                if cred.enrolled_level != challenge_level.as_str() {
                    return Err(EffectError::InvalidGrant(format!(
                        "credential `{}` level `{}` cannot approve at `{}`",
                        cred.credential_id,
                        cred.enrolled_level,
                        challenge_level.as_str()
                    )));
                }
                let next_sc = verify_webauthn_assertion_against_stored(
                    &cred,
                    &challenge.rp_id,
                    &challenge.challenge_b64,
                    assertion,
                )?;
                verified_level = challenge_level;
                used_credential_id = cred.credential_id;
                used_kind = "webauthn".to_string();
                new_sign_count = Some(next_sc);
            }
            ApprovalLevel::A3 => {
                let code = payload
                    .totp_code
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| {
                        EffectError::InvalidGrant(
                            "A3 TOTP code is required (`totp_code`)".to_string(),
                        )
                    })?;
                let creds = store.list_active_approval_credentials()?;
                let totp_cred = creds
                    .into_iter()
                    .find(|c| c.kind == "totp")
                    .ok_or_else(|| {
                        EffectError::InvalidGrant("no active TOTP credential enrolled".to_string())
                    })?;
                store
                    .check_totp_attempt_allowed(&totp_cred.credential_id, challenge_id, now_ms)
                    .map_err(EffectError::InvalidGrant)?;
                let secret_hex = store
                    .get_local_totp_secret(&totp_cred.credential_id)?
                    .ok_or_else(|| {
                        EffectError::InvalidGrant("TOTP local secret unavailable".to_string())
                    })?;
                let secret_bytes = decode_hex(&secret_hex)?;
                let unix_secs = now_ms / 1_000;
                let matched_step = match verify_totp_code_with_step(
                    &secret_bytes,
                    unix_secs,
                    code,
                    totp_cred.last_totp_step,
                ) {
                    Some(step) => {
                        store.reset_totp_failures(&totp_cred.credential_id)?;
                        step
                    }
                    None => {
                        let (chal_fails, cred_fails) = store.record_totp_attempt_failure(
                            &totp_cred.credential_id,
                            challenge_id,
                            now_ms,
                        )?;
                        return Err(EffectError::InvalidGrant(format!(
                            "invalid or replayed TOTP code for A3 approval (challenge attempts {chal_fails}/3, credential failures {cred_fails}/5)"
                        )));
                    }
                };
                verified_level = ApprovalLevel::A3;
                used_credential_id = totp_cred.credential_id;
                used_kind = "totp".to_string();
                totp_step = Some(matched_step);
            }
        }
    }

    let reported_level = if controls.force_level_a1_in_report {
        ApprovalLevel::A1
    } else {
        verified_level
    };
    let claim_template = reported_level.claim_template().to_string();

    let effective_scope_str = payload
        .scope
        .as_deref()
        .filter(|_| controls.drop_scope_from_challenge)
        .unwrap_or(challenge_scope_raw);
    let effective_scope = ApprovalScope::parse(effective_scope_str)?;
    ensure_subagent_once_only_scope(&grant.principal_id, effective_scope)?;
    if effective_scope == ApprovalScope::Persistent && verified_level == ApprovalLevel::A3 {
        return Err(EffectError::InvalidGrant(
            "persistent grants require an A1 or A2 hardware WebAuthn assertion (`18 §3`)"
                .to_string(),
        ));
    }
    let resolved_grant_expires_at_ms = challenge
        .grant_ttl_ms
        .map(|grant_ttl| now_ms.saturating_add(grant_ttl));

    let (minted_grant_id, scoped_grant_id, ledger_seq, ledger_hash) =
        resolve_approved_proposal_in_tx_args_with_expiry(
            store,
            fencing_epoch,
            &grant,
            challenge_id,
            challenge_decision,
            effective_scope.as_str(),
            reported_level.as_str(),
            &claim_template,
            &used_credential_id,
            &used_kind,
            new_sign_count,
            totp_step,
            principal_wire,
            resolved_grant_expires_at_ms,
        )?;

    // Also compute canonical allow id cleanly if caller inspected it before dispatch
    let _ = compute_allow_grant_id;

    let mut resp = base_status_response(store, "resolve")?;
    resp.approval_level = Some(reported_level.as_str().to_string());
    resp.verified_level = Some(verified_level.as_str().to_string());
    resp.claim_template = claim_template;
    resp.decision = Some(challenge_decision.to_string());
    resp.scope = Some(effective_scope.as_str().to_string());
    resp.grant_id = if minted_grant_id.is_empty() {
        None
    } else {
        Some(minted_grant_id)
    };
    resp.scoped_grant_id = scoped_grant_id;
    resp.credential_id = Some(used_credential_id);
    resp.ledger_seq = Some(ledger_seq);
    resp.ledger_hash = Some(ledger_hash);
    Ok(resp)
}

pub(crate) fn is_subagent_principal(principal_id: &str) -> bool {
    let norm = principal_id.trim().to_ascii_lowercase();
    norm.contains(":subagent:") || norm.starts_with("subagent:")
}

pub(crate) fn is_reviewer_readonly_principal(principal_id: &str) -> bool {
    let norm = principal_id.trim().to_ascii_lowercase();
    norm.starts_with("review:")
        || norm.starts_with("reviewer:")
        || norm.contains(":review:")
        || norm.contains(":reviewer:")
}

fn ensure_subagent_once_only_scope(
    principal_id: &str,
    scope: ApprovalScope,
) -> Result<(), EffectError> {
    if (is_subagent_principal(principal_id) || is_reviewer_readonly_principal(principal_id))
        && scope != ApprovalScope::Once
    {
        return Err(EffectError::InvalidGrant(
            "subagent and reviewer principals may only receive `once` scope grants (`POL-03` / Wave2C4-P3)"
                .to_string(),
        ));
    }
    Ok(())
}

fn decode_hex(hex: &str) -> Result<Vec<u8>, EffectError> {
    if !hex.len().is_multiple_of(2) {
        return Err(EffectError::InvalidInput("odd hex length".to_string()));
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    for i in (0..hex.len()).step_by(2) {
        let byte = u8::from_str_radix(&hex[i..i + 2], 16)
            .map_err(|_| EffectError::InvalidInput("invalid hex byte".to_string()))?;
        out.push(byte);
    }
    Ok(out)
}
