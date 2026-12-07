#![forbid(unsafe_code)]

//! C-03 ledger — envelope hash chain (17 §5) + rusqlite store.
//!
//! Spike JSONL receipts are not this ledger.

mod store;

pub use store::{
    LEDGER_DB_FILE_NAME, LEDGER_SCHEMA_VERSION, LedgerChainSummary, LedgerExportBundle,
    LedgerStore, LedgerStoreError, StoredApprovalChallenge, StoredApprovalConfig,
    StoredApprovalCredential, StoredDispatch, StoredExecutionContext, StoredGrant,
    StoredInboxExpiredItem, StoredInboxOutcomeRecord, StoredInboxPendingApproval,
    StoredInboxUnknownOutcome, StoredLocalAnchor, StoredMediatedWrite, StoredPlanSession,
    StoredPolicy, StoredRolePin,
};

use sha2::{Digest, Sha256};

/// Envelope schema version embedded in every hash (17 §5 `v` column).
pub const LEDGER_ENVELOPE_VERSION: u32 = 1;

/// Hex-encoded SHA-256 digest (lowercase).
pub type HashHex = String;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerEnvelope {
    pub v: u32,
    pub seq: u64,
    pub ts: u64,
    pub kind: String,
    pub project_id: String,
    pub subject_id: String,
    pub principal: String,
    pub payload_digest: HashHex,
    pub prev_hash: HashHex,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LedgerHashError {
    EmptyField { field: &'static str },
    InvalidHexDigest { field: &'static str },
}

impl std::fmt::Display for LedgerHashError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EmptyField { field } => write!(f, "ledger envelope field `{field}` is empty"),
            Self::InvalidHexDigest { field } => {
                write!(
                    f,
                    "ledger envelope field `{field}` is not a sha256 hex digest"
                )
            }
        }
    }
}

fn require_nonempty(field: &'static str, value: &str) -> Result<(), LedgerHashError> {
    if value.is_empty() {
        Err(LedgerHashError::EmptyField { field })
    } else {
        Ok(())
    }
}

fn require_sha256_hex(field: &'static str, value: &str) -> Result<(), LedgerHashError> {
    if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(LedgerHashError::InvalidHexDigest { field });
    }
    Ok(())
}

/// `payload_digest = SHA-256(canonical payload bytes)` — caller supplies already-canonical bytes.
pub fn payload_digest(canonical_payload: &[u8]) -> HashHex {
    let digest = Sha256::digest(canonical_payload);
    hex_lower(&digest)
}

/// Genesis `prev_hash` for seq=1 (64 zero hex digits).
pub fn genesis_prev_hash() -> HashHex {
    "0".repeat(64)
}

/// Versioned envelope hash over authoritative columns (17 §5).
///
/// Domain-separated field encoding (length-prefixed) so commas/newlines in
/// string columns cannot forge adjacent fields.
pub fn envelope_hash(envelope: &LedgerEnvelope) -> Result<HashHex, LedgerHashError> {
    require_nonempty("kind", &envelope.kind)?;
    require_nonempty("project_id", &envelope.project_id)?;
    require_nonempty("subject_id", &envelope.subject_id)?;
    require_nonempty("principal", &envelope.principal)?;
    require_sha256_hex("payload_digest", &envelope.payload_digest)?;
    require_sha256_hex("prev_hash", &envelope.prev_hash)?;

    let mut hasher = Sha256::new();
    hasher.update(b"zain-ledger-envelope-v1\0");
    write_u32(&mut hasher, envelope.v);
    write_u64(&mut hasher, envelope.seq);
    write_u64(&mut hasher, envelope.ts);
    write_str(&mut hasher, &envelope.kind);
    write_str(&mut hasher, &envelope.project_id);
    write_str(&mut hasher, &envelope.subject_id);
    write_str(&mut hasher, &envelope.principal);
    write_str(&mut hasher, &envelope.payload_digest);
    write_str(&mut hasher, &envelope.prev_hash);
    Ok(hex_lower(&hasher.finalize()))
}

fn write_u32(hasher: &mut Sha256, value: u32) {
    hasher.update(value.to_be_bytes());
}

fn write_u64(hasher: &mut Sha256, value: u64) {
    hasher.update(value.to_be_bytes());
}

fn write_str(hasher: &mut Sha256, value: &str) {
    let bytes = value.as_bytes();
    hasher.update((bytes.len() as u64).to_be_bytes());
    hasher.update(bytes);
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Verify a candidate hash matches the envelope columns.
pub fn verify_envelope_hash(
    envelope: &LedgerEnvelope,
    hash: &str,
) -> Result<bool, LedgerHashError> {
    Ok(envelope_hash(envelope)? == hash)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(prev: &str, seq: u64) -> LedgerEnvelope {
        LedgerEnvelope {
            v: LEDGER_ENVELOPE_VERSION,
            seq,
            ts: 1_700_000_000_000,
            kind: "effect.propose".to_string(),
            project_id: "proj_1".to_string(),
            subject_id: "subj_1".to_string(),
            principal: "desktop_host".to_string(),
            payload_digest: payload_digest(br#"{"k":"v"}"#),
            prev_hash: prev.to_string(),
        }
    }

    #[test]
    fn chain_links_prev_hash_to_prior_hash() {
        let genesis = sample(&genesis_prev_hash(), 1);
        let h1 = envelope_hash(&genesis).expect("h1");
        let second = sample(&h1, 2);
        let h2 = envelope_hash(&second).expect("h2");
        assert_ne!(h1, h2);
        assert!(verify_envelope_hash(&genesis, &h1).expect("verify1"));
        assert!(verify_envelope_hash(&second, &h2).expect("verify2"));
        assert!(!verify_envelope_hash(&second, &h1).expect("mismatch"));
    }

    #[test]
    fn mutating_authoritative_column_breaks_hash() {
        let envelope = sample(&genesis_prev_hash(), 1);
        let hash = envelope_hash(&envelope).expect("hash");
        let mut tampered = envelope.clone();
        tampered.kind = "effect.dispatch".to_string();
        assert!(!verify_envelope_hash(&tampered, &hash).expect("verify"));
    }

    #[test]
    fn empty_kind_is_rejected() {
        let mut envelope = sample(&genesis_prev_hash(), 1);
        envelope.kind.clear();
        assert!(matches!(
            envelope_hash(&envelope),
            Err(LedgerHashError::EmptyField { field: "kind" })
        ));
    }
}
