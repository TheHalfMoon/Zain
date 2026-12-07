#![forbid(unsafe_code)]

//! C-03 rusqlite ledger store — WAL + FULL sync, forward migrations, chain verify,
//! rebuildable projections, tombstones, and JSONL audit export.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};

use super::{
    HashHex, LEDGER_ENVELOPE_VERSION, LedgerEnvelope, LedgerHashError, envelope_hash,
    genesis_prev_hash, payload_digest,
};

pub const LEDGER_DB_FILE_NAME: &str = "zain-ledger.sqlite3";
pub const LEDGER_SCHEMA_VERSION: u32 = 2;

#[derive(Debug)]
pub enum LedgerStoreError {
    Io(std::io::Error),
    Sqlite(rusqlite::Error),
    Hash(LedgerHashError),
    UnsupportedSchema { found: u32, supported: u32 },
    ChainBroken { seq: u64, detail: String },
    InvalidTarget { detail: String },
}

impl std::fmt::Display for LedgerStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) => write!(f, "ledger io: {error}"),
            Self::Sqlite(error) => write!(f, "ledger sqlite: {error}"),
            Self::Hash(error) => write!(f, "ledger hash: {error}"),
            Self::UnsupportedSchema { found, supported } => write!(
                f,
                "UNSUPPORTED_SCHEMA: ledger schema {found} is not supported (expected <= {supported})"
            ),
            Self::ChainBroken { seq, detail } => {
                write!(f, "ledger chain broken at seq {seq}: {detail}")
            }
            Self::InvalidTarget { detail } => write!(f, "ledger target error: {detail}"),
        }
    }
}

impl From<std::io::Error> for LedgerStoreError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<rusqlite::Error> for LedgerStoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

