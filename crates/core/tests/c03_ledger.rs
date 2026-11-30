#![forbid(unsafe_code)]

//! C-03 & B-05 ledger integration suite:
//! - `LED-01`: mid-chain payload & hash tamper detection + mutation control
//! - `LED-02`: tail deletion / sequence gap / head-hash anchor mismatch + mutation control
//! - `T10`: WAL uncheckpointed crash recovery & truncation checkpoint
//! - `W5` & `R6` & `R7`: v1 -> v2 schema migration & deterministic `rebuild_projections()`
//! - Tombstones + `V1-18` JSONL export
//! - `B10`: 10,000 events total SQLite + WAL storage < 50 MB
//! - `B-05`: 200 sequential single-event commits under `synchronous=FULL` with p95 <= 25 ms

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use rusqlite::Connection;
use zain_core::{
    LEDGER_DB_FILE_NAME, LEDGER_ENVELOPE_VERSION, LEDGER_SCHEMA_VERSION, LedgerEnvelope,
    LedgerStore, LedgerStoreError, envelope_hash, genesis_prev_hash, payload_digest,
};

static NEXT_DIR_ID: AtomicU64 = AtomicU64::new(1);

fn unique_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR_ID.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!("zain-c03-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&path).expect("temp dir creation must succeed");
    path
}

