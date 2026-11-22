#![forbid(unsafe_code)]

//! C-03 rusqlite ledger store — open, pragmas, schema version gate.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension};

use super::{
    HashHex, LEDGER_ENVELOPE_VERSION, LedgerEnvelope, LedgerHashError, envelope_hash,
    genesis_prev_hash, payload_digest,
};

pub const LEDGER_DB_FILE_NAME: &str = "zain-ledger.sqlite3";
pub const LEDGER_SCHEMA_VERSION: u32 = 1;

#[derive(Debug)]
pub enum LedgerStoreError {
    Io(std::io::Error),
    Sqlite(rusqlite::Error),
    Hash(LedgerHashError),
    UnsupportedSchema { found: u32, supported: u32 },
    ChainBroken { seq: u64, detail: String },
}

impl std::fmt::Display for LedgerStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) => write!(f, "ledger io: {error}"),
            Self::Sqlite(error) => write!(f, "ledger sqlite: {error}"),
            Self::Hash(error) => write!(f, "ledger hash: {error}"),
            Self::UnsupportedSchema { found, supported } => write!(
                f,
                "UNSUPPORTED_SCHEMA: ledger schema {found} is newer than supported {supported}"
            ),
            Self::ChainBroken { seq, detail } => {
                write!(f, "ledger chain broken at seq {seq}: {detail}")
            }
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

pub struct LedgerStore {
    path: PathBuf,
    conn: Connection,
}

impl LedgerStore {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn open(data_root: impl AsRef<Path>) -> Result<Self, LedgerStoreError> {
        let data_root = data_root.as_ref();
        std::fs::create_dir_all(data_root)?;
        let path = data_root.join(LEDGER_DB_FILE_NAME);
        let conn = Connection::open(&path)?;
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            PRAGMA foreign_keys = ON;
            ",
        )?;
        let mut store = Self { path, conn };
        store.migrate()?;
        Ok(store)
    }

    fn migrate(&mut self) -> Result<(), LedgerStoreError> {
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
                self.conn.execute_batch(
                    "
                    CREATE TABLE ledger_events (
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
                    INSERT INTO ledger_meta(key, value) VALUES ('schema_version', '1');
                    ",
                )?;
                Ok(())
            }
            Some(value) => {
                let found: u32 = value.parse().unwrap_or(u32::MAX);
                if found > LEDGER_SCHEMA_VERSION {
                    return Err(LedgerStoreError::UnsupportedSchema {
                        found,
                        supported: LEDGER_SCHEMA_VERSION,
                    });
                }
                if found < LEDGER_SCHEMA_VERSION {
                    // Forward-only placeholder: no older schemas exist yet.
                    return Err(LedgerStoreError::UnsupportedSchema {
                        found,
                        supported: LEDGER_SCHEMA_VERSION,
                    });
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
        let payload_digest = payload_digest(payload_json.as_bytes());

        let (next_seq, prev_hash): (u64, HashHex) = match self
            .conn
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
            kind: kind.clone(),
            project_id: project_id.clone(),
            subject_id: subject_id.clone(),
            principal: principal.clone(),
            payload_digest: payload_digest.clone(),
            prev_hash: prev_hash.clone(),
        };
        let hash = envelope_hash(&envelope)?;

        self.conn.execute(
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

    pub fn verify_chain(&self) -> Result<(), LedgerStoreError> {
        let mut stmt = self.conn.prepare(
            "
            SELECT seq, v, ts, kind, project_id, subject_id, principal,
                   payload_digest, prev_hash, hash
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
            ))
        })?;

        let mut expected_seq = 1u64;
        let mut expected_prev = genesis_prev_hash();
        for row in rows {
            let (seq, v, ts, kind, project_id, subject_id, principal, payload_digest, prev_hash, hash) =
                row?;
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
            let envelope = LedgerEnvelope {
                v,
                seq,
                ts,
                kind,
                project_id,
                subject_id,
                principal,
                payload_digest,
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
        }
        Ok(())
    }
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
        assert_eq!(store.schema_version().expect("schema"), 1);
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
                supported: 1,
            }) => {}
            Err(other) => panic!("unexpected error: {other}"),
            Ok(_) => panic!("must refuse newer schema"),
        }
        let _ = std::fs::remove_dir_all(root);
    }
}