impl From<LedgerHashError> for LedgerStoreError {
    fn from(error: LedgerHashError) -> Self {
        Self::Hash(error)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredGrant {
    pub grant_id: String,
    pub logical_operation_id: String,
    pub project_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub input_digest: String,
    pub principal: String,
    pub principal_id: String,
    pub mission_id: String,
    pub mediation: String,
    pub decision: String,
    pub explicit_decision: Option<String>,
    pub replay_class: String,
    pub policy_reason: String,
    pub scopes_json: String,
    pub secret_handles_json: String,
    pub created_seq: u64,
    pub created_hash: String,
    pub fencing_epoch: u64,
    pub expires_at_ms: Option<u64>,
    pub dispatched_count: u64,
    pub revoked: bool,
    pub consumed_child_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredApprovalCredential {
    pub credential_id: String,
    pub kind: String,
    pub enrolled_level: String,
    pub rp_id: String,
    pub public_key_cose_b64: String,
    pub sign_count: u32,
    pub last_totp_step: Option<u64>,
    pub label: String,
    pub created_seq: u64,
    pub revoked_seq: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredApprovalConfig {
    pub active_level: String,
    pub downgraded_from: Option<String>,
    pub downgraded_seq: Option<u64>,
    pub recovery_hash_phc: Option<String>,
    pub recovery_banner_until_ms: Option<u64>,
    pub revoked_grants_up_to_seq: u64,
    pub updated_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredApprovalChallenge {
    pub challenge_id: String,
    pub op_kind: String,
    pub challenge_b64: String,
    pub rp_id: String,
    pub proposal_id: Option<String>,
    pub logical_operation_id: Option<String>,
    pub effect_class: Option<String>,
    pub exact_target: Option<String>,
    pub input_digest: Option<String>,
    pub decision: Option<String>,
    pub scope: Option<String>,
    pub principal: Option<String>,
    pub mission_id: Option<String>,
    pub display_text: String,
    pub display_text_digest: String,
    pub approval_level: String,
    pub target_level: Option<String>,
    pub fencing_epoch: u64,
    pub expires_at_ms: u64,
    pub consumed_seq: Option<u64>,
    pub grant_ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredDispatch {
    pub dispatch_id: String,
    pub grant_id: String,
    pub logical_operation_id: String,
    pub project_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub input_digest: String,
    pub execution_identity: String,
    pub replay_class: String,
    pub fencing_epoch: u64,
    pub dispatched_seq: u64,
    pub dispatched_hash: String,
    pub reported_seq: Option<u64>,
    pub outcome: Option<String>,
    pub content_observation: Option<String>,
    pub retry_safety: Option<String>,
    pub postcondition_digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredPolicy {
    pub project_id: String,
    pub mode: String,
    pub rules_json: String,
    pub critical_scopes_json: String,
    pub updated_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredRolePin {
    pub project_id: String,
    pub role: String,
    pub route_id: String,
    pub provider_family: String,
    pub model_id: String,
    pub canonical_model: String,
    pub endpoint_url: Option<String>,
    pub account_ref: Option<String>,
    pub updated_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredPlanSession {
    pub session_id: String,
    pub project_id: String,
    pub thread_id: String,
    pub workspace_root: String,
    pub plan_path: String,
    pub base_commit: String,
    pub state: String,
    pub coverage_status: String,
    pub fencing_epoch: u64,
    pub violation_reason: Option<String>,
    pub violated_paths_json: String,
    pub created_seq: u64,
    pub updated_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredExecutionContext {
    pub project_id: String,
    pub mission_id: String,
    pub context_id: String,
    pub context_kind: String,
    pub fs: String,
    pub net: String,
    pub proc_cov: String,
    pub terminated: bool,
    pub updated_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredMediatedWrite {
    pub seq: u64,
    pub dispatch_id: String,
    pub project_id: String,
    pub mission_id: String,
    pub principal_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub tree_mutations_json: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerChainSummary {
    pub valid: bool,
    pub event_count: u64,
    pub head_seq: u64,
    pub head_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerExportBundle {
    pub jsonl: String,
    pub first_seq: u64,
    pub last_seq: u64,
    pub head_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredLocalAnchor {
    pub anchor_seq: u64,
    pub head_hash: String,
    pub anchored_at_ms: u64,
    pub tag_name: String,
    pub note_ref: Option<String>,
    pub repo_path: String,
    pub allowed_signers_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredInboxPendingApproval {
    pub proposal_id: String,
    pub logical_operation_id: String,
    pub project_id: String,
    pub mission_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub principal_id: String,
    pub replay_class: String,
    pub fencing_epoch: u64,
    pub expires_at_ms: Option<u64>,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredInboxUnknownOutcome {
    pub dispatch_id: String,
    pub grant_id: String,
    pub logical_operation_id: String,
    pub project_id: String,
    pub mission_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub execution_identity: String,
    pub replay_class: String,
    pub fencing_epoch: u64,
    pub outcome_state: String,
    pub content_observation: Option<String>,
    pub retry_safety: Option<String>,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredInboxExpiredItem {
    pub item_id: String,
    pub item_kind: String,
    pub project_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub expired_at_ms: u64,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredInboxOutcomeRecord {
    pub record_id: String,
    pub record_kind: String,
    pub project_id: String,
    pub mission_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub status: String,
    pub replay_class: String,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

pub struct LedgerStore {
    path: PathBuf,
    conn: Connection,
}

const V2_SCHEMA_TABLES_SQL: &str = "
CREATE TABLE IF NOT EXISTS ledger_events (
  seq INTEGER PRIMARY KEY NOT NULL,
  v INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  project_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_events_project_seq
  ON ledger_events(project_id, seq);
CREATE INDEX IF NOT EXISTS idx_ledger_events_project_subject
  ON ledger_events(project_id, subject_id, seq);
CREATE INDEX IF NOT EXISTS idx_ledger_events_kind_seq
  ON ledger_events(kind, seq);

CREATE TABLE IF NOT EXISTS ledger_tombstones (
  target_seq INTEGER PRIMARY KEY NOT NULL,
  tombstone_seq INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  reason TEXT NOT NULL,
  ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_grants (
  grant_id TEXT PRIMARY KEY NOT NULL,
  logical_operation_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  effect_class TEXT NOT NULL,
  exact_target TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  principal TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  mediation TEXT NOT NULL,
  decision TEXT NOT NULL,
  explicit_decision TEXT,
  replay_class TEXT NOT NULL,
  policy_reason TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  secret_handles_json TEXT NOT NULL,
  created_seq INTEGER NOT NULL,
  created_hash TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL,
  expires_at_ms INTEGER,
  dispatched_count INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  consumed_child_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ledger_grants_project_op
  ON ledger_grants(project_id, logical_operation_id);

CREATE TABLE IF NOT EXISTS ledger_dispatches (
  dispatch_id TEXT PRIMARY KEY NOT NULL,
  grant_id TEXT NOT NULL,
  logical_operation_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  effect_class TEXT NOT NULL,
  exact_target TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  execution_identity TEXT NOT NULL,
  replay_class TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL,
  dispatched_seq INTEGER NOT NULL,
  dispatched_hash TEXT NOT NULL,
  reported_seq INTEGER,
  outcome TEXT,
  content_observation TEXT,
  retry_safety TEXT,
  postcondition_digest TEXT
);
CREATE INDEX IF NOT EXISTS idx_ledger_dispatches_open
  ON ledger_dispatches(reported_seq, project_id, dispatch_id);

CREATE TABLE IF NOT EXISTS ledger_policies (
  project_id TEXT PRIMARY KEY NOT NULL,
  mode TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  critical_scopes_json TEXT NOT NULL,
  updated_seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_execution_contexts (
  project_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  context_kind TEXT NOT NULL,
  fs_cov TEXT NOT NULL,
  net_cov TEXT NOT NULL,
  proc_cov TEXT NOT NULL,
  terminated INTEGER NOT NULL DEFAULT 0,
  updated_seq INTEGER NOT NULL,
  PRIMARY KEY (project_id, mission_id, context_id)
);

CREATE TABLE IF NOT EXISTS ledger_mediated_writes (
  seq INTEGER PRIMARY KEY NOT NULL,
  dispatch_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  effect_class TEXT NOT NULL,
  exact_target TEXT NOT NULL,
  tree_mutations_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_mediated_writes_mission
  ON ledger_mediated_writes(project_id, mission_id, seq);

CREATE TABLE IF NOT EXISTS ledger_approval_credentials (
  credential_id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  enrolled_level TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  public_key_cose_b64 TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  last_totp_step INTEGER,
  label TEXT NOT NULL,
  created_seq INTEGER NOT NULL,
  revoked_seq INTEGER
);

CREATE TABLE IF NOT EXISTS core_local_totp_secrets (
  credential_id TEXT PRIMARY KEY NOT NULL,
  secret_hex TEXT NOT NULL,
  secret_sha256 TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until_ms INTEGER
);

CREATE TABLE IF NOT EXISTS ledger_approval_config (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  active_level TEXT NOT NULL,
  downgraded_from TEXT,
  downgraded_seq INTEGER,
  recovery_hash_phc TEXT,
  recovery_banner_until_ms INTEGER,
  revoked_grants_up_to_seq INTEGER NOT NULL DEFAULT 0,
  updated_seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_approval_challenges (
  challenge_id TEXT PRIMARY KEY NOT NULL,
  op_kind TEXT NOT NULL,
  challenge_b64 TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  proposal_id TEXT,
  logical_operation_id TEXT,
  effect_class TEXT,
  exact_target TEXT,
  input_digest TEXT,
  decision TEXT,
  scope TEXT,
  principal TEXT,
  mission_id TEXT,
  display_text TEXT NOT NULL,
  display_text_digest TEXT NOT NULL,
  approval_level TEXT NOT NULL,
  target_level TEXT,
  fencing_epoch INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  consumed_seq INTEGER,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  grant_ttl_ms INTEGER
);

CREATE TABLE IF NOT EXISTS core_local_anchors (
  anchor_seq INTEGER PRIMARY KEY NOT NULL,
  head_hash TEXT NOT NULL,
  anchored_at_ms INTEGER NOT NULL,
  tag_name TEXT NOT NULL,
  note_ref TEXT,
  repo_path TEXT NOT NULL,
  allowed_signers_path TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_role_pins (
  project_id TEXT NOT NULL,
  role TEXT NOT NULL,
  route_id TEXT NOT NULL,
  provider_family TEXT NOT NULL,
  model_id TEXT NOT NULL,
  canonical_model TEXT NOT NULL,
  endpoint_url TEXT,
  account_ref TEXT,
  updated_seq INTEGER NOT NULL,
  PRIMARY KEY (project_id, role)
);

CREATE TABLE IF NOT EXISTS ledger_plan_sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  plan_path TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  state TEXT NOT NULL,
  coverage_status TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL,
  violation_reason TEXT,
  violated_paths_json TEXT NOT NULL,
  created_seq INTEGER NOT NULL,
  updated_seq INTEGER NOT NULL,
  ledger_hash TEXT NOT NULL
);
";

const V2_AUX_PROJECTION_TABLES_SQL: &str = "
CREATE TABLE IF NOT EXISTS ledger_execution_contexts (
  project_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  context_id TEXT NOT NULL,
  context_kind TEXT NOT NULL,
  fs_cov TEXT NOT NULL,
  net_cov TEXT NOT NULL,
  proc_cov TEXT NOT NULL,
  terminated INTEGER NOT NULL DEFAULT 0,
  updated_seq INTEGER NOT NULL,
  PRIMARY KEY (project_id, mission_id, context_id)
);

CREATE TABLE IF NOT EXISTS ledger_mediated_writes (
  seq INTEGER PRIMARY KEY NOT NULL,
  dispatch_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  effect_class TEXT NOT NULL,
  exact_target TEXT NOT NULL,
  tree_mutations_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_mediated_writes_mission
  ON ledger_mediated_writes(project_id, mission_id, seq);

CREATE TABLE IF NOT EXISTS ledger_approval_credentials (
  credential_id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  enrolled_level TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  public_key_cose_b64 TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  last_totp_step INTEGER,
  label TEXT NOT NULL,
  created_seq INTEGER NOT NULL,
  revoked_seq INTEGER
);

CREATE TABLE IF NOT EXISTS core_local_totp_secrets (
  credential_id TEXT PRIMARY KEY NOT NULL,
  secret_hex TEXT NOT NULL,
  secret_sha256 TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until_ms INTEGER
);

CREATE TABLE IF NOT EXISTS ledger_approval_config (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  active_level TEXT NOT NULL,
  downgraded_from TEXT,
  downgraded_seq INTEGER,
  recovery_hash_phc TEXT,
  recovery_banner_until_ms INTEGER,
  revoked_grants_up_to_seq INTEGER NOT NULL DEFAULT 0,
  updated_seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_approval_challenges (
  challenge_id TEXT PRIMARY KEY NOT NULL,
  op_kind TEXT NOT NULL,
  challenge_b64 TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  proposal_id TEXT,
  logical_operation_id TEXT,
  effect_class TEXT,
  exact_target TEXT,
  input_digest TEXT,
  decision TEXT,
  scope TEXT,
  principal TEXT,
  mission_id TEXT,
  display_text TEXT NOT NULL,
  display_text_digest TEXT NOT NULL,
  approval_level TEXT NOT NULL,
  target_level TEXT,
  fencing_epoch INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  consumed_seq INTEGER,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  grant_ttl_ms INTEGER
);

CREATE TABLE IF NOT EXISTS core_local_anchors (
  anchor_seq INTEGER PRIMARY KEY NOT NULL,
  head_hash TEXT NOT NULL,
  anchored_at_ms INTEGER NOT NULL,
  tag_name TEXT NOT NULL,
  note_ref TEXT,
  repo_path TEXT NOT NULL,
  allowed_signers_path TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_role_pins (
  project_id TEXT NOT NULL,
  role TEXT NOT NULL,
  route_id TEXT NOT NULL,
  provider_family TEXT NOT NULL,
  model_id TEXT NOT NULL,
  canonical_model TEXT NOT NULL,
  endpoint_url TEXT,
  account_ref TEXT,
  updated_seq INTEGER NOT NULL,
  PRIMARY KEY (project_id, role)
);

CREATE TABLE IF NOT EXISTS ledger_plan_sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  plan_path TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  state TEXT NOT NULL,
  coverage_status TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL,
  violation_reason TEXT,
  violated_paths_json TEXT NOT NULL,
  created_seq INTEGER NOT NULL,
  updated_seq INTEGER NOT NULL,
  ledger_hash TEXT NOT NULL
);
";

impl LedgerStore {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn open(data_root: impl AsRef<Path>) -> Result<Self, LedgerStoreError> {
        Self::open_with_verify(data_root, true)
    }

    fn open_with_verify(
        data_root: impl AsRef<Path>,
        verify: bool,
    ) -> Result<Self, LedgerStoreError> {
        let data_root = data_root.as_ref();
        std::fs::create_dir_all(data_root)?;
        let path = data_root.join(LEDGER_DB_FILE_NAME);
        let conn = Connection::open(&path)?;
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;
            ",
        )?;
        let mut store = Self { path, conn };
        store.migrate(verify)?;
        // T10 / R6: refuse to open a ledger whose stored chain does not verify.
        if verify {
            store.verify_chain()?;
        }
        Ok(store)
    }

    fn migrate(&mut self, verify: bool) -> Result<(), LedgerStoreError> {
        self.conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS ledger_meta (
              key TEXT PRIMARY KEY NOT NULL,
              value TEXT NOT NULL
            );
            ",
        )?;
        let current: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM ledger_meta WHERE key = 'schema_version'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        match current {
            None => {
                let tx = self
                    .conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)?;
                tx.execute_batch(V2_SCHEMA_TABLES_SQL)?;
                tx.execute(
                    "INSERT INTO ledger_meta(key, value) VALUES ('schema_version', ?1)",
                    [LEDGER_SCHEMA_VERSION.to_string()],
                )?;
                tx.commit()?;
                Ok(())
            }
            Some(value) => {
                let found: u32 = value.parse().unwrap_or(u32::MAX);
                if found == 0 || found > LEDGER_SCHEMA_VERSION {
                    return Err(LedgerStoreError::UnsupportedSchema {
                        found,
                        supported: LEDGER_SCHEMA_VERSION,
                    });
                }
                if found == 1 {
                    let has_events: bool = self
                        .conn
                        .query_row(
                            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ledger_events'",
                            [],
                            |_| Ok(true),
                        )
                        .optional()?
                        .unwrap_or(false);
                    if has_events && verify {
                        self.verify_chain()?;
                    }
                    let tx = self
                        .conn
                        .transaction_with_behavior(TransactionBehavior::Immediate)?;
                    tx.execute_batch(V2_SCHEMA_TABLES_SQL)?;
                    rebuild_projections_tx(&tx)?;
                    tx.execute(
                        "UPDATE ledger_meta SET value = ?1 WHERE key = 'schema_version'",
                        [LEDGER_SCHEMA_VERSION.to_string()],
                    )?;
                    tx.commit()?;
                } else {
                    self.conn.execute_batch(V2_AUX_PROJECTION_TABLES_SQL)?;
                }
                ensure_grants_extra_columns(&self.conn)?;
                Ok(())
            }
        }
    }

    pub fn schema_version(&self) -> Result<u32, LedgerStoreError> {
        let value: String = self.conn.query_row(
            "SELECT value FROM ledger_meta WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )?;
        Ok(value.parse().unwrap_or(0))
    }

    pub fn append_event(
        &mut self,
        kind: impl Into<String>,
        project_id: impl Into<String>,
        subject_id: impl Into<String>,
        principal: impl Into<String>,
        payload_json: impl Into<String>,
        ts: u64,
    ) -> Result<(u64, HashHex), LedgerStoreError> {
        let kind = kind.into();
        let project_id = project_id.into();
        let subject_id = subject_id.into();
        let principal = principal.into();
        let payload_json = payload_json.into();
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (seq, hash) = append_event_tx(
            &tx,
            &kind,
            &project_id,
            &subject_id,
            &principal,
            &payload_json,
            ts,
        )?;
        apply_projection_event_tx(
            &tx,
            seq,
            ts,
            &kind,
            &project_id,
            &subject_id,
            &principal,
            &payload_json,
            &hash,
        )?;
        tx.commit()?;
        Ok((seq, hash))
    }

    pub fn append_batch_events<'a, I>(&mut self, events: I) -> Result<u64, LedgerStoreError>
    where
        I: IntoIterator<Item = (&'a str, &'a str, &'a str, &'a str, &'a str, u64)>,
    {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut last_seq = 0_u64;
        for (kind, project_id, subject_id, principal, payload_json, ts) in events {
            let (seq, hash) = append_event_tx(
                &tx,
                kind,
                project_id,
                subject_id,
                principal,
                payload_json,
                ts,
            )?;
            apply_projection_event_tx(
                &tx,
                seq,
                ts,
                kind,
                project_id,
                subject_id,
                principal,
                payload_json,
                &hash,
            )?;
            last_seq = seq;
        }
        tx.commit()?;
        Ok(last_seq)
    }

    pub fn rebuild_projections(&mut self) -> Result<(), LedgerStoreError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        rebuild_projections_tx(&tx)?;
        tx.commit()?;
        Ok(())
    }

    pub fn verify_chain(&self) -> Result<(), LedgerStoreError> {
        let _ = self.verify_and_summarize()?;
        Ok(())
    }

    pub fn chain_summary(&self) -> Result<LedgerChainSummary, LedgerStoreError> {
        self.verify_and_summarize()
    }

    fn verify_and_summarize(&self) -> Result<LedgerChainSummary, LedgerStoreError> {
        let mut stmt = self.conn.prepare(
            "
            SELECT seq, v, ts, kind, project_id, subject_id, principal,
                   payload_json, payload_digest, prev_hash, hash
            FROM ledger_events
            ORDER BY seq ASC
            ",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)? as u64,
                row.get::<_, i64>(1)? as u32,
                row.get::<_, i64>(2)? as u64,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, String>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
            ))
        })?;

        let mut expected_seq = 1_u64;
        let mut expected_prev = genesis_prev_hash();
        let mut count = 0_u64;
        for row in rows {
            let (
                seq,
                v,
                ts,
                kind,
                project_id,
                subject_id,
                principal,
                payload_json,
                stored_payload_digest,
                prev_hash,
                hash,
            ) = row?;
            if seq != expected_seq {
                return Err(LedgerStoreError::ChainBroken {
                    seq,
                    detail: format!("expected seq {expected_seq}"),
                });
            }
            if prev_hash != expected_prev {
                return Err(LedgerStoreError::ChainBroken {
                    seq,
                    detail: "prev_hash does not match prior hash".to_string(),
                });
            }
            let actual_payload_digest = payload_digest(payload_json.as_bytes());
            if actual_payload_digest != stored_payload_digest {
                return Err(LedgerStoreError::ChainBroken {
                    seq,
                    detail: "stored payload_digest does not match payload_json".to_string(),
                });
            }
            let envelope = LedgerEnvelope {
                v,
                seq,
                ts,
                kind,
                project_id,
                subject_id,
                principal,
                payload_digest: stored_payload_digest,
                prev_hash,
            };
            let computed = envelope_hash(&envelope)?;
            if computed != hash {
                return Err(LedgerStoreError::ChainBroken {
                    seq,
                    detail: "stored hash does not match envelope columns".to_string(),
                });
            }
            expected_prev = hash;
            expected_seq += 1;
            count += 1;
        }
        Ok(LedgerChainSummary {
            valid: true,
            event_count: count,
            head_seq: expected_seq.saturating_sub(1),
            head_hash: expected_prev,
        })
    }

    pub fn tombstone_event(
        &mut self,
        target_seq: u64,
        project_id: &str,
        principal: &str,
        reason: &str,
        ts: u64,
    ) -> Result<(u64, HashHex), LedgerStoreError> {
        let target_exists: Option<i64> = self
            .conn
            .query_row(
                "SELECT seq FROM ledger_events WHERE seq = ?1",
                [target_seq as i64],
                |row| row.get(0),
            )
            .optional()?;
        if target_exists.is_none() {
            return Err(LedgerStoreError::InvalidTarget {
                detail: format!("cannot tombstone missing ledger seq {target_seq}"),
            });
        }
        let payload = serde_json::json!({
            "target_seq": target_seq,
            "reason": reason,
        })
        .to_string();
        self.append_event(
            "ledger.tombstone",
            project_id,
            format!("seq:{target_seq}"),
            principal,
            payload,
            ts,
        )
    }

    pub fn export_jsonl(
        &self,
        project_id: Option<&str>,
    ) -> Result<LedgerExportBundle, LedgerStoreError> {
        let tombstoned: HashSet<u64> = {
            let mut stmt = self
                .conn
                .prepare("SELECT target_seq FROM ledger_tombstones")?;
            let rows = stmt.query_map([], |row| Ok(row.get::<_, i64>(0)? as u64))?;
            let mut set = HashSet::new();
            for item in rows {
                set.insert(item?);
            }
            set
        };

        let mut lines = Vec::new();
        let mut first_seq = 0_u64;
        let mut last_seq = 0_u64;
        let mut head_hash = genesis_prev_hash();

        let sql = if project_id.is_some() {
            "
            SELECT seq, v, ts, kind, project_id, subject_id, principal,
                   payload_json, payload_digest, prev_hash, hash
            FROM ledger_events
            WHERE project_id = ?1
            ORDER BY seq ASC
            "
        } else {
            "
            SELECT seq, v, ts, kind, project_id, subject_id, principal,
                   payload_json, payload_digest, prev_hash, hash
            FROM ledger_events
            ORDER BY seq ASC
            "
        };

        let mut stmt = self.conn.prepare(sql)?;
        let mut rows = match project_id {
            Some(pid) => stmt.query([pid])?,
            None => stmt.query([])?,
        };
        while let Some(row) = rows.next()? {
            let seq = row.get::<_, i64>(0)? as u64;
            let v = row.get::<_, i64>(1)? as u32;
            let ts = row.get::<_, i64>(2)? as u64;
            let kind: String = row.get(3)?;
            let proj: String = row.get(4)?;
            let subject_id: String = row.get(5)?;
            let principal: String = row.get(6)?;
            let payload_raw: String = row.get(7)?;
            let payload_digest: String = row.get(8)?;
            let prev_hash: String = row.get(9)?;
            let hash: String = row.get(10)?;

            if first_seq == 0 {
                first_seq = seq;
            }
            last_seq = seq;
            head_hash = hash.clone();

            let is_tombstoned = tombstoned.contains(&seq);
            let payload_val: serde_json::Value = if is_tombstoned {
                serde_json::Value::Null
            } else {
                serde_json::from_str(&payload_raw)
                    .unwrap_or_else(|_| serde_json::Value::String(payload_raw))
            };
            let entry = serde_json::json!({
                "seq": seq,
                "v": v,
                "ts": ts,
                "kind": kind,
                "project_id": proj,
                "subject_id": subject_id,
                "principal": principal,
                "tombstoned": is_tombstoned,
                "payload": payload_val,
                "payload_digest": payload_digest,
                "prev_hash": prev_hash,
                "hash": hash,
            });
            lines.push(entry.to_string());
        }

        let mut jsonl = lines.join("\n");
        if !jsonl.is_empty() {
            jsonl.push('\n');
        }
        Ok(LedgerExportBundle {
            jsonl,
            first_seq,
            last_seq,
            head_hash,
        })
    }

    pub fn checkpoint_wal(&self) -> Result<(), LedgerStoreError> {
        self.conn
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        Ok(())
    }

    pub fn get_grant_by_operation(
        &self,
        logical_operation_id: &str,
    ) -> Result<Option<StoredGrant>, LedgerStoreError> {
        query_grant(
            &self.conn,
            "WHERE logical_operation_id = ?1",
            logical_operation_id,
        )
    }

    pub fn get_grant_by_id(&self, grant_id: &str) -> Result<Option<StoredGrant>, LedgerStoreError> {
        query_grant(&self.conn, "WHERE grant_id = ?1", grant_id)
    }

    pub fn list_grants_with_level(
        &self,
        project_id: Option<&str>,
        include_revoked: bool,
    ) -> Result<Vec<(StoredGrant, Option<String>)>, LedgerStoreError> {
        let mut out = Vec::new();
        let filter_revoked = if include_revoked { "" } else { "AND g.revoked = 0" };
        let sql = if project_id.is_some() {
            format!(
                "
                SELECT g.grant_id, g.logical_operation_id, g.project_id, g.effect_class, g.exact_target,
                       g.input_digest, g.principal, g.principal_id, g.mission_id, g.mediation, g.decision,
                       g.explicit_decision, g.replay_class, g.policy_reason, g.scopes_json, g.secret_handles_json,
                       g.created_seq, g.created_hash, g.fencing_epoch, g.expires_at_ms, g.dispatched_count,
                       g.revoked, g.consumed_child_count, e.payload_json
                FROM ledger_grants g
                LEFT JOIN ledger_events e ON e.seq = g.created_seq
                WHERE g.project_id = ?1 {filter_revoked}
                ORDER BY g.created_seq DESC, g.grant_id ASC
                "
            )
        } else {
            format!(
                "
                SELECT g.grant_id, g.logical_operation_id, g.project_id, g.effect_class, g.exact_target,
                       g.input_digest, g.principal, g.principal_id, g.mission_id, g.mediation, g.decision,
                       g.explicit_decision, g.replay_class, g.policy_reason, g.scopes_json, g.secret_handles_json,
                       g.created_seq, g.created_hash, g.fencing_epoch, g.expires_at_ms, g.dispatched_count,
                       g.revoked, g.consumed_child_count, e.payload_json
                FROM ledger_grants g
                LEFT JOIN ledger_events e ON e.seq = g.created_seq
                WHERE (?1 = 1 OR g.revoked = 0)
                ORDER BY g.created_seq DESC, g.grant_id ASC
                "
            )
        };
        let mut stmt = self.conn.prepare(&sql)?;
        let mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<(StoredGrant, Option<String>)> {
            let grant = row_to_stored_grant(row)?;
            let payload_raw: Option<String> = row.get(23)?;
            let approval_level = payload_raw.and_then(|raw| {
                serde_json::from_str::<serde_json::Value>(&raw)
                    .ok()
                    .and_then(|val| {
                        val.get("approval_level")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                    })
            });
            Ok((grant, approval_level))
        };
        let rows = if let Some(pid) = project_id {
            stmt.query_map([pid], mapper)?
        } else {
            stmt.query_map([i64::from(include_revoked)], mapper)?
        };
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_active_child_grant_ids_by_parents(
        &self,
        parent_ids: &[String],
    ) -> Result<Vec<String>, LedgerStoreError> {
        if parent_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut stmt = self.conn.prepare(
            "
            SELECT g.grant_id, e.payload_json
            FROM ledger_grants g
            JOIN ledger_events e ON e.seq = g.created_seq
            WHERE g.revoked = 0
              AND g.decision = 'ALLOW'
              AND e.payload_json LIKE '%authorization_grant_id%'
            ",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut edges: Vec<(String, String)> = Vec::new();
        for row in rows {
            let (child_id, payload_raw) = row?;
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&payload_raw)
                && let Some(parent) = val.get("authorization_grant_id").and_then(|v| v.as_str())
            {
                edges.push((child_id, parent.to_string()));
            }
        }
        let mut descendants = std::collections::BTreeSet::new();
        let mut frontier: std::collections::BTreeSet<String> = parent_ids.iter().cloned().collect();
        while !frontier.is_empty() {
            let mut next_frontier = std::collections::BTreeSet::new();
            for (child_id, parent_id) in &edges {
                if frontier.contains(parent_id) && descendants.insert(child_id.clone()) {
                    next_frontier.insert(child_id.clone());
                }
            }
            frontier = next_frontier;
        }
        Ok(descendants.into_iter().collect())
    }

    pub fn is_seq_tombstoned(&self, target_seq: u64) -> Result<bool, LedgerStoreError> {
        let hit: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM ledger_tombstones WHERE target_seq = ?1 LIMIT 1",
                [target_seq as i64],
                |row| row.get(0),
            )
            .optional()?;
        Ok(hit.is_some())
    }

    pub fn get_dispatch(
        &self,
        dispatch_id: &str,
    ) -> Result<Option<StoredDispatch>, LedgerStoreError> {
        self.conn
            .query_row(
                "
                SELECT dispatch_id, grant_id, logical_operation_id, project_id, effect_class,
                       exact_target, input_digest, execution_identity, replay_class, fencing_epoch,
                       dispatched_seq, dispatched_hash, reported_seq, outcome, content_observation,
                       retry_safety, postcondition_digest
                FROM ledger_dispatches
                WHERE dispatch_id = ?1
                ",
                [dispatch_id],
                row_to_dispatch,
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn list_open_dispatches(
        &self,
        project_id: Option<&str>,
    ) -> Result<Vec<StoredDispatch>, LedgerStoreError> {
        let mut out = Vec::new();
        if let Some(pid) = project_id {
            let mut stmt = self.conn.prepare(
                "
                SELECT dispatch_id, grant_id, logical_operation_id, project_id, effect_class,
                       exact_target, input_digest, execution_identity, replay_class, fencing_epoch,
                       dispatched_seq, dispatched_hash, reported_seq, outcome, content_observation,
                       retry_safety, postcondition_digest
                FROM ledger_dispatches
                WHERE reported_seq IS NULL AND project_id = ?1
                ORDER BY dispatch_id ASC
                ",
            )?;
            let rows = stmt.query_map([pid], row_to_dispatch)?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = self.conn.prepare(
                "
                SELECT dispatch_id, grant_id, logical_operation_id, project_id, effect_class,
                       exact_target, input_digest, execution_identity, replay_class, fencing_epoch,
                       dispatched_seq, dispatched_hash, reported_seq, outcome, content_observation,
                       retry_safety, postcondition_digest
                FROM ledger_dispatches
                WHERE reported_seq IS NULL
                ORDER BY dispatch_id ASC
                ",
            )?;
            let rows = stmt.query_map([], row_to_dispatch)?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn get_project_policy(
        &self,
        project_id: &str,
    ) -> Result<Option<StoredPolicy>, LedgerStoreError> {
        self.conn
            .query_row(
                "
                SELECT project_id, mode, rules_json, critical_scopes_json, updated_seq
                FROM ledger_policies
                WHERE project_id = ?1
                ",
                [project_id],
                |row| {
                    Ok(StoredPolicy {
                        project_id: row.get(0)?,
                        mode: row.get(1)?,
                        rules_json: row.get(2)?,
                        critical_scopes_json: row.get(3)?,
                        updated_seq: row.get::<_, i64>(4)? as u64,
                    })
                },
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn get_role_pin(
        &self,
        project_id: &str,
        role: &str,
    ) -> Result<Option<StoredRolePin>, LedgerStoreError> {
        self.conn
            .query_row(
                "
                SELECT project_id, role, route_id, provider_family, model_id,
                       canonical_model, endpoint_url, account_ref, updated_seq
                FROM ledger_role_pins
                WHERE project_id = ?1 AND role = ?2
                ",
                [project_id, role],
                |row| {
                    Ok(StoredRolePin {
                        project_id: row.get(0)?,
                        role: row.get(1)?,
                        route_id: row.get(2)?,
                        provider_family: row.get(3)?,
                        model_id: row.get(4)?,
                        canonical_model: row.get(5)?,
                        endpoint_url: row.get(6)?,
                        account_ref: row.get(7)?,
                        updated_seq: row.get::<_, i64>(8)? as u64,
                    })
                },
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn get_role_pins(
        &self,
        project_id: &str,
    ) -> Result<Vec<StoredRolePin>, LedgerStoreError> {
        let mut stmt = self.conn.prepare(
            "
            SELECT project_id, role, route_id, provider_family, model_id,
                   canonical_model, endpoint_url, account_ref, updated_seq
            FROM ledger_role_pins
            WHERE project_id = ?1
            ORDER BY role ASC
            ",
        )?;
        let rows = stmt.query_map([project_id], |row| {
            Ok(StoredRolePin {
                project_id: row.get(0)?,
                role: row.get(1)?,
                route_id: row.get(2)?,
                provider_family: row.get(3)?,
                model_id: row.get(4)?,
                canonical_model: row.get(5)?,
                endpoint_url: row.get(6)?,
                account_ref: row.get(7)?,
                updated_seq: row.get::<_, i64>(8)? as u64,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_plan_session_by_id(
        &self,
        session_id: &str,
    ) -> Result<Option<StoredPlanSession>, LedgerStoreError> {
        self.conn
            .query_row(
                "
                SELECT session_id, project_id, thread_id, workspace_root, plan_path,
                       base_commit, state, coverage_status, fencing_epoch, violation_reason,
                       violated_paths_json, created_seq, updated_seq, ledger_hash
                FROM ledger_plan_sessions
                WHERE session_id = ?1
                ",
                [session_id],
                |row| {
                    Ok(StoredPlanSession {
                        session_id: row.get(0)?,
                        project_id: row.get(1)?,
                        thread_id: row.get(2)?,
                        workspace_root: row.get(3)?,
                        plan_path: row.get(4)?,
                        base_commit: row.get(5)?,
                        state: row.get(6)?,
                        coverage_status: row.get(7)?,
                        fencing_epoch: row.get::<_, i64>(8)? as u64,
                        violation_reason: row.get(9)?,
                        violated_paths_json: row.get(10)?,
                        created_seq: row.get::<_, i64>(11)? as u64,
                        updated_seq: row.get::<_, i64>(12)? as u64,
                        ledger_hash: row.get(13)?,
                    })
                },
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn get_latest_plan_session_by_thread(
        &self,
        project_id: &str,
        thread_id: &str,
    ) -> Result<Option<StoredPlanSession>, LedgerStoreError> {
        self.conn
            .query_row(
                "
                SELECT session_id, project_id, thread_id, workspace_root, plan_path,
                       base_commit, state, coverage_status, fencing_epoch, violation_reason,
                       violated_paths_json, created_seq, updated_seq, ledger_hash
                FROM ledger_plan_sessions
                WHERE project_id = ?1 AND thread_id = ?2
                ORDER BY created_seq DESC
                LIMIT 1
                ",
                [project_id, thread_id],
                |row| {
                    Ok(StoredPlanSession {
                        session_id: row.get(0)?,
                        project_id: row.get(1)?,
                        thread_id: row.get(2)?,
                        workspace_root: row.get(3)?,
                        plan_path: row.get(4)?,
                        base_commit: row.get(5)?,
                        state: row.get(6)?,
                        coverage_status: row.get(7)?,
                        fencing_epoch: row.get::<_, i64>(8)? as u64,
                        violation_reason: row.get(9)?,
                        violated_paths_json: row.get(10)?,
                        created_seq: row.get::<_, i64>(11)? as u64,
                        updated_seq: row.get::<_, i64>(12)? as u64,
                        ledger_hash: row.get(13)?,
                    })
                },
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn get_event_payload_json(&self, seq: u64) -> Result<Option<String>, LedgerStoreError> {
        self.conn
            .query_row(
                "SELECT payload_json FROM ledger_events WHERE seq = ?1",
                [seq as i64],
                |row| row.get(0),
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn get_event_by_seq(&self, seq: u64) -> Result<Option<(String, String)>, LedgerStoreError> {
        self.conn
            .query_row(
                "SELECT kind, payload_json FROM ledger_events WHERE seq = ?1",
                [seq as i64],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn get_event_record_by_seq(
        &self,
        seq: u64,
    ) -> Result<Option<(String, String, String)>, LedgerStoreError> {
        self.conn
            .query_row(
                "SELECT kind, payload_json, hash FROM ledger_events WHERE seq = ?1",
                [seq as i64],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn has_superseding_core_mode_or_recovery(
        &self,
        after_seq: u64,
    ) -> Result<bool, LedgerStoreError> {
        let found: bool = self.conn.query_row(
            "
            SELECT EXISTS(
              SELECT 1 FROM ledger_events e
              LEFT JOIN ledger_tombstones t ON t.target_seq = e.seq
              WHERE e.seq > ?1
                AND t.target_seq IS NULL
                AND e.kind IN ('core.mode', 'approval.recovered')
            )
            ",
            [after_seq as i64],
            |row| row.get(0),
        )?;
        Ok(found)
    }

    pub fn get_execution_context(
        &self,
        project_id: &str,
        mission_id: &str,
        context_id: &str,
    ) -> Result<Option<StoredExecutionContext>, LedgerStoreError> {
        self.conn
            .query_row(
                "
                SELECT project_id, mission_id, context_id, context_kind, fs_cov, net_cov, proc_cov, terminated, updated_seq
                FROM ledger_execution_contexts
                WHERE project_id = ?1 AND mission_id = ?2 AND context_id = ?3
                ",
                [project_id, mission_id, context_id],
                |row| {
                    Ok(StoredExecutionContext {
                        project_id: row.get(0)?,
                        mission_id: row.get(1)?,
                        context_id: row.get(2)?,
                        context_kind: row.get(3)?,
                        fs: row.get(4)?,
                        net: row.get(5)?,
                        proc_cov: row.get(6)?,
                        terminated: row.get::<_, i64>(7)? != 0,
                        updated_seq: row.get::<_, i64>(8)? as u64,
                    })
                },
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn list_mission_execution_contexts(
        &self,
        project_id: &str,
        mission_id: &str,
    ) -> Result<Vec<StoredExecutionContext>, LedgerStoreError> {
        let mut stmt = self.conn.prepare(
            "
            SELECT project_id, mission_id, context_id, context_kind, fs_cov, net_cov, proc_cov, terminated, updated_seq
            FROM ledger_execution_contexts
            WHERE project_id = ?1 AND mission_id = ?2
            ORDER BY updated_seq ASC, context_id ASC
            ",
        )?;
        let rows = stmt.query_map([project_id, mission_id], |row| {
            Ok(StoredExecutionContext {
                project_id: row.get(0)?,
                mission_id: row.get(1)?,
                context_id: row.get(2)?,
                context_kind: row.get(3)?,
                fs: row.get(4)?,
                net: row.get(5)?,
                proc_cov: row.get(6)?,
                terminated: row.get::<_, i64>(7)? != 0,
                updated_seq: row.get::<_, i64>(8)? as u64,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_mission_mediated_writes(
        &self,
        project_id: &str,
        mission_id: &str,
    ) -> Result<Vec<StoredMediatedWrite>, LedgerStoreError> {
        let mut stmt = self.conn.prepare(
            "
            SELECT seq, dispatch_id, project_id, mission_id, principal_id, effect_class, exact_target, tree_mutations_json
            FROM ledger_mediated_writes
            WHERE project_id = ?1 AND mission_id = ?2
            ORDER BY seq ASC
            ",
        )?;
        let rows = stmt.query_map([project_id, mission_id], |row| {
            Ok(StoredMediatedWrite {
                seq: row.get::<_, i64>(0)? as u64,
                dispatch_id: row.get(1)?,
                project_id: row.get(2)?,
                mission_id: row.get(3)?,
                principal_id: row.get(4)?,
                effect_class: row.get(5)?,
                exact_target: row.get(6)?,
                tree_mutations_json: row.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn has_enrolled_approval_credentials(&self) -> Result<bool, LedgerStoreError> {
        let count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM ledger_approval_credentials WHERE revoked_seq IS NULL",
            [],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    pub fn is_approval_enrollment_locked(&self) -> Result<bool, LedgerStoreError> {
        Ok(self.get_approval_config()?.is_some() || self.has_enrolled_approval_credentials()?)
    }

    pub fn list_active_approval_credentials(
        &self,
    ) -> Result<Vec<StoredApprovalCredential>, LedgerStoreError> {
        let mut stmt = self.conn.prepare(
            "
            SELECT credential_id, kind, enrolled_level, rp_id, public_key_cose_b64,
                   sign_count, last_totp_step, label, created_seq, revoked_seq
            FROM ledger_approval_credentials
            WHERE revoked_seq IS NULL
            ORDER BY created_seq ASC, credential_id ASC
            ",
        )?;
        let rows = stmt.query_map([], row_to_approval_credential)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_approval_credential(
        &self,
        credential_id: &str,
    ) -> Result<Option<StoredApprovalCredential>, LedgerStoreError> {
        self.conn
            .query_row(
                "
                SELECT credential_id, kind, enrolled_level, rp_id, public_key_cose_b64,
                       sign_count, last_totp_step, label, created_seq, revoked_seq
                FROM ledger_approval_credentials
                WHERE credential_id = ?1
                ",
                [credential_id],
                row_to_approval_credential,
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn get_approval_config(&self) -> Result<Option<StoredApprovalConfig>, LedgerStoreError> {
        self.conn
            .query_row(
                "
                SELECT active_level, downgraded_from, downgraded_seq, recovery_hash_phc,
                       recovery_banner_until_ms, revoked_grants_up_to_seq, updated_seq
                FROM ledger_approval_config
                WHERE singleton = 1
                ",
                [],
                |row| {
                    Ok(StoredApprovalConfig {
                        active_level: row.get(0)?,
                        downgraded_from: row.get(1)?,
                        downgraded_seq: row.get::<_, Option<i64>>(2)?.map(|v| v as u64),
                        recovery_hash_phc: row.get(3)?,
                        recovery_banner_until_ms: row.get::<_, Option<i64>>(4)?.map(|v| v as u64),
                        revoked_grants_up_to_seq: row.get::<_, i64>(5)? as u64,
                        updated_seq: row.get::<_, i64>(6)? as u64,
                    })
                },
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn get_approval_challenge(
        &self,
        challenge_id: &str,
    ) -> Result<Option<StoredApprovalChallenge>, LedgerStoreError> {
        self.conn
            .query_row(
                "
                SELECT challenge_id, op_kind, challenge_b64, rp_id, proposal_id,
                       logical_operation_id, effect_class, exact_target, input_digest,
                       decision, scope, principal, mission_id, display_text,
                       display_text_digest, approval_level, target_level,
                       fencing_epoch, expires_at_ms, consumed_seq, grant_ttl_ms
                FROM ledger_approval_challenges
                WHERE challenge_id = ?1
                ",
                [challenge_id],
                |row| {
                    Ok(StoredApprovalChallenge {
                        challenge_id: row.get(0)?,
                        op_kind: row.get(1)?,
                        challenge_b64: row.get(2)?,
                        rp_id: row.get(3)?,
                        proposal_id: row.get(4)?,
                        logical_operation_id: row.get(5)?,
                        effect_class: row.get(6)?,
                        exact_target: row.get(7)?,
                        input_digest: row.get(8)?,
                        decision: row.get(9)?,
                        scope: row.get(10)?,
                        principal: row.get(11)?,
                        mission_id: row.get(12)?,
                        display_text: row.get(13)?,
                        display_text_digest: row.get(14)?,
                        approval_level: row.get(15)?,
                        target_level: row.get(16)?,
                        fencing_epoch: row.get::<_, i64>(17)? as u64,
                        expires_at_ms: row.get::<_, i64>(18)? as u64,
                        consumed_seq: row.get::<_, Option<i64>>(19)?.map(|v| v as u64),
                        grant_ttl_ms: row.get::<_, Option<i64>>(20)?.map(|v| v as u64),
                    })
                },
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn put_local_totp_secret(
        &mut self,
        credential_id: &str,
        secret_hex: &str,
        secret_sha256: &str,
    ) -> Result<(), LedgerStoreError> {
        self.conn.execute(
            "
            INSERT INTO core_local_totp_secrets(credential_id, secret_hex, secret_sha256, failed_attempts, locked_until_ms)
            VALUES (?1, ?2, ?3, 0, NULL)
            ON CONFLICT(credential_id) DO UPDATE SET
              secret_hex = excluded.secret_hex,
              secret_sha256 = excluded.secret_sha256,
              failed_attempts = 0,
              locked_until_ms = NULL
            ",
            [credential_id, secret_hex, secret_sha256],
        )?;
        Ok(())
    }

    pub fn get_local_totp_secret(
        &self,
        credential_id: &str,
    ) -> Result<Option<String>, LedgerStoreError> {
        self.conn
            .query_row(
                "SELECT secret_hex FROM core_local_totp_secrets WHERE credential_id = ?1",
                [credential_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn check_totp_attempt_allowed(
        &self,
        credential_id: &str,
        challenge_id: &str,
        now_ms: u64,
    ) -> Result<(), String> {
        if let Some((fails, locked_until)) = self
            .conn
            .query_row(
                "SELECT failed_attempts, locked_until_ms FROM core_local_totp_secrets WHERE credential_id = ?1",
                [credential_id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?
        {
            if let Some(until) = locked_until
                && now_ms < until.max(0) as u64
            {
                return Err(format!(
                    "TOTP credential `{credential_id}` locked after {fails} failed attempts; retry later or use WebAuthn/recovery"
                ));
            }
        }
        if let Some(chal_fails) = self
            .conn
            .query_row(
                "SELECT failed_attempts FROM ledger_approval_challenges WHERE challenge_id = ?1",
                [challenge_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            && chal_fails >= 3
        {
            return Err(format!(
                "approval challenge `{challenge_id}` invalidated after repeated failed TOTP attempts"
            ));
        }
        Ok(())
    }

    pub fn record_totp_attempt_failure(
        &mut self,
        credential_id: &str,
        challenge_id: &str,
        now_ms: u64,
    ) -> Result<(u32, u32), LedgerStoreError> {
        const MAX_TOTP_CHALLENGE_FAILS: i64 = 3;
        const MAX_TOTP_CREDENTIAL_FAILS: i64 = 5;
        const TOTP_LOCKOUT_MS: u64 = 5 * 60 * 1000;

        self.conn.execute(
            "
            UPDATE ledger_approval_challenges
            SET failed_attempts = failed_attempts + 1,
                consumed_seq = CASE
                  WHEN failed_attempts + 1 >= ?1 AND consumed_seq IS NULL THEN 0
                  ELSE consumed_seq
                END
            WHERE challenge_id = ?2
            ",
            rusqlite::params![MAX_TOTP_CHALLENGE_FAILS, challenge_id],
        )?;
        let chal_fails: i64 = self
            .conn
            .query_row(
                "SELECT failed_attempts FROM ledger_approval_challenges WHERE challenge_id = ?1",
                [challenge_id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0);

        let lock_until = now_ms.saturating_add(TOTP_LOCKOUT_MS) as i64;
        self.conn.execute(
            "
            UPDATE core_local_totp_secrets
            SET failed_attempts = failed_attempts + 1,
                locked_until_ms = CASE
                  WHEN failed_attempts + 1 >= ?1 THEN ?2
                  ELSE locked_until_ms
                END
            WHERE credential_id = ?3
            ",
            rusqlite::params![MAX_TOTP_CREDENTIAL_FAILS, lock_until, credential_id],
        )?;
        let cred_fails: i64 = self
            .conn
            .query_row(
                "SELECT failed_attempts FROM core_local_totp_secrets WHERE credential_id = ?1",
                [credential_id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0);
        Ok((chal_fails.max(0) as u32, cred_fails.max(0) as u32))
    }

    pub fn reset_totp_failures(&mut self, credential_id: &str) -> Result<(), LedgerStoreError> {
        self.conn.execute(
            "UPDATE core_local_totp_secrets SET failed_attempts = 0, locked_until_ms = NULL WHERE credential_id = ?1",
            [credential_id],
        )?;
        Ok(())
    }

    pub fn delete_local_totp_secret(
        &mut self,
        credential_id: &str,
    ) -> Result<(), LedgerStoreError> {
        self.conn.execute(
            "DELETE FROM core_local_totp_secrets WHERE credential_id = ?1",
            [credential_id],
        )?;
        Ok(())
    }

    pub fn delete_all_local_totp_secrets(&mut self) -> Result<(), LedgerStoreError> {
        self.conn
            .execute("DELETE FROM core_local_totp_secrets", [])?;
        Ok(())
    }

    pub fn upsert_local_anchor(&mut self, anchor: &StoredLocalAnchor) -> Result<(), LedgerStoreError> {
        self.conn.execute(
            "
            INSERT INTO core_local_anchors(
              anchor_seq, head_hash, anchored_at_ms, tag_name, note_ref, repo_path, allowed_signers_path
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(anchor_seq) DO UPDATE SET
              head_hash = excluded.head_hash,
              anchored_at_ms = excluded.anchored_at_ms,
              tag_name = excluded.tag_name,
              note_ref = excluded.note_ref,
              repo_path = excluded.repo_path,
              allowed_signers_path = excluded.allowed_signers_path
            ",
            rusqlite::params![
                anchor.anchor_seq as i64,
                anchor.head_hash,
                anchor.anchored_at_ms as i64,
                anchor.tag_name,
                anchor.note_ref,
                anchor.repo_path,
                anchor.allowed_signers_path,
            ],
        )?;
        Ok(())
    }

    pub fn latest_local_anchor(&self) -> Result<Option<StoredLocalAnchor>, LedgerStoreError> {
        self.conn
            .query_row(
                "
                SELECT anchor_seq, head_hash, anchored_at_ms, tag_name, note_ref, repo_path, allowed_signers_path
                FROM core_local_anchors
                ORDER BY anchor_seq DESC
                LIMIT 1
                ",
                [],
                |row| {
                    Ok(StoredLocalAnchor {
                        anchor_seq: row.get::<_, i64>(0)? as u64,
                        head_hash: row.get(1)?,
                        anchored_at_ms: row.get::<_, i64>(2)? as u64,
                        tag_name: row.get(3)?,
                        note_ref: row.get(4)?,
                        repo_path: row.get(5)?,
                        allowed_signers_path: row.get(6)?,
                    })
                },
            )
            .optional()
            .map_err(LedgerStoreError::from)
    }

    pub fn list_inbox_pending_approvals(
        &self,
        project_id: Option<&str>,
        now_ms: u64,
        limit: usize,
    ) -> Result<Vec<StoredInboxPendingApproval>, LedgerStoreError> {
        let mut stmt = self.conn.prepare(
            "
            SELECT grant_id, logical_operation_id, project_id, mission_id, effect_class, exact_target,
                   principal_id, replay_class, fencing_epoch, expires_at_ms, created_seq, created_hash
            FROM ledger_grants
            WHERE decision = 'REQUIRE_APPROVAL'
              AND revoked = 0
              AND (expires_at_ms IS NULL OR expires_at_ms >= ?1)
              AND (?2 IS NULL OR project_id = ?2)
            ORDER BY created_seq DESC, grant_id DESC
            LIMIT ?3
            ",
        )?;
        let rows = stmt.query_map(
            rusqlite::params![now_ms as i64, project_id, limit as i64],
            |row| {
                Ok(StoredInboxPendingApproval {
                    proposal_id: row.get(0)?,
                    logical_operation_id: row.get(1)?,
                    project_id: row.get(2)?,
                    mission_id: row.get(3)?,
                    effect_class: row.get(4)?,
                    exact_target: row.get(5)?,
                    principal_id: row.get(6)?,
                    replay_class: row.get(7)?,
                    fencing_epoch: row.get::<_, i64>(8)? as u64,
                    expires_at_ms: row.get::<_, Option<i64>>(9)?.map(|v| v as u64),
                    ledger_seq: row.get::<_, i64>(10)? as u64,
                    ledger_hash: row.get(11)?,
                })
            },
        )?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_inbox_unknown_outcomes(
        &self,
        project_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<StoredInboxUnknownOutcome>, LedgerStoreError> {
        let mut stmt = self.conn.prepare(
            "
            SELECT d.dispatch_id, d.grant_id, d.logical_operation_id, d.project_id,
                   COALESCE(g.mission_id, ''), d.effect_class, d.exact_target, d.execution_identity,
                   d.replay_class, d.fencing_epoch,
                   CASE WHEN d.reported_seq IS NULL THEN 'OPEN_DISPATCH' ELSE 'UNKNOWN' END AS outcome_state,
                   d.content_observation, d.retry_safety,
                   COALESCE(d.reported_seq, d.dispatched_seq) AS eff_seq,
                   COALESCE(e.hash, d.dispatched_hash) AS eff_hash
            FROM ledger_dispatches d
            LEFT JOIN ledger_grants g ON g.grant_id = d.grant_id
            LEFT JOIN ledger_events e ON e.seq = d.reported_seq
            WHERE (d.reported_seq IS NULL OR d.outcome = 'UNKNOWN')
              AND (?1 IS NULL OR d.project_id = ?1)
            ORDER BY eff_seq DESC, d.dispatch_id DESC
            LIMIT ?2
            ",
        )?;
        let rows = stmt.query_map(rusqlite::params![project_id, limit as i64], |row| {
            Ok(StoredInboxUnknownOutcome {
                dispatch_id: row.get(0)?,
                grant_id: row.get(1)?,
                logical_operation_id: row.get(2)?,
                project_id: row.get(3)?,
                mission_id: row.get(4)?,
                effect_class: row.get(5)?,
                exact_target: row.get(6)?,
                execution_identity: row.get(7)?,
                replay_class: row.get(8)?,
                fencing_epoch: row.get::<_, i64>(9)? as u64,
                outcome_state: row.get(10)?,
                content_observation: row.get(11)?,
                retry_safety: row.get(12)?,
                ledger_seq: row.get::<_, i64>(13)? as u64,
                ledger_hash: row.get(14)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_inbox_expired_items(
        &self,
        project_id: Option<&str>,
        now_ms: u64,
        limit: usize,
    ) -> Result<Vec<StoredInboxExpiredItem>, LedgerStoreError> {
        let mut stmt = self.conn.prepare(
            "
            SELECT item_id, item_kind, project_id, effect_class, exact_target, expired_at_ms, ledger_seq, ledger_hash
            FROM (
              SELECT grant_id AS item_id,
                     'proposal' AS item_kind,
                     project_id,
                     effect_class,
                     exact_target,
                     expires_at_ms AS expired_at_ms,
                     created_seq AS ledger_seq,
                     created_hash AS ledger_hash
              FROM ledger_grants
              WHERE decision = 'REQUIRE_APPROVAL'
                AND revoked = 0
                AND expires_at_ms IS NOT NULL
                AND expires_at_ms < ?1
                AND (?2 IS NULL OR project_id = ?2)
              UNION ALL
              SELECT c.challenge_id AS item_id,
                     'challenge' AS item_kind,
                     COALESCE(NULLIF(e.project_id, ''), '_core') AS project_id,
                     COALESCE(NULLIF(c.effect_class, ''), c.op_kind) AS effect_class,
                     COALESCE(NULLIF(c.exact_target, ''), c.rp_id) AS exact_target,
                     c.expires_at_ms AS expired_at_ms,
                     e.seq AS ledger_seq,
                     e.hash AS ledger_hash
              FROM ledger_approval_challenges c
              INNER JOIN ledger_events e
                ON e.kind = 'approval.challenge_prepared' AND e.subject_id = c.challenge_id
              WHERE c.consumed_seq IS NULL
                AND c.expires_at_ms < ?1
                AND (?2 IS NULL OR COALESCE(NULLIF(e.project_id, ''), '_core') = ?2)
            )
            ORDER BY expired_at_ms DESC, ledger_seq DESC
            LIMIT ?3
            ",
        )?;
        let rows = stmt.query_map(
            rusqlite::params![now_ms as i64, project_id, limit as i64],
            |row| {
                Ok(StoredInboxExpiredItem {
                    item_id: row.get(0)?,
                    item_kind: row.get(1)?,
                    project_id: row.get(2)?,
                    effect_class: row.get(3)?,
                    exact_target: row.get(4)?,
                    expired_at_ms: row.get::<_, i64>(5)? as u64,
                    ledger_seq: row.get::<_, i64>(6)? as u64,
                    ledger_hash: row.get(7)?,
                })
            },
        )?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_inbox_recent_outcomes(
        &self,
        project_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<StoredInboxOutcomeRecord>, LedgerStoreError> {
        let mut stmt = self.conn.prepare(
            "
            SELECT record_id, record_kind, project_id, mission_id, effect_class, exact_target, status, replay_class, ledger_seq, ledger_hash
            FROM (
              SELECT d.dispatch_id AS record_id,
                     'dispatch' AS record_kind,
                     d.project_id,
                     COALESCE(g.mission_id, '') AS mission_id,
                     d.effect_class,
                     d.exact_target,
                     d.outcome AS status,
                     d.replay_class,
                     d.reported_seq AS ledger_seq,
                     COALESCE(e.hash, d.dispatched_hash) AS ledger_hash
              FROM ledger_dispatches d
              LEFT JOIN ledger_grants g ON g.grant_id = d.grant_id
              LEFT JOIN ledger_events e ON e.seq = d.reported_seq
              WHERE d.reported_seq IS NOT NULL
                AND d.outcome IS NOT NULL
                AND d.outcome != 'UNKNOWN'
                AND (?1 IS NULL OR d.project_id = ?1)
              UNION ALL
              SELECT g.grant_id AS record_id,
                     'grant' AS record_kind,
                     g.project_id,
                     g.mission_id,
                     g.effect_class,
                     g.exact_target,
                     CASE WHEN g.revoked = 1 THEN 'REVOKED' ELSE g.decision END AS status,
                     g.replay_class,
                     g.created_seq AS ledger_seq,
                     g.created_hash AS ledger_hash
              FROM ledger_grants g
              WHERE (g.decision = 'DENY' OR g.revoked = 1)
                AND (?1 IS NULL OR g.project_id = ?1)
            )
            ORDER BY ledger_seq DESC, record_id DESC
            LIMIT ?2
            ",
        )?;
        let rows = stmt.query_map(rusqlite::params![project_id, limit as i64], |row| {
            Ok(StoredInboxOutcomeRecord {
                record_id: row.get(0)?,
                record_kind: row.get(1)?,
                project_id: row.get(2)?,
                mission_id: row.get(3)?,
                effect_class: row.get(4)?,
                exact_target: row.get(5)?,
                status: row.get(6)?,
                replay_class: row.get(7)?,
                ledger_seq: row.get::<_, i64>(8)? as u64,
                ledger_hash: row.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

fn ensure_grants_extra_columns(conn: &Connection) -> Result<(), LedgerStoreError> {
    let mut stmt = conn.prepare("PRAGMA table_info(ledger_grants)")?;
    let cols: HashSet<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<_, _>>()?;
    if !cols.contains("revoked") {
        conn.execute(
            "ALTER TABLE ledger_grants ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !cols.contains("consumed_child_count") {
        conn.execute(
            "ALTER TABLE ledger_grants ADD COLUMN consumed_child_count INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    let mut totp_stmt = conn.prepare("PRAGMA table_info(core_local_totp_secrets)")?;
    let totp_cols: HashSet<String> = totp_stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<_, _>>()?;
    if !totp_cols.is_empty() && !totp_cols.contains("failed_attempts") {
        conn.execute(
            "ALTER TABLE core_local_totp_secrets ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !totp_cols.is_empty() && !totp_cols.contains("locked_until_ms") {
        conn.execute(
            "ALTER TABLE core_local_totp_secrets ADD COLUMN locked_until_ms INTEGER",
            [],
        )?;
    }
    let mut chal_stmt = conn.prepare("PRAGMA table_info(ledger_approval_challenges)")?;
    let chal_cols: HashSet<String> = chal_stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<_, _>>()?;
    if !chal_cols.is_empty() && !chal_cols.contains("failed_attempts") {
        conn.execute(
            "ALTER TABLE ledger_approval_challenges ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !chal_cols.is_empty() && !chal_cols.contains("grant_ttl_ms") {
        conn.execute(
            "ALTER TABLE ledger_approval_challenges ADD COLUMN grant_ttl_ms INTEGER",
            [],
        )?;
    }
    Ok(())
}

fn row_to_approval_credential(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<StoredApprovalCredential> {
    Ok(StoredApprovalCredential {
        credential_id: row.get(0)?,
        kind: row.get(1)?,
        enrolled_level: row.get(2)?,
        rp_id: row.get(3)?,
        public_key_cose_b64: row.get(4)?,
        sign_count: row.get::<_, i64>(5)? as u32,
        last_totp_step: row.get::<_, Option<i64>>(6)?.map(|v| v as u64),
        label: row.get(7)?,
        created_seq: row.get::<_, i64>(8)? as u64,
        revoked_seq: row.get::<_, Option<i64>>(9)?.map(|v| v as u64),
    })
}

fn row_to_stored_grant(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredGrant> {
    Ok(StoredGrant {
        grant_id: row.get(0)?,
        logical_operation_id: row.get(1)?,
        project_id: row.get(2)?,
        effect_class: row.get(3)?,
        exact_target: row.get(4)?,
        input_digest: row.get(5)?,
        principal: row.get(6)?,
        principal_id: row.get(7)?,
        mission_id: row.get(8)?,
        mediation: row.get(9)?,
        decision: row.get(10)?,
        explicit_decision: row.get(11)?,
        replay_class: row.get(12)?,
        policy_reason: row.get(13)?,
        scopes_json: row.get(14)?,
        secret_handles_json: row.get(15)?,
        created_seq: row.get::<_, i64>(16)? as u64,
        created_hash: row.get(17)?,
        fencing_epoch: row.get::<_, i64>(18)? as u64,
        expires_at_ms: row.get::<_, Option<i64>>(19)?.map(|v| v as u64),
        dispatched_count: row.get::<_, i64>(20)? as u64,
        revoked: row.get::<_, i64>(21)? != 0,
        consumed_child_count: row.get::<_, i64>(22)? as u64,
    })
}

fn query_grant(
    conn: &Connection,
    where_clause: &str,
    param: &str,
) -> Result<Option<StoredGrant>, LedgerStoreError> {
    let sql = format!(
        "
        SELECT grant_id, logical_operation_id, project_id, effect_class, exact_target,
               input_digest, principal, principal_id, mission_id, mediation, decision,
               explicit_decision, replay_class, policy_reason, scopes_json, secret_handles_json,
               created_seq, created_hash, fencing_epoch, expires_at_ms, dispatched_count,
               revoked, consumed_child_count
        FROM ledger_grants
        {where_clause}
        "
    );
    conn.query_row(&sql, [param], row_to_stored_grant)
        .optional()
        .map_err(LedgerStoreError::from)
}

fn row_to_dispatch(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredDispatch> {
    Ok(StoredDispatch {
        dispatch_id: row.get(0)?,
        grant_id: row.get(1)?,
        logical_operation_id: row.get(2)?,
        project_id: row.get(3)?,
        effect_class: row.get(4)?,
        exact_target: row.get(5)?,
        input_digest: row.get(6)?,
        execution_identity: row.get(7)?,
        replay_class: row.get(8)?,
        fencing_epoch: row.get::<_, i64>(9)? as u64,
        dispatched_seq: row.get::<_, i64>(10)? as u64,
        dispatched_hash: row.get(11)?,
        reported_seq: row.get::<_, Option<i64>>(12)?.map(|v| v as u64),
        outcome: row.get(13)?,
        content_observation: row.get(14)?,
        retry_safety: row.get(15)?,
        postcondition_digest: row.get(16)?,
    })
}

fn append_event_tx(
    tx: &Transaction<'_>,
    kind: &str,
    project_id: &str,
    subject_id: &str,
    principal: &str,
    payload_json: &str,
    ts: u64,
) -> Result<(u64, HashHex), LedgerStoreError> {
    let payload_digest = payload_digest(payload_json.as_bytes());
    let (next_seq, prev_hash): (u64, HashHex) = match tx
        .query_row(
            "SELECT seq, hash FROM ledger_events ORDER BY seq DESC LIMIT 1",
            [],
            |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, String>(1)?)),
        )
        .optional()?
    {
        Some((seq, hash)) => (seq + 1, hash),
        None => (1, genesis_prev_hash()),
    };

    let envelope = LedgerEnvelope {
        v: LEDGER_ENVELOPE_VERSION,
        seq: next_seq,
        ts,
        kind: kind.to_string(),
        project_id: project_id.to_string(),
        subject_id: subject_id.to_string(),
        principal: principal.to_string(),
        payload_digest: payload_digest.clone(),
        prev_hash: prev_hash.clone(),
    };
    let hash = envelope_hash(&envelope)?;

    tx.execute(
        "
        INSERT INTO ledger_events(
          seq, v, ts, kind, project_id, subject_id, principal,
          payload_json, payload_digest, prev_hash, hash
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
        ",
        rusqlite::params![
            next_seq as i64,
            LEDGER_ENVELOPE_VERSION as i64,
            ts as i64,
            kind,
            project_id,
            subject_id,
            principal,
            payload_json,
            payload_digest,
            prev_hash,
            hash,
        ],
    )?;
    Ok((next_seq, hash))
}

fn rebuild_projections_tx(tx: &Transaction<'_>) -> Result<(), LedgerStoreError> {
    tx.execute_batch(
        "
        DELETE FROM ledger_tombstones;
        DELETE FROM ledger_grants;
        DELETE FROM ledger_dispatches;
        DELETE FROM ledger_policies;
        DELETE FROM ledger_role_pins;
        DELETE FROM ledger_plan_sessions;
        DELETE FROM ledger_execution_contexts;
        DELETE FROM ledger_mediated_writes;
        DELETE FROM ledger_approval_credentials;
        DELETE FROM ledger_approval_config;
        DELETE FROM ledger_approval_challenges;
        ",
    )?;
    let mut rows_to_apply = Vec::new();
    {
        let mut stmt = tx.prepare(
            "
            SELECT seq, ts, kind, project_id, subject_id, principal, payload_json, hash
            FROM ledger_events
            ORDER BY seq ASC
            ",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)? as u64,
                row.get::<_, i64>(1)? as u64,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, String>(7)?,
            ))
        })?;
        for row in rows {
            rows_to_apply.push(row?);
        }
    }
    for (seq, ts, kind, project_id, subject_id, principal, payload_json, hash) in rows_to_apply {
        apply_projection_event_tx(
            tx,
            seq,
            ts,
            &kind,
            &project_id,
            &subject_id,
            &principal,
            &payload_json,
            &hash,
        )?;
    }
    Ok(())
}

fn coverage_rank_str(level: &str) -> u8 {
    match level {
        "COVERED" => 2,
        "CONTAINED" => 1,
        _ => 0,
    }
}

fn min_coverage_str(a: &str, b: &str) -> &'static str {
    let min_rank = coverage_rank_str(a).min(coverage_rank_str(b));
    match min_rank {
        2 => "COVERED",
        1 => "CONTAINED",
        _ => "UNKNOWN",
    }
}

fn upsert_execution_context_tx(
    tx: &Transaction<'_>,
    project_id: &str,
    mission_id: &str,
    context_id: &str,
    context_kind: &str,
    fs: &str,
    net: &str,
    proc_cov: &str,
    terminated: bool,
    seq: u64,
    allow_preserve_existing_on_init: bool,
) -> Result<(), LedgerStoreError> {
    if project_id.is_empty() || mission_id.is_empty() || context_id.is_empty() {
        return Ok(());
    }
    let existing: Option<(String, String, String, i64)> = tx
        .query_row(
            "
            SELECT fs_cov, net_cov, proc_cov, terminated
            FROM ledger_execution_contexts
            WHERE project_id = ?1 AND mission_id = ?2 AND context_id = ?3
            ",
            [project_id, mission_id, context_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;

    let (eff_fs, eff_net, eff_proc, eff_term) = match existing {
        Some((cur_fs, cur_net, cur_proc, cur_term)) => {
            if allow_preserve_existing_on_init {
                (cur_fs, cur_net, cur_proc, (cur_term != 0 || terminated) as i64)
            } else {
                (
                    min_coverage_str(&cur_fs, fs).to_string(),
                    min_coverage_str(&cur_net, net).to_string(),
                    min_coverage_str(&cur_proc, proc_cov).to_string(),
                    (cur_term != 0 || terminated) as i64,
                )
            }
        }
        None => (
            min_coverage_str(fs, fs).to_string(),
            min_coverage_str(net, net).to_string(),
            min_coverage_str(proc_cov, proc_cov).to_string(),
            i64::from(terminated),
        ),
    };

    tx.execute(
        "
        INSERT INTO ledger_execution_contexts(
          project_id, mission_id, context_id, context_kind, fs_cov, net_cov, proc_cov, terminated, updated_seq
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
        ON CONFLICT(project_id, mission_id, context_id) DO UPDATE SET
          context_kind = CASE WHEN excluded.fs_cov = 'UNKNOWN' THEN excluded.context_kind ELSE ledger_execution_contexts.context_kind END,
          fs_cov = excluded.fs_cov,
          net_cov = excluded.net_cov,
          proc_cov = excluded.proc_cov,
          terminated = excluded.terminated,
          updated_seq = excluded.updated_seq
        ",
        rusqlite::params![
            project_id,
            mission_id,
            context_id,
            context_kind,
            eff_fs,
            eff_net,
            eff_proc,
            eff_term,
            seq as i64,
        ],
    )?;
    Ok(())
}

fn is_unsandboxed_or_internal_effect(effect_class: &str, principal_id: &str) -> bool {
    matches!(
        effect_class,
        "process.spawn"
            | "acp.terminal.create"
            | "terminal.exec"
            | "terminal.spawn"
            | "shell.exec"
            | "codex.internal.auto_run"
            | "codex.auto_run"
    ) || effect_class.starts_with("browser.")
        || principal_id.starts_with("opencode:")
        || principal_id.starts_with("pi:")
        || principal_id.starts_with("pty:")
        || principal_id.starts_with("terminal:")
        || principal_id.starts_with("cli_agent:")
        || crate::approval::is_subagent_principal(principal_id)
}

fn infer_context_kind(principal_id: &str, effect_class: &str) -> &'static str {
    if is_unsandboxed_or_internal_effect(effect_class, principal_id) {
        if effect_class.starts_with("codex.internal") {
            "provider_internal"
        } else if principal_id.starts_with("opencode:") || principal_id.starts_with("pi:") {
            "unqualified_provider"
        } else {
            "shell_or_interpreter"
        }
    } else if effect_class.starts_with("acp.") || principal_id.starts_with("acp:") {
        "acp_standard"
    } else if principal_id.starts_with("codex:") {
        "codex_app_server"
    } else {
        "claude_sdk"
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_projection_event_tx(
    tx: &Transaction<'_>,
    seq: u64,
    ts: u64,
    kind: &str,
    project_id: &str,
    _subject_id: &str,
    principal: &str,
    payload_json: &str,
    hash: &str,
) -> Result<(), LedgerStoreError> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(payload_json) else {
        return Ok(());
    };
    match kind {
        "policy.updated" => {
            let Some(mode) = value.get("mode").and_then(|v| v.as_str()) else {
                return Ok(());
            };
            let rules_json = value
                .get("rules")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "[]".to_string());
            let critical_scopes_json = value
                .get("critical_scopes")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "[]".to_string());
            tx.execute(
                "
                INSERT INTO ledger_policies(project_id, mode, rules_json, critical_scopes_json, updated_seq)
                VALUES (?1, ?2, ?3, ?4, ?5)
                ON CONFLICT(project_id) DO UPDATE SET
                  mode = excluded.mode,
                  rules_json = excluded.rules_json,
                  critical_scopes_json = excluded.critical_scopes_json,
                  updated_seq = excluded.updated_seq
                ",
                rusqlite::params![project_id, mode, rules_json, critical_scopes_json, seq as i64],
            )?;
        }
        "role.pin.updated" => {
            let (
                Some(role),
                Some(route_id),
                Some(provider_family),
                Some(model_id),
                Some(canonical_model),
            ) = (
                value.get("role").and_then(|v| v.as_str()),
                value.get("route_id").and_then(|v| v.as_str()),
                value.get("provider_family").and_then(|v| v.as_str()),
                value.get("model_id").and_then(|v| v.as_str()),
                value.get("canonical_model").and_then(|v| v.as_str()),
            ) else {
                return Ok(());
            };
            let endpoint_url = value.get("endpoint_url").and_then(|v| v.as_str());
            let account_ref = value.get("account_ref").and_then(|v| v.as_str());
            tx.execute(
                "
                INSERT INTO ledger_role_pins(
                  project_id, role, route_id, provider_family, model_id,
                  canonical_model, endpoint_url, account_ref, updated_seq
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                ON CONFLICT(project_id, role) DO UPDATE SET
                  route_id = excluded.route_id,
                  provider_family = excluded.provider_family,
                  model_id = excluded.model_id,
                  canonical_model = excluded.canonical_model,
                  endpoint_url = excluded.endpoint_url,
                  account_ref = excluded.account_ref,
                  updated_seq = excluded.updated_seq
                ",
                rusqlite::params![
                    project_id,
                    role,
                    route_id,
                    provider_family,
                    model_id,
                    canonical_model,
                    endpoint_url,
                    account_ref,
                    seq as i64,
                ],
            )?;
        }
        "plan.session.opened" => {
            let (
                Some(session_id),
                Some(thread_id),
                Some(workspace_root),
                Some(plan_path),
                Some(base_commit),
                Some(coverage_status),
            ) = (
                value.get("session_id").and_then(|v| v.as_str()),
                value.get("thread_id").and_then(|v| v.as_str()),
                value.get("workspace_root").and_then(|v| v.as_str()),
                value.get("plan_path").and_then(|v| v.as_str()),
                value.get("base_commit").and_then(|v| v.as_str()),
                value.get("coverage_status").and_then(|v| v.as_str()),
            ) else {
                return Ok(());
            };
            let fencing_epoch = value
                .get("fencing_epoch")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            tx.execute(
                "
                INSERT INTO ledger_plan_sessions(
                  session_id, project_id, thread_id, workspace_root, plan_path,
                  base_commit, state, coverage_status, fencing_epoch, violation_reason,
                  violated_paths_json, created_seq, updated_seq, ledger_hash
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'ACTIVE', ?7, ?8, NULL, '[]', ?9, ?9, ?10)
                ON CONFLICT(session_id) DO UPDATE SET
                  workspace_root = excluded.workspace_root,
                  plan_path = excluded.plan_path,
                  base_commit = excluded.base_commit,
                  state = 'ACTIVE',
                  coverage_status = excluded.coverage_status,
                  fencing_epoch = excluded.fencing_epoch,
                  violation_reason = NULL,
                  violated_paths_json = '[]',
                  updated_seq = excluded.updated_seq,
                  ledger_hash = excluded.ledger_hash
                ",
                rusqlite::params![
                    session_id,
                    project_id,
                    thread_id,
                    workspace_root,
                    plan_path,
                    base_commit,
                    coverage_status,
                    fencing_epoch as i64,
                    seq as i64,
                    hash,
                ],
            )?;
        }
        "PLAN_PROFILE_VIOLATION" => {
            let Some(session_id) = value.get("session_id").and_then(|v| v.as_str()) else {
                return Ok(());
            };
            let reason = value
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("out_of_path_violation");
            let violated_paths_json = value
                .get("violated_paths")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "[]".to_string());
            tx.execute(
                "
                UPDATE ledger_plan_sessions
                SET state = 'INVALIDATED',
                    violation_reason = ?2,
                    violated_paths_json = ?3,
                    updated_seq = ?4,
                    ledger_hash = ?5
                WHERE session_id = ?1 AND project_id = ?6
                ",
                rusqlite::params![
                    session_id,
                    reason,
                    violated_paths_json,
                    seq as i64,
                    hash,
                    project_id,
                ],
            )?;
        }
        "plan.session.closed" => {
            let Some(session_id) = value.get("session_id").and_then(|v| v.as_str()) else {
                return Ok(());
            };
            tx.execute(
                "
                UPDATE ledger_plan_sessions
                SET state = CASE WHEN state = 'INVALIDATED' THEN 'INVALIDATED' ELSE 'CLOSED' END,
                    updated_seq = ?2,
                    ledger_hash = ?3
                WHERE session_id = ?1 AND project_id = ?4
                ",
                rusqlite::params![session_id, seq as i64, hash, project_id],
            )?;
        }
        "effect.propose" => {
            let (
                Some(grant_id),
                Some(logical_operation_id),
                Some(effect_class),
                Some(exact_target),
                Some(input_digest),
            ) = (
                value.get("grant_id").and_then(|v| v.as_str()),
                value.get("logical_operation_id").and_then(|v| v.as_str()),
                value.get("effect_class").and_then(|v| v.as_str()),
                value.get("exact_target").and_then(|v| v.as_str()),
                value.get("input_digest").and_then(|v| v.as_str()),
            )
            else {
                return Ok(());
            };
            let decision = value
                .get("decision")
                .and_then(|v| v.as_str())
                .unwrap_or("DENY");
            let replay_class = value
                .get("replay_class")
                .and_then(|v| v.as_str())
                .unwrap_or("NEVER");
            let principal_id = value
                .get("principal_id")
                .and_then(|v| v.as_str())
                .unwrap_or(principal);
            let mission_id = value
                .get("mission_id")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let mediation = value
                .get("mediation")
                .and_then(|v| v.as_str())
                .unwrap_or("MEDIATED");
            let explicit_decision = value
                .get("explicit_decision")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let policy_reason = value
                .get("policy_reason")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let scopes_json = value
                .get("scopes")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "[]".to_string());
            let secret_handles_json = value
                .get("secret_handles")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "[]".to_string());
            let fencing_epoch = value
                .get("fencing_epoch")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let expires_at_ms = value
                .get("expires_at_ms")
                .and_then(|v| v.as_u64())
                .map(|v| v as i64);
            let stored_grant_id = if grant_id.is_empty() {
                format!("nonallow-{seq}")
            } else {
                grant_id.to_string()
            };
            tx.execute(
                "
                INSERT INTO ledger_grants(
                  grant_id, logical_operation_id, project_id, effect_class, exact_target,
                  input_digest, principal, principal_id, mission_id, mediation, decision,
                  explicit_decision, replay_class, policy_reason, scopes_json, secret_handles_json,
                  created_seq, created_hash, fencing_epoch, expires_at_ms, dispatched_count,
                  revoked, consumed_child_count
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, 0, 0, 0)
                ON CONFLICT(logical_operation_id) DO UPDATE SET
                  grant_id = excluded.grant_id,
                  principal = excluded.principal,
                  principal_id = excluded.principal_id,
                  mission_id = excluded.mission_id,
                  mediation = excluded.mediation,
                  decision = excluded.decision,
                  explicit_decision = excluded.explicit_decision,
                  policy_reason = excluded.policy_reason,
                  scopes_json = excluded.scopes_json,
                  created_seq = excluded.created_seq,
                  created_hash = excluded.created_hash,
                  fencing_epoch = excluded.fencing_epoch,
                  expires_at_ms = excluded.expires_at_ms,
                  revoked = 0
                WHERE ledger_grants.decision = 'REQUIRE_APPROVAL'
                ",
                rusqlite::params![
                    stored_grant_id,
                    logical_operation_id,
                    project_id,
                    effect_class,
                    exact_target,
                    input_digest,
                    principal,
                    principal_id,
                    mission_id,
                    mediation,
                    decision,
                    explicit_decision,
                    replay_class,
                    policy_reason,
                    scopes_json,
                    secret_handles_json,
                    seq as i64,
                    hash,
                    fencing_epoch as i64,
                    expires_at_ms,
                ],
            )?;
            if decision == "ALLOW"
                && let Some(parent_grant_id) = value
                    .get("authorization_grant_id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
            {
                tx.execute(
                    "UPDATE ledger_grants SET consumed_child_count = consumed_child_count + 1 WHERE grant_id = ?1",
                    [parent_grant_id],
                )?;
            }
            if !mission_id.is_empty()
                && mediation == "UNMEDIATED"
                && principal_id != "server-s1"
            {
                upsert_execution_context_tx(
                    tx,
                    project_id,
                    mission_id,
                    principal_id,
                    infer_context_kind(principal_id, effect_class),
                    "UNKNOWN",
                    "UNKNOWN",
                    "UNKNOWN",
                    false,
                    seq,
                    false,
                )?;
            }
        }
        "effect.dispatch" => {
            let (Some(dispatch_id), Some(grant_id), Some(execution_identity)) = (
                value.get("dispatch_id").and_then(|v| v.as_str()),
                value.get("grant_id").and_then(|v| v.as_str()),
                value.get("execution_identity").and_then(|v| v.as_str()),
            ) else {
                return Ok(());
            };
            let logical_operation_id = value
                .get("logical_operation_id")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let effect_class = value
                .get("effect_class")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let exact_target = value
                .get("exact_target")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let input_digest = value
                .get("input_digest")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let replay_class = value
                .get("replay_class")
                .and_then(|v| v.as_str())
                .unwrap_or("NEVER");
            let fencing_epoch = value
                .get("fencing_epoch")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            tx.execute(
                "UPDATE ledger_grants SET dispatched_count = dispatched_count + 1 WHERE grant_id = ?1",
                [grant_id],
            )?;
            tx.execute(
                "
                INSERT INTO ledger_dispatches(
                  dispatch_id, grant_id, logical_operation_id, project_id, effect_class,
                  exact_target, input_digest, execution_identity, replay_class, fencing_epoch,
                  dispatched_seq, dispatched_hash, reported_seq, outcome, content_observation,
                  retry_safety, postcondition_digest
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, NULL, NULL, NULL, NULL)
                ",
                rusqlite::params![
                    dispatch_id,
                    grant_id,
                    logical_operation_id,
                    project_id,
                    effect_class,
                    exact_target,
                    input_digest,
                    execution_identity,
                    replay_class,
                    fencing_epoch as i64,
                    seq as i64,
                    hash,
                ],
            )?;
            if let Some((grant_principal_id, grant_mission_id, grant_mediation)) = tx
                .query_row(
                    "SELECT principal_id, mission_id, mediation FROM ledger_grants WHERE grant_id = ?1",
                    [grant_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
                )
                .optional()?
                && !grant_mission_id.is_empty()
                && grant_principal_id != "server-s1"
                && !logical_operation_id.starts_with("s1-policy")
                && !effect_class.starts_with("runtime.")
                && !effect_class.starts_with("provider.grant.")
                && effect_class != "session.fork_lineage"
            {
                if grant_mediation == "UNMEDIATED"
                    || is_unsandboxed_or_internal_effect(effect_class, &grant_principal_id)
                {
                    upsert_execution_context_tx(
                        tx,
                        project_id,
                        &grant_mission_id,
                        &grant_principal_id,
                        infer_context_kind(&grant_principal_id, effect_class),
                        "UNKNOWN",
                        "UNKNOWN",
                        "UNKNOWN",
                        false,
                        seq,
                        false,
                    )?;
                } else if matches!(
                    effect_class,
                    "acp.fs.write"
                        | "acp.fs.read_text_file"
                        | "fs.write"
                        | "fs.edit"
                        | "fs.read"
                        | "fs.delete"
                        | "fs.delete.bulk"
                ) || effect_class.starts_with("read.")
                {
                    upsert_execution_context_tx(
                        tx,
                        project_id,
                        &grant_mission_id,
                        &grant_principal_id,
                        infer_context_kind(&grant_principal_id, effect_class),
                        "COVERED",
                        "UNKNOWN",
                        "COVERED",
                        false,
                        seq,
                        true,
                    )?;
                } else if effect_class.starts_with("net.")
                    || effect_class.starts_with("web.")
                    || effect_class == "git.push"
                    || effect_class.starts_with("git.pr.")
                    || effect_class.starts_with("github.")
                    || effect_class.starts_with("vcs.pr.")
                {
                    // External network / VCS publish effects degrade any `declares_no_network` assumption.
                    upsert_execution_context_tx(
                        tx,
                        project_id,
                        &grant_mission_id,
                        &grant_principal_id,
                        infer_context_kind(&grant_principal_id, effect_class),
                        "COVERED",
                        "UNKNOWN",
                        "COVERED",
                        false,
                        seq,
                        false,
                    )?;
                } else if effect_class.starts_with("git.") {
                    upsert_execution_context_tx(
                        tx,
                        project_id,
                        &grant_mission_id,
                        &grant_principal_id,
                        infer_context_kind(&grant_principal_id, effect_class),
                        "COVERED",
                        "UNKNOWN",
                        "COVERED",
                        false,
                        seq,
                        true,
                    )?;
                } else {
                    upsert_execution_context_tx(
                        tx,
                        project_id,
                        &grant_mission_id,
                        &grant_principal_id,
                        infer_context_kind(&grant_principal_id, effect_class),
                        "UNKNOWN",
                        "UNKNOWN",
                        "UNKNOWN",
                        false,
                        seq,
                        false,
                    )?;
                }
            }
        }
        "effect.report" | "effect.reconcile" => {
            let (Some(dispatch_id), Some(outcome)) = (
                value.get("dispatch_id").and_then(|v| v.as_str()),
                value.get("outcome").and_then(|v| v.as_str()),
            ) else {
                return Ok(());
            };
            let content_observation = value
                .get("content_observation")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let retry_safety = value
                .get("retry_safety")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let postcondition_digest = value
                .get("postcondition_digest")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            tx.execute(
                "
                UPDATE ledger_dispatches
                SET reported_seq = ?1,
                    outcome = ?2,
                    content_observation = ?3,
                    retry_safety = ?4,
                    postcondition_digest = ?5
                WHERE dispatch_id = ?6
                  AND (reported_seq IS NULL OR outcome = 'UNKNOWN')
                ",
                rusqlite::params![
                    seq as i64,
                    outcome,
                    content_observation,
                    retry_safety,
                    postcondition_digest,
                    dispatch_id,
                ],
            )?;
            if kind == "effect.report"
                && outcome == "APPLIED"
                && let Some(mutations_val) = value.get("tree_mutations").filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
                && let Some((grant_id, effect_class, exact_target)) = tx
                    .query_row(
                        "SELECT grant_id, effect_class, exact_target FROM ledger_dispatches WHERE dispatch_id = ?1",
                        [dispatch_id],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
                    )
                    .optional()?
                && let Some((principal_id, mission_id, mediation)) = tx
                    .query_row(
                        "SELECT principal_id, mission_id, mediation FROM ledger_grants WHERE grant_id = ?1",
                        [grant_id],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
                    )
                    .optional()?
                && mediation == "MEDIATED"
                && !mission_id.is_empty()
                && matches!(
                    effect_class.as_str(),
                    "fs.write" | "fs.edit" | "fs.delete" | "fs.delete.bulk" | "acp.fs.write"
                )
            {
                let eff_principal = value
                    .get("context_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&principal_id);
                tx.execute(
                    "
                    INSERT INTO ledger_mediated_writes(
                      seq, dispatch_id, project_id, mission_id, principal_id, effect_class, exact_target, tree_mutations_json
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                    ON CONFLICT(seq) DO NOTHING
                    ",
                    rusqlite::params![
                        seq as i64,
                        dispatch_id,
                        project_id,
                        mission_id,
                        eff_principal,
                        effect_class,
                        exact_target,
                        mutations_val.to_string(),
                    ],
                )?;
            }
        }
        "coverage.context_updated" => {
            let (Some(mission_id), Some(context_id), Some(context_kind), Some(fs), Some(net), Some(proc_cov)) = (
                value.get("mission_id").and_then(|v| v.as_str()),
                value.get("context_id").and_then(|v| v.as_str()),
                value.get("context_kind").and_then(|v| v.as_str()),
                value.get("fs").and_then(|v| v.as_str()),
                value.get("net").and_then(|v| v.as_str()),
                value.get("proc").and_then(|v| v.as_str()),
            ) else {
                return Ok(());
            };
            let terminated = value
                .get("terminated")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            upsert_execution_context_tx(
                tx,
                project_id,
                mission_id,
                context_id,
                context_kind,
                fs,
                net,
                proc_cov,
                terminated,
                seq,
                false,
            )?;
        }
        "ledger.tombstone" => {
            let Some(target_seq) = value.get("target_seq").and_then(|v| v.as_u64()) else {
                return Ok(());
            };
            let reason = value
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("redacted");
            tx.execute(
                "
                INSERT INTO ledger_tombstones(target_seq, tombstone_seq, project_id, principal, reason, ts)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                ON CONFLICT(target_seq) DO NOTHING
                ",
                rusqlite::params![target_seq as i64, seq as i64, project_id, principal, reason, ts as i64],
            )?;
        }
        "approval.challenge_prepared" => {
            let (
                Some(challenge_id),
                Some(op_kind),
                Some(challenge_b64),
                Some(rp_id),
                Some(display_text),
                Some(display_text_digest),
                Some(approval_level),
                Some(fencing_epoch),
                Some(expires_at_ms),
            ) = (
                value.get("challenge_id").and_then(|v| v.as_str()),
                value.get("op_kind").and_then(|v| v.as_str()),
                value.get("challenge_b64").and_then(|v| v.as_str()),
                value.get("rp_id").and_then(|v| v.as_str()),
                value.get("display_text").and_then(|v| v.as_str()),
                value.get("display_text_digest").and_then(|v| v.as_str()),
                value.get("approval_level").and_then(|v| v.as_str()),
                value.get("fencing_epoch").and_then(|v| v.as_u64()),
                value.get("expires_at_ms").and_then(|v| v.as_u64()),
            ) else {
                return Ok(());
            };
            tx.execute(
                "
                INSERT INTO ledger_approval_challenges(
                  challenge_id, op_kind, challenge_b64, rp_id, proposal_id,
                  logical_operation_id, effect_class, exact_target, input_digest,
                  decision, scope, principal, mission_id, display_text,
                  display_text_digest, approval_level, target_level,
                  fencing_epoch, expires_at_ms, consumed_seq, grant_ttl_ms
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, NULL, ?20)
                ON CONFLICT(challenge_id) DO NOTHING
                ",
                rusqlite::params![
                    challenge_id,
                    op_kind,
                    challenge_b64,
                    rp_id,
                    value.get("proposal_id").and_then(|v| v.as_str()),
                    value.get("logical_operation_id").and_then(|v| v.as_str()),
                    value.get("effect_class").and_then(|v| v.as_str()),
                    value.get("exact_target").and_then(|v| v.as_str()),
                    value.get("input_digest").and_then(|v| v.as_str()),
                    value.get("decision").and_then(|v| v.as_str()),
                    value.get("scope").and_then(|v| v.as_str()),
                    value.get("principal").and_then(|v| v.as_str()),
                    value.get("mission_id").and_then(|v| v.as_str()),
                    display_text,
                    display_text_digest,
                    approval_level,
                    value.get("target_level").and_then(|v| v.as_str()),
                    fencing_epoch as i64,
                    expires_at_ms as i64,
                    value.get("grant_ttl_ms").and_then(|v| v.as_u64()).map(|v| v as i64),
                ],
            )?;
        }
        "approval.enrolled" => {
            consume_challenge_if_present(tx, &value, seq)?;
            insert_approval_credential_from_json(tx, &value, seq)?;
            let active_level = value
                .get("active_level")
                .and_then(|v| v.as_str())
                .unwrap_or("A2");
            let recovery_hash_phc = value.get("recovery_hash_phc").and_then(|v| v.as_str());
            tx.execute(
                "
                INSERT INTO ledger_approval_config(
                  singleton, active_level, downgraded_from, downgraded_seq, recovery_hash_phc,
                  recovery_banner_until_ms, revoked_grants_up_to_seq, updated_seq
                ) VALUES (1, ?1, NULL, NULL, ?2, NULL, 0, ?3)
                ON CONFLICT(singleton) DO UPDATE SET
                  active_level = excluded.active_level,
                  downgraded_from = NULL,
                  downgraded_seq = NULL,
                  recovery_hash_phc = COALESCE(excluded.recovery_hash_phc, ledger_approval_config.recovery_hash_phc),
                  updated_seq = excluded.updated_seq
                ",
                rusqlite::params![active_level, recovery_hash_phc, seq as i64],
            )?;
        }
        "approval.credential_added" => {
            consume_challenge_if_present(tx, &value, seq)?;
            update_used_credential_sign_count_from_json(tx, &value)?;
            insert_approval_credential_from_json(tx, &value, seq)?;
        }
        "approval.credential_replaced" => {
            consume_challenge_if_present(tx, &value, seq)?;
            update_used_credential_sign_count_from_json(tx, &value)?;
            if let Some(old_id) = value.get("old_credential_id").and_then(|v| v.as_str()) {
                tx.execute(
                    "UPDATE ledger_approval_credentials SET revoked_seq = ?1 WHERE credential_id = ?2",
                    rusqlite::params![seq as i64, old_id],
                )?;
            }
            if let Some(new_cred) = value.get("new_credential") {
                insert_approval_credential_from_json(tx, new_cred, seq)?;
            }
        }
        "approval.credential_removed" => {
            consume_challenge_if_present(tx, &value, seq)?;
            update_used_credential_sign_count_from_json(tx, &value)?;
            if let Some(cred_id) = value.get("credential_id").and_then(|v| v.as_str()) {
                tx.execute(
                    "UPDATE ledger_approval_credentials SET revoked_seq = ?1 WHERE credential_id = ?2",
                    rusqlite::params![seq as i64, cred_id],
                )?;
            }
        }
        "approval.level_changed" => {
            consume_challenge_if_present(tx, &value, seq)?;
            update_used_credential_sign_count_from_json(tx, &value)?;
            let Some(to_level) = value.get("to_level").and_then(|v| v.as_str()) else {
                return Ok(());
            };
            let downgraded_from = value.get("downgraded_from").and_then(|v| v.as_str());
            let downgraded_seq = value.get("downgraded_seq").and_then(|v| v.as_u64()).map(|v| v as i64);
            tx.execute(
                "
                UPDATE ledger_approval_config
                SET active_level = ?1,
                    downgraded_from = ?2,
                    downgraded_seq = ?3,
                    updated_seq = ?4
                WHERE singleton = 1
                ",
                rusqlite::params![to_level, downgraded_from, downgraded_seq, seq as i64],
            )?;
            // Invalidate any open lower-level approval challenges after a level upgrade (`P1-3`).
            match to_level {
                "A1" => {
                    tx.execute(
                        "UPDATE ledger_approval_challenges SET consumed_seq = ?1 WHERE consumed_seq IS NULL AND op_kind = 'approve' AND approval_level IN ('A2', 'A3')",
                        [seq as i64],
                    )?;
                }
                "A2" => {
                    tx.execute(
                        "UPDATE ledger_approval_challenges SET consumed_seq = ?1 WHERE consumed_seq IS NULL AND op_kind = 'approve' AND approval_level = 'A3'",
                        [seq as i64],
                    )?;
                }
                _ => {}
            }
        }
        "approval.recovered" => {
            consume_challenge_if_present(tx, &value, seq)?;
            let recovery_hash_phc = value.get("recovery_hash_phc").and_then(|v| v.as_str());
            let banner_until = value
                .get("recovery_banner_until_ms")
                .and_then(|v| v.as_u64())
                .map(|v| v as i64);
            let revoke_existing = value
                .get("revoke_existing_credentials")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            tx.execute(
                "UPDATE ledger_grants SET revoked = 1 WHERE created_seq <= ?1 AND decision = 'ALLOW'",
                [seq as i64],
            )?;
            tx.execute(
                "UPDATE ledger_approval_challenges SET consumed_seq = ?1 WHERE consumed_seq IS NULL",
                [seq as i64],
            )?;
            if revoke_existing {
                tx.execute(
                    "UPDATE ledger_approval_credentials SET revoked_seq = ?1 WHERE revoked_seq IS NULL",
                    [seq as i64],
                )?;
            }
            if let Some(new_cred) = value.get("new_credential") {
                insert_approval_credential_from_json(tx, new_cred, seq)?;
            }
            let active_level = value
                .get("active_level")
                .and_then(|v| v.as_str())
                .unwrap_or("A2");
            tx.execute(
                "
                INSERT INTO ledger_approval_config(
                  singleton, active_level, downgraded_from, downgraded_seq, recovery_hash_phc,
                  recovery_banner_until_ms, revoked_grants_up_to_seq, updated_seq
                ) VALUES (1, ?1, NULL, NULL, ?2, ?3, ?4, ?4)
                ON CONFLICT(singleton) DO UPDATE SET
                  active_level = excluded.active_level,
                  downgraded_from = NULL,
                  downgraded_seq = NULL,
                  recovery_hash_phc = COALESCE(excluded.recovery_hash_phc, ledger_approval_config.recovery_hash_phc),
                  recovery_banner_until_ms = excluded.recovery_banner_until_ms,
                  revoked_grants_up_to_seq = excluded.revoked_grants_up_to_seq,
                  updated_seq = excluded.updated_seq
                ",
                rusqlite::params![active_level, recovery_hash_phc, banner_until, seq as i64],
            )?;
        }
        "approval.resolved" => {
            consume_challenge_if_present(tx, &value, seq)?;
            update_used_credential_sign_count_from_json(tx, &value)?;
            if let (Some(used_id), Some(totp_step)) = (
                value.get("used_credential_id").and_then(|v| v.as_str()),
                value.get("totp_step").and_then(|v| v.as_u64()),
            ) {
                tx.execute(
                    "
                    UPDATE ledger_approval_credentials
                    SET last_totp_step = MAX(COALESCE(last_totp_step, -1), ?1)
                    WHERE credential_id = ?2
                    ",
                    rusqlite::params![totp_step as i64, used_id],
                )?;
            }
        }
        "core.mode" => {
            consume_challenge_if_present(tx, &value, seq)?;
            update_used_credential_sign_count_from_json(tx, &value)?;
        }
        "grant.revoked" => {
            if let Some(ids) = value.get("revoked_grant_ids").and_then(|v| v.as_array()) {
                for id in ids.iter().filter_map(|v| v.as_str()) {
                    tx.execute(
                        "UPDATE ledger_grants SET revoked = 1 WHERE grant_id = ?1",
                        [id],
                    )?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn consume_challenge_if_present(
    tx: &Transaction<'_>,
    value: &serde_json::Value,
    seq: u64,
) -> Result<(), LedgerStoreError> {
    if let Some(cid) = value
        .get("challenge_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        tx.execute(
            "UPDATE ledger_approval_challenges SET consumed_seq = ?1 WHERE challenge_id = ?2",
            rusqlite::params![seq as i64, cid],
        )?;
    }
    Ok(())
}

fn update_used_credential_sign_count_from_json(
    tx: &Transaction<'_>,
    value: &serde_json::Value,
) -> Result<(), LedgerStoreError> {
    if let (Some(used_id), Some(next_sc)) = (
        value.get("used_credential_id").and_then(|v| v.as_str()),
        value.get("new_sign_count").and_then(|v| v.as_u64()),
    ) && next_sc > 0
    {
        tx.execute(
            "
            UPDATE ledger_approval_credentials
            SET sign_count = MAX(sign_count, ?1)
            WHERE credential_id = ?2
            ",
            rusqlite::params![next_sc as i64, used_id],
        )?;
    }
    Ok(())
}

fn insert_approval_credential_from_json(
    tx: &Transaction<'_>,
    value: &serde_json::Value,
    seq: u64,
) -> Result<(), LedgerStoreError> {
    let (Some(credential_id), Some(kind), Some(enrolled_level), Some(rp_id), Some(public_key_cose_b64)) = (
        value.get("credential_id").and_then(|v| v.as_str()),
        value.get("kind").and_then(|v| v.as_str()),
        value.get("enrolled_level").and_then(|v| v.as_str()),
        value.get("rp_id").and_then(|v| v.as_str()),
        value.get("public_key_cose_b64").and_then(|v| v.as_str()),
    ) else {
        return Ok(());
    };
    let sign_count = value.get("sign_count").and_then(|v| v.as_u64()).unwrap_or(0);
    let label = value
        .get("label")
        .and_then(|v| v.as_str())
        .unwrap_or("Authenticator");
    tx.execute(
        "
        INSERT INTO ledger_approval_credentials(
          credential_id, kind, enrolled_level, rp_id, public_key_cose_b64,
          sign_count, last_totp_step, label, created_seq, revoked_seq
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8, NULL)
        ON CONFLICT(credential_id) DO UPDATE SET
          kind = excluded.kind,
          enrolled_level = excluded.enrolled_level,
          rp_id = excluded.rp_id,
          public_key_cose_b64 = excluded.public_key_cose_b64,
          sign_count = excluded.sign_count,
          last_totp_step = NULL,
          label = excluded.label,
          created_seq = excluded.created_seq,
          revoked_seq = NULL
        ",
        rusqlite::params![
            credential_id,
            kind,
            enrolled_level,
            rp_id,
            public_key_cose_b64,
            sign_count as i64,
            label,
            seq as i64,
        ],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        std::env::temp_dir().join(format!("zain-ledger-{nanos}"))
    }

    #[test]
    fn open_append_and_verify_chain() {
        let root = temp_root();
        let mut store = LedgerStore::open(&root).expect("open");
        assert_eq!(
            store.schema_version().expect("schema"),
            LEDGER_SCHEMA_VERSION
        );
        let (seq1, _) = store
            .append_event(
                "effect.propose",
                "proj",
                "subj",
                "desktop_host",
                r#"{"a":1}"#,
                1,
            )
            .expect("append1");
        assert_eq!(seq1, 1);
        let (seq2, _) = store
            .append_event(
                "effect.dispatch",
                "proj",
                "subj",
                "desktop_host",
                r#"{"a":2}"#,
                2,
            )
            .expect("append2");
        assert_eq!(seq2, 2);
        store.verify_chain().expect("verify");
        drop(store);
        let reopened = LedgerStore::open(&root).expect("reopen");
        reopened.verify_chain().expect("verify after reopen");
        drop(reopened);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn newer_schema_is_unsupported() {
        let root = temp_root();
        let store = LedgerStore::open(&root).expect("open");
        drop(store);
        let path = root.join(LEDGER_DB_FILE_NAME);
        let conn = Connection::open(path).expect("raw open");
        conn.execute(
            "UPDATE ledger_meta SET value = '99' WHERE key = 'schema_version'",
            [],
        )
        .expect("bump");
        drop(conn);
        match LedgerStore::open(&root) {
            Err(LedgerStoreError::UnsupportedSchema {
                found: 99,
                supported: LEDGER_SCHEMA_VERSION,
            }) => {}
            Err(other) => panic!("unexpected error: {other}"),
            Ok(_) => panic!("must refuse newer schema"),
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn led01_open_with_verify_mutation_control() {
        let root = temp_root();
        let mut store = LedgerStore::open(&root).expect("open");
        store
            .append_event("note", "proj", "subj-1", "desktop_host", r#"{"seq":1}"#, 1)
            .expect("append1");
        store
            .append_event("note", "proj", "subj-2", "desktop_host", r#"{"seq":2}"#, 2)
            .expect("append2");
        store
            .append_event("note", "proj", "subj-3", "desktop_host", r#"{"seq":3}"#, 3)
            .expect("append3");
        drop(store);

        let path = root.join(LEDGER_DB_FILE_NAME);
        let conn = Connection::open(path).expect("raw open");
        conn.execute(
            "UPDATE ledger_events SET payload_json = '{\"tampered\":true}' WHERE seq = 2",
            [],
        )
        .expect("tamper row 2");
        drop(conn);

        assert!(
            LedgerStore::open(&root).is_err(),
            "production LedgerStore::open must refuse tampered chain"
        );
        let bypassed = LedgerStore::open_with_verify(&root, false)
            .expect("mutation control: verify=false opens tampered DB");
        drop(bypassed);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn schema_v1_tamper_rejected_before_migration() {
        let root = temp_root();
        let mut store = LedgerStore::open(&root).expect("open");
        store
            .append_event("note", "proj", "subj-1", "desktop_host", r#"{"seq":1}"#, 1)
            .expect("append1");
        drop(store);

        let path = root.join(LEDGER_DB_FILE_NAME);
        let conn = Connection::open(path).expect("raw open");
        conn.execute(
            "UPDATE ledger_meta SET value = '1' WHERE key = 'schema_version'",
            [],
        )
        .expect("downgrade schema_version");
        conn.execute(
            "UPDATE ledger_events SET payload_json = '{\"tampered\":true}' WHERE seq = 1",
            [],
        )
        .expect("tamper v1 event");
        drop(conn);

        assert!(
            LedgerStore::open(&root).is_err(),
            "tampered v1 ledger must be rejected prior to migration projection rebuild"
        );
        let _ = std::fs::remove_dir_all(root);
    }
}