#[test]
fn led01_mid_chain_tamper_fails_verification_with_mutation_control() {
    let root = unique_dir("led01");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    store
        .append_event("audit.one", "p1", "s1", "desktop_host", r#"{"step":1}"#, 1000)
        .expect("append 1");
    store
        .append_event("audit.two", "p1", "s2", "desktop_host", r#"{"step":2}"#, 1001)
        .expect("append 2");
    store
        .append_event("audit.three", "p1", "s3", "desktop_host", r#"{"step":3}"#, 1002)
        .expect("append 3");
    store.checkpoint_wal().expect("checkpoint");
    drop(store);

    // Tamper mid-chain payload_json at seq=2 without updating digests/hashes.
    let db_path = root.join(LEDGER_DB_FILE_NAME);
    {
        let conn = Connection::open(&db_path).expect("open raw sqlite");
        conn.execute(
            "UPDATE ledger_events SET payload_json = '{\"step\":999}' WHERE seq = 2",
            [],
        )
        .expect("tamper seq 2");
    }

    let reopen_err = match LedgerStore::open(&root) {
        Ok(_) => panic!("tampered mid-chain row must fail LedgerStore::open"),
        Err(err) => err,
    };
    assert!(
        matches!(reopen_err, LedgerStoreError::ChainBroken { seq: 2, .. }),
        "expected ChainBroken at seq 2, got {reopen_err:?}"
    );
    // Production LED-01 open_with_verify(false) mutation control runs in `zain_core::ledger::store::tests::led01_open_with_verify_mutation_control`.

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn led02_tail_deletion_gap_and_anchor_mismatch_detected_with_mutation_control() {
    let root = unique_dir("led02");
    let mut store = LedgerStore::open(&root).expect("open ledger");
    store
        .append_event("audit.a", "p1", "s1", "desktop_host", r#"{"n":1}"#, 1000)
        .expect("1");
    store
        .append_event("audit.b", "p1", "s2", "desktop_host", r#"{"n":2}"#, 1001)
        .expect("2");
    let (_, third_hash) = store
        .append_event("audit.c", "p1", "s3", "desktop_host", r#"{"n":3}"#, 1002)
        .expect("3");
    let anchored_summary = store.chain_summary().expect("summary");
    assert_eq!(anchored_summary.head_seq, 3);
    assert_eq!(anchored_summary.head_hash, third_hash);
    store.checkpoint_wal().expect("checkpoint");
    drop(store);

    let db_path = root.join(LEDGER_DB_FILE_NAME);

    // Scenario A: delete tail row (seq 3) -> external anchor (head_seq=3, head_hash=third_hash) detects truncation!
    {
        let conn = Connection::open(&db_path).expect("open raw sqlite");
        conn.execute("DELETE FROM ledger_events WHERE seq = 3", [])
            .expect("delete tail row");
    }
    let reopened = LedgerStore::open(&root).expect("internal chain 1..2 intact");
    let post_truncate = reopened.chain_summary().expect("summary");
    assert_ne!(
        (post_truncate.head_seq, post_truncate.head_hash.as_str()),
        (anchored_summary.head_seq, anchored_summary.head_hash.as_str()),
        "external head anchor must catch tail deletion"
    );
    drop(reopened);

    // Scenario B: delete middle row (seq 2) on fresh ledger -> ChainBroken sequence gap!
    let root_gap = unique_dir("led02-gap");
    let mut gap_store = LedgerStore::open(&root_gap).expect("open gap ledger");
    gap_store
        .append_event("audit.a", "p1", "s1", "desktop_host", r#"{"n":1}"#, 1000)
        .unwrap();
    gap_store
        .append_event("audit.b", "p1", "s2", "desktop_host", r#"{"n":2}"#, 1001)
        .unwrap();
    gap_store
        .append_event("audit.c", "p1", "s3", "desktop_host", r#"{"n":3}"#, 1002)
        .unwrap();
    gap_store.checkpoint_wal().unwrap();
    drop(gap_store);
    {
        let conn = Connection::open(root_gap.join(LEDGER_DB_FILE_NAME)).unwrap();
        conn.execute("DELETE FROM ledger_events WHERE seq = 2", []).unwrap();
    }
    let err = match LedgerStore::open(&root_gap) {
        Ok(_) => panic!("deleted interior sequence must break chain"),
        Err(err) => err,
    };
    assert!(matches!(err, LedgerStoreError::ChainBroken { seq: 3, .. }));

    // External anchor comparison catches tail truncation even though the prefix chain verifies internally.
    assert!(post_truncate.valid);
    assert_ne!(post_truncate.head_hash, anchored_summary.head_hash);

    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&root_gap);
}

#[test]
fn t10_wal_recovery_and_checkpoint_survives_uncheckpointed_reopen() {
    let root = unique_dir("t10");
    let mut store = LedgerStore::open(&root).expect("open");
    for idx in 1..=5_u64 {
        store
            .append_event(
                "audit.wal",
                "proj",
                format!("sub-{idx}"),
                "desktop_host",
                format!(r#"{{"i":{idx}}}"#),
                2000 + idx,
            )
            .expect("append");
    }
    // Drop without explicit checkpoint (simulates abrupt close after committed WAL frames).
    drop(store);

    let reopened = LedgerStore::open(&root).expect("reopen recovers WAL cleanly");
    let summary = reopened.chain_summary().expect("chain summary");
    assert_eq!(summary.event_count, 5);
    assert!(summary.valid);
    reopened.checkpoint_wal().expect("wal checkpoint truncate");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn w5_r6_r7_v1_to_v2_migration_rebuild_projections_and_tombstone_export() {
    let root = unique_dir("migration");
    let db_path = root.join(LEDGER_DB_FILE_NAME);
    // Construct a schema v1 ledger database manually with valid hash chain.
    {
        let conn = Connection::open(&db_path).expect("create v1 db");
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            CREATE TABLE ledger_meta (
              key TEXT PRIMARY KEY NOT NULL,
              value TEXT NOT NULL
            );
            INSERT INTO ledger_meta(key, value) VALUES ('schema_version', '1');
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
            ",
        )
        .expect("create v1 schema");
        let payload = serde_json::json!({
            "logical_operation_id": "op-v1-mig",
            "effect_class": "fs.read",
            "exact_target": "notes.md",
            "input_digest": "c".repeat(64),
            "decision": "ALLOW",
            "grant_id": "grant-mig-1",
            "replay_class": "SAFE",
            "policy_reason": "safe_read_only"
        })
        .to_string();
        let p_digest = payload_digest(payload.as_bytes());
        let env = LedgerEnvelope {
            v: LEDGER_ENVELOPE_VERSION,
            seq: 1,
            ts: 5000,
            kind: "effect.propose".to_string(),
            project_id: "proj-v1".to_string(),
            subject_id: "op-v1-mig".to_string(),
            principal: "desktop_host".to_string(),
            payload_digest: p_digest.clone(),
            prev_hash: genesis_prev_hash(),
        };
        let hash = envelope_hash(&env).expect("envelope hash");
        conn.execute(
            "INSERT INTO ledger_events(seq,v,ts,kind,project_id,subject_id,principal,payload_json,payload_digest,prev_hash,hash)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            rusqlite::params![
                1_i64,
                LEDGER_ENVELOPE_VERSION as i64,
                5000_i64,
                "effect.propose",
                "proj-v1",
                "op-v1-mig",
                "desktop_host",
                payload,
                p_digest,
                genesis_prev_hash(),
                hash
            ],
        )
        .expect("insert v1 event");
    }

    let mut store = LedgerStore::open(&root).expect("v1->v2 forward migration must succeed");
    let grant = store
        .get_grant_by_id("grant-mig-1")
        .expect("query grant")
        .expect("rebuild_projections populated v1 grant");
    assert_eq!(grant.project_id, "proj-v1");

    // Verify ledger_meta schema_version reached LEDGER_SCHEMA_VERSION (2).
    {
        let conn = Connection::open(&db_path).unwrap();
        let ver: String = conn
            .query_row(
                "SELECT value FROM ledger_meta WHERE key = 'schema_version'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ver, LEDGER_SCHEMA_VERSION.to_string());
    }

    // Tombstone seq=1 and confirm V1-18 scrubbed JSONL export + intact raw hash chain.
    store
        .tombstone_event(1, "proj-v1", "desktop_host", "pii_redaction", 6000)
        .expect("tombstone event");
    let exported = store.export_jsonl(Some("proj-v1")).expect("export jsonl");
    assert_eq!(exported.first_seq, 1);
    assert_eq!(exported.last_seq, 2);
    assert!(exported.jsonl.contains("\"tombstoned\":true"));
    assert!(!exported.jsonl.contains("notes.md"), "tombstoned row must scrub payload summary");
    store.verify_chain().expect("hash chain remains valid after tombstone");

    // R6: rebuild_projections deterministically restores wiped projection tables.
    drop(store);
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("DELETE FROM ledger_grants; DELETE FROM ledger_tombstones;")
            .unwrap();
    }
    let mut store2 = LedgerStore::open(&root).unwrap();
    store2.rebuild_projections().unwrap();
    assert!(store2.get_grant_by_id("grant-mig-1").unwrap().is_some());
    let exported2 = store2.export_jsonl(Some("proj-v1")).unwrap();
    assert!(exported2.jsonl.contains("\"tombstoned\":true"));

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn b05_200_sequential_full_sync_commits_within_25ms_p95_and_b10_10k_under_50mb() {
    // B-05: 200 sequential single-event transactions under PRAGMA synchronous=FULL + WAL.
    let root_b05 = unique_dir("b05");
    let mut store_b05 = LedgerStore::open(&root_b05).expect("open b05");
    let mut latencies_ms = Vec::with_capacity(200);
    for idx in 0..200_u64 {
        let payload = format!(r#"{{"seq_hint":{idx},"msg":"b05 durable fsync measurement"}}"#);
        let t0 = Instant::now();
        store_b05
            .append_event(
                "bench.fsync",
                "proj-b05",
                format!("sub-{idx}"),
                "desktop_host",
                payload,
                10_000 + idx,
            )
            .expect("append b05");
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        latencies_ms.push(elapsed_ms);
    }
    latencies_ms.sort_by(|a, b| a.total_cmp(b));
    let p50 = latencies_ms[latencies_ms.len() / 2];
    let p95_idx = ((latencies_ms.len() as f64) * 0.95).ceil() as usize - 1;
    let p95 = latencies_ms[p95_idx.min(latencies_ms.len() - 1)];
    let max = *latencies_ms.last().unwrap();
    println!("[B-05] n=200 p50_ms={p50:.3} p95_ms={p95:.3} max_ms={max:.3}");
    assert!(
        p95 <= 25.0,
        "B-05 synchronous=FULL p95 {p95:.3}ms exceeded 25.0ms SLA"
    );
    drop(store_b05);
    let _ = std::fs::remove_dir_all(&root_b05);

    // B10: 10,000 events storage budget < 50 MiB.
    let root_b10 = unique_dir("b10");
    let mut store_b10 = LedgerStore::open(&root_b10).expect("open b10");
    let subjects: Vec<String> = (0..10_000).map(|i| format!("op-b10-{i:05}")).collect();
    let payloads: Vec<String> = (0..10_000)
        .map(|i| format!(r#"{{"op":{i},"target":"apps/server/src/file_{i:05}.ts"}}"#))
        .collect();
    for chunk_start in (0..10_000).step_by(500) {
        let chunk_end = (chunk_start + 500).min(10_000);
        let batch = (chunk_start..chunk_end).map(|i| {
            (
                "audit.b10",
                "proj-b10",
                subjects[i].as_str(),
                "desktop_host",
                payloads[i].as_str(),
                20_000 + i as u64,
            )
        });
        store_b10.append_batch_events(batch).expect("batch append");
    }
    store_b10.verify_chain().expect("10k chain intact");
    store_b10.checkpoint_wal().expect("checkpoint wal");
    let mut total_bytes = 0_u64;
    for suffix in ["", "-wal", "-shm"] {
        let p = root_b10.join(format!("{LEDGER_DB_FILE_NAME}{suffix}"));
        if let Ok(meta) = std::fs::metadata(&p) {
            total_bytes += meta.len();
        }
    }
    println!("[B10] events=10000 bytes={total_bytes}");
    assert!(
        total_bytes < 50 * 1024 * 1024,
        "B10 ledger size {total_bytes} bytes exceeded 50 MiB budget"
    );
    drop(store_b10);
    let _ = std::fs::remove_dir_all(&root_b10);
}
