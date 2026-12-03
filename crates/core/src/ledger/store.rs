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
  dispatched_count INTEGER NOT NULL DEFAULT 0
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
                }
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
               created_seq, created_hash, fencing_epoch, expires_at_ms, dispatched_count
        FROM ledger_grants
        {where_clause}
        "
    );
    conn.query_row(&sql, [param], |row| {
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
        })
    })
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
                  created_seq, created_hash, fencing_epoch, expires_at_ms, dispatched_count
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, 0)
                ON CONFLICT(logical_operation_id) DO UPDATE SET
                  grant_id = excluded.grant_id,
                  principal = excluded.principal,
                  principal_id = excluded.principal_id,
                  mission_id = excluded.mission_id,
                  mediation = excluded.mediation,
                  decision = excluded.decision,
                  explicit_decision = excluded.explicit_decision,
                  policy_reason = excluded.policy_reason,
                  created_seq = excluded.created_seq,
                  created_hash = excluded.created_hash,
                  fencing_epoch = excluded.fencing_epoch,
                  expires_at_ms = excluded.expires_at_ms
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
        _ => {}
    }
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
