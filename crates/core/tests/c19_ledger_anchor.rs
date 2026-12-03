#![forbid(unsafe_code)]

//! C-19 (`LED-03`, `LED-04`, `LED-05`, `T10b`) & C-14 (`core.inbox_snapshot`) integration suite.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::Connection;
use zain_contracts::{
    CoreInboxSnapshotRequestPayload, EffectDispatchRequestPayload, EffectProposeRequestPayload,
    FencingEpoch, LedgerAnchorRequestPayload, LedgerVerifyRequestPayload, ProtocolVersion,
};
use zain_core::{
    LEDGER_ANCHOR_NOTE_REF, LEDGER_DB_FILE_NAME, LEDGER_ENVELOPE_VERSION, LedgerEnvelope,
    LedgerStore, anchor_ledger, build_core_inbox_snapshot, dispatch_effect, envelope_hash,
    genesis_prev_hash, payload_digest, propose_effect, verify_ledger_with_anchors,
    verify_ledger_with_anchors_internal,
};

static NEXT_DIR: AtomicU64 = AtomicU64::new(1);

fn temp_dir(label: &str) -> PathBuf {
    let id = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("zain-c19-{label}-{}-{id}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn sha256_hex_str(s: &str) -> String {
    payload_digest(s.as_bytes())
}

fn init_git_repo_with_ssh_key(base_dir: &Path, signer_email: &str) -> (PathBuf, PathBuf, PathBuf) {
    let repo_dir = base_dir.join("repo");
    let keys_dir = base_dir.join("keys");
    std::fs::create_dir_all(repo_dir.join(".github")).expect("create repo/.github");
    std::fs::create_dir_all(&keys_dir).expect("create keys dir");

    let key_path = keys_dir.join("founder_ed25519");
    let keygen_out = Command::new("ssh-keygen")
        .args([
            "-q",
            "-t",
            "ed25519",
            "-N",
            "",
            "-C",
            signer_email,
            "-f",
        ])
        .arg(&key_path)
        .output()
        .expect("spawn ssh-keygen");
    assert!(
        keygen_out.status.success(),
        "ssh-keygen failed: {}",
        String::from_utf8_lossy(&keygen_out.stderr)
    );

    let pub_key = std::fs::read_to_string(keys_dir.join("founder_ed25519.pub"))
        .expect("read generated pubkey")
        .trim()
        .to_string();
    let allowed_signers = repo_dir.join(".github").join("allowed_signers");
    std::fs::write(
        &allowed_signers,
        format!("{signer_email} namespaces=\"git\" {pub_key}\n"),
    )
    .expect("write allowed_signers");

    assert!(
        Command::new("git")
            .args(["-C"])
            .arg(&repo_dir)
            .args(["init", "-q"])
            .status()
            .expect("git init")
            .success()
    );
    assert!(
        Command::new("git")
            .args(["-C"])
            .arg(&repo_dir)
            .args(["config", "user.name", "Zain Founder"])
            .status()
            .expect("git config user.name")
            .success()
    );
    assert!(
        Command::new("git")
            .args(["-C"])
            .arg(&repo_dir)
            .args(["config", "user.email", signer_email])
            .status()
            .expect("git config user.email")
            .success()
    );
    std::fs::write(repo_dir.join("README.md"), "anchor test\n").expect("write README");
    assert!(
        Command::new("git")
            .args(["-C"])
            .arg(&repo_dir)
            .args(["add", "."])
            .status()
            .expect("git add")
            .success()
    );
    assert!(
        Command::new("git")
            .args(["-C"])
            .arg(&repo_dir)
            .args(["commit", "-q", "-m", "init"])
            .status()
            .expect("git commit")
            .success()
    );

    (repo_dir, key_path, allowed_signers)
}

fn recompute_chain_after_seq1_rewrite(db_path: &Path, rewritten_payload_json: &str) {
    let conn = Connection::open(db_path).expect("open raw ledger db");
    let new_digest = payload_digest(rewritten_payload_json.as_bytes());
    conn.execute(
        "UPDATE ledger_events SET payload_json = ?1, payload_digest = ?2 WHERE seq = 1",
        rusqlite::params![rewritten_payload_json, new_digest],
    )
    .expect("mutate seq 1 payload");

    let mut rows_data = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT seq, v, ts, kind, project_id, subject_id, principal, payload_digest FROM ledger_events ORDER BY seq ASC",
            )
            .expect("prepare seq scan");
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)? as u64,
                    row.get::<_, i64>(1)? as u32,
                    row.get::<_, i64>(2)? as u64,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                ))
            })
            .expect("query seqs");
        for r in rows {
            rows_data.push(r.expect("row"));
        }
    }

    let mut prev_hash = genesis_prev_hash();
    for (seq, v, ts, kind, project_id, subject_id, principal, p_digest) in rows_data {
        let hash = envelope_hash(&LedgerEnvelope {
            v,
            seq,
            ts,
            kind,
            project_id,
            subject_id,
            principal,
            payload_digest: p_digest,
            prev_hash: prev_hash.clone(),
        })
        .expect("recompute hash");
        assert_eq!(v, LEDGER_ENVELOPE_VERSION);
        conn.execute(
            "UPDATE ledger_events SET prev_hash = ?1, hash = ?2 WHERE seq = ?3",
            rusqlite::params![prev_hash, hash, seq as i64],
        )
        .expect("update recomputed hash");
        prev_hash = hash;
    }
}

#[test]
fn led03_led04_led05_and_t10b_anchor_coverage_prefix_rewrite_and_unanchored_truncation() {
    let base = temp_dir("anchors");
    let data_root = base.join("core-data");
    let (repo_dir, key_path, allowed_signers) =
        init_git_repo_with_ssh_key(&base, "founder@zain.test");

    let mut store = LedgerStore::open(&data_root).expect("open ledger");

    // 1. Before any events or anchors -> UNANCHORED.
    store
        .append_event("audit.one", "proj-1", "sub-1", "desktop_host", r#"{"n":1}"#, 1_000)
        .expect("append 1");
    store
        .append_event("audit.two", "proj-1", "sub-2", "desktop_host", r#"{"n":2}"#, 1_001)
        .expect("append 2");

    let unanchored = verify_ledger_with_anchors(
        &store,
        &LedgerVerifyRequestPayload {
            repo_path: Some(repo_dir.to_string_lossy().into_owned()),
            allowed_signers_path: Some(allowed_signers.to_string_lossy().into_owned()),
        },
        Some(&data_root),
    )
    .expect("verify unanchored");
    assert!(unanchored.valid);
    assert_eq!(unanchored.anchor_status, "UNANCHORED");
    assert_eq!(unanchored.anchored_through_seq, 0);
    assert_eq!(unanchored.unanchored_start_seq, Some(1));
    assert_eq!(unanchored.unanchored_end_seq, Some(2));
    assert_eq!(unanchored.unanchored_event_count, 2);
    assert!(!unanchored.unanchored_chain_tamper_detectable);

    // 2. Anchor at seq=2 -> ANCHORED_COMPLETE + git note attached.
    let anchored = anchor_ledger(
        &mut store,
        &LedgerAnchorRequestPayload {
            repo_path: repo_dir.to_string_lossy().into_owned(),
            signing_key_path: key_path.to_string_lossy().into_owned(),
            signer_identity: "founder@zain.test".to_string(),
            allowed_signers_path: None,
            attach_git_note: Some(true),
        },
        Some(&data_root),
    )
    .expect("anchor seq 2");
    assert_eq!(anchored.tag_name, "zain-ledger-anchor/seq-2");
    assert_eq!(anchored.note_ref.as_deref(), Some(LEDGER_ANCHOR_NOTE_REF));
    assert_eq!(anchored.head_seq, 2);

    let note_out = Command::new("git")
        .args(["-C"])
        .arg(&repo_dir)
        .args(["notes", "--ref", LEDGER_ANCHOR_NOTE_REF, "show", "HEAD"])
        .output()
        .expect("read git note");
    assert!(note_out.status.success(), "git note must exist");
    assert!(String::from_utf8_lossy(&note_out.stdout).contains(&anchored.head_hash));

    let complete = verify_ledger_with_anchors(
        &store,
        &LedgerVerifyRequestPayload::default(),
        Some(&data_root),
    )
    .expect("verify complete");
    assert!(complete.valid);
    assert_eq!(complete.anchor_status, "ANCHORED_COMPLETE");
    assert_eq!(complete.anchored_through_seq, 2);
    assert_eq!(complete.unanchored_event_count, 0);
    assert_eq!(complete.unanchored_start_seq, None);
    assert!(complete.unanchored_chain_tamper_detectable);

    // 3. LED-03 + LED-05: Append unanchored suffix (seq 3, 4), then truncate seq 4.
    store
        .append_event("audit.three", "proj-1", "sub-3", "desktop_host", r#"{"n":3}"#, 1_002)
        .expect("append 3");
    store
        .append_event("audit.four", "proj-1", "sub-4", "desktop_host", r#"{"n":4}"#, 1_003)
        .expect("append 4");
    store.checkpoint_wal().expect("checkpoint");

    let partial = verify_ledger_with_anchors(
        &store,
        &LedgerVerifyRequestPayload::default(),
        Some(&data_root),
    )
    .expect("verify partial");
    assert!(partial.valid);
    assert_eq!(partial.anchor_status, "ANCHORED_PARTIAL");
    assert_eq!(partial.anchored_through_seq, 2);
    assert_eq!(partial.unanchored_start_seq, Some(3));
    assert_eq!(partial.unanchored_end_seq, Some(4));
    assert_eq!(partial.unanchored_event_count, 2);
    assert!(!partial.unanchored_chain_tamper_detectable);
    assert!(
        partial
            .integrity_notice
            .contains("not detectable by the chain"),
        "expected LED-03 notice, got {}",
        partial.integrity_notice
    );

    drop(store);
    {
        let conn = Connection::open(data_root.join(LEDGER_DB_FILE_NAME)).expect("open raw");
        conn.execute("DELETE FROM ledger_events WHERE seq = 4", [])
            .expect("truncate unanchored suffix seq 4");
    }
    let reopened = LedgerStore::open(&data_root).expect("unanchored truncation leaves chain valid");
    let post_trunc = verify_ledger_with_anchors(
        &reopened,
        &LedgerVerifyRequestPayload::default(),
        Some(&data_root),
    )
    .expect("verify post truncation");
    assert!(post_trunc.valid);
    assert_eq!(post_trunc.anchor_status, "ANCHORED_PARTIAL");
    assert_eq!(post_trunc.unanchored_start_seq, Some(3));
    assert_eq!(post_trunc.unanchored_end_seq, Some(3));
    assert_eq!(post_trunc.unanchored_event_count, 1);
    assert!(!post_trunc.unanchored_chain_tamper_detectable);
    assert!(
        post_trunc
            .integrity_notice
            .contains("not detectable by the chain")
    );
    drop(reopened);

    // 4. LED-04 + T10b: Rewrite anchored seq 1 AND recompute valid chain hashes through seq 3.
    recompute_chain_after_seq1_rewrite(
        &data_root.join(LEDGER_DB_FILE_NAME),
        r#"{"n":999,"tampered":true}"#,
    );
    let rewritten_store =
        LedgerStore::open(&data_root).expect("recomputed chain passes internal verify_chain!");
    let diverged = verify_ledger_with_anchors(
        &rewritten_store,
        &LedgerVerifyRequestPayload::default(),
        Some(&data_root),
    )
    .expect("verify rewritten");
    assert!(!diverged.valid);
    assert_eq!(diverged.anchor_status, "DIVERGED_PREFIX_REWRITTEN");

    // LED-04 negative mutation control: skipping anchor comparison misses the prefix rewrite!
    let mutant = verify_ledger_with_anchors_internal(
        &rewritten_store,
        &LedgerVerifyRequestPayload::default(),
        Some(&data_root),
        false,
    )
    .expect("mutant verify");
    assert!(
        mutant.valid,
        "LED-04 mutation control: skipping anchor comparison must falsely pass"
    );

    // 5. Truncation BELOW anchor (delete seq 2 & 3 leaving head_seq=1 < anchor_seq=2).
    drop(rewritten_store);
    {
        let conn = Connection::open(data_root.join(LEDGER_DB_FILE_NAME)).expect("open raw");
        conn.execute("DELETE FROM ledger_events WHERE seq >= 2", [])
            .expect("truncate below anchor");
    }
    let truncated_below_store = LedgerStore::open(&data_root).expect("open truncated");
    let trunc_below = verify_ledger_with_anchors(
        &truncated_below_store,
        &LedgerVerifyRequestPayload::default(),
        Some(&data_root),
    )
    .expect("verify truncated below");
    assert!(!trunc_below.valid);
    assert_eq!(trunc_below.anchor_status, "DIVERGED_TRUNCATED_BELOW_ANCHOR");

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn forged_anchor_tag_and_hostile_git_config_fail_closed() {
    let base = temp_dir("forged");
    let data_root = base.join("core-data");
    let (repo_dir, key_path, allowed_signers) =
        init_git_repo_with_ssh_key(&base, "founder@zain.test");

    // Plant hostile git config overrides inside the repo to verify hardened git flags ignore them.
    assert!(
        Command::new("git")
            .args(["-C"])
            .arg(&repo_dir)
            .args(["config", "gpg.ssh.program", "nonexistent-attacker-binary"])
            .status()
            .expect("plant hostile gpg.ssh.program")
            .success()
    );
    assert!(
        Command::new("git")
            .args(["-C"])
            .arg(&repo_dir)
            .args(["config", "core.fsmonitor", "nonexistent-fsmonitor"])
            .status()
            .expect("plant hostile fsmonitor")
            .success()
    );

    let mut store = LedgerStore::open(&data_root).expect("open ledger");
    let (seq1, _h1) = store
        .append_event("audit.one", "proj-1", "sub-1", "desktop_host", r#"{"n":1}"#, 1_000)
        .expect("append 1");
    assert_eq!(seq1, 1);

    let anchored = anchor_ledger(
        &mut store,
        &LedgerAnchorRequestPayload {
            repo_path: repo_dir.to_string_lossy().into_owned(),
            signing_key_path: key_path.to_string_lossy().into_owned(),
            signer_identity: "founder@zain.test".to_string(),
            allowed_signers_path: Some(allowed_signers.to_string_lossy().into_owned()),
            attach_git_note: Some(false),
        },
        Some(&data_root),
    )
    .expect("hardened git ignores hostile repo gpg.ssh.program & fsmonitor");
    assert_eq!(anchored.tag_name, "zain-ledger-anchor/seq-1");

    // Forge an unsigned / wrong-signed anchor tag in the repo -> ANCHOR_SIGNATURE_INVALID!
    let attacker_key = base.join("keys").join("attacker_ed25519");
    assert!(
        Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-C", "evil@attacker", "-f"])
            .arg(&attacker_key)
            .status()
            .expect("gen attacker key")
            .success()
    );
    // Attacker uses standard ssh-keygen (not the planted broken config) to create a rogue-key signed tag.
    assert!(
        Command::new("git")
            .args(["-C"])
            .arg(&repo_dir)
            .args([
                "-c",
                "gpg.format=ssh",
                "-c",
                &format!("gpg.ssh.program={}", if cfg!(windows) { "ssh-keygen.exe" } else { "ssh-keygen" }),
                "-c",
                "user.name=Evil",
                "-c",
                "user.email=evil@attacker",
                "-c",
                &format!("user.signingkey={}", attacker_key.display()),
                "tag",
                "-s",
                "zain-ledger-anchor/seq-99",
                "-m",
                &format!(
                    "{{\"anchor_v\":1,\"head_hash\":\"{}\",\"head_seq\":99,\"ts\":9999}}",
                    "a".repeat(64)
                ),
            ])
            .status()
            .expect("create forged tag")
            .success()
    );

    let verify_forged = verify_ledger_with_anchors(
        &store,
        &LedgerVerifyRequestPayload::default(),
        Some(&data_root),
    )
    .expect("verify detects forged tag");
    assert!(!verify_forged.valid);
    assert_eq!(verify_forged.anchor_status, "ANCHOR_SIGNATURE_INVALID");
    assert!(
        verify_forged
            .invalid_anchor_tags
            .contains(&"zain-ledger-anchor/seq-99".to_string())
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn core_inbox_snapshot_projects_pending_unknown_expired_and_trust_indicator() {
    let base = temp_dir("inbox");
    let data_root = base.join("core-data");
    let (repo_dir, key_path, _) = init_git_repo_with_ssh_key(&base, "founder@zain.test");
    let mut store = LedgerStore::open(&data_root).expect("open ledger");
    let epoch = FencingEpoch::new(1);

    // 1. Pending manual approval (with future TTL)
    let pending = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "proj-inbox".to_string(),
            logical_operation_id: "op-pending-1".to_string(),
            effect_class: "shell.exec".to_string(),
            exact_target: "echo hi".to_string(),
            input_digest: sha256_hex_str("echo hi"),
            mission_id: Some("mission-1".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("manual".to_string()),
            ttl_ms: Some(60_000),
            ..Default::default()
        },
        "desktop_host",
        Some(&data_root),
    )
    .expect("propose pending");
    assert_eq!(pending.decision, "REQUIRE_APPROVAL");

    // 2. Expired pending proposal (1 ms TTL, then sleep 20 ms to expire)
    let expired = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "proj-inbox".to_string(),
            logical_operation_id: "op-expired-1".to_string(),
            effect_class: "fs.write".to_string(),
            exact_target: "stale.txt".to_string(),
            input_digest: sha256_hex_str("stale.txt"),
            mission_id: Some("mission-1".to_string()),
            mediation: Some("MEDIATED".to_string()),
            permission_mode: Some("manual".to_string()),
            ttl_ms: Some(1),
            ..Default::default()
        },
        "desktop_host",
        Some(&data_root),
    )
    .expect("propose expired");
    assert_eq!(expired.decision, "REQUIRE_APPROVAL");
    std::thread::sleep(std::time::Duration::from_millis(25));

    // 3. Dispatched without report -> OPEN_DISPATCH unknown outcome
    let allow_prop = propose_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectProposeRequestPayload {
            project_id: "proj-inbox".to_string(),
            logical_operation_id: "op-open-1".to_string(),
            effect_class: "shell.exec".to_string(),
            exact_target: "npm test".to_string(),
            input_digest: sha256_hex_str("npm test"),
            mission_id: Some("mission-2".to_string()),
            mediation: Some("MEDIATED".to_string()),
            explicit_decision: Some("ALLOW".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&data_root),
    )
    .expect("propose open");
    dispatch_effect(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &EffectDispatchRequestPayload {
            project_id: "proj-inbox".to_string(),
            grant_id: allow_prop.grant_id,
            execution_identity: "worker-1".to_string(),
            ..Default::default()
        },
        "desktop_host",
        Some(&data_root),
    )
    .expect("dispatch open");

    anchor_ledger(
        &mut store,
        &LedgerAnchorRequestPayload {
            repo_path: repo_dir.to_string_lossy().into_owned(),
            signing_key_path: key_path.to_string_lossy().into_owned(),
            signer_identity: "founder@zain.test".to_string(),
            allowed_signers_path: None,
            attach_git_note: Some(true),
        },
        Some(&data_root),
    )
    .expect("anchor");

    let snap = build_core_inbox_snapshot(
        &mut store,
        ProtocolVersion::V2,
        epoch,
        &CoreInboxSnapshotRequestPayload {
            project_id: Some("proj-inbox".to_string()),
            ..Default::default()
        },
        "desktop_host",
        Some(&data_root),
    )
    .expect("build snapshot");

    assert_eq!(snap.pending_approvals.len(), 1);
    assert_eq!(
        snap.pending_approvals[0].proposal_id,
        pending.proposal_id.expect("pending proposal_id")
    );
    assert_eq!(snap.pending_approvals[0].ledger_hash.len(), 64);

    assert_eq!(snap.unknown_outcomes.len(), 1);
    assert_eq!(snap.unknown_outcomes[0].outcome_state, "OPEN_DISPATCH");
    assert_eq!(snap.unknown_outcomes[0].replay_class, "NEVER");
    assert_eq!(snap.unknown_outcomes[0].ledger_hash.len(), 64);

    assert_eq!(snap.expired_items.len(), 1);
    assert_eq!(
        snap.expired_items[0].item_id,
        expired.proposal_id.expect("expired proposal_id")
    );
    assert_eq!(snap.expired_items[0].ledger_hash.len(), 64);

    assert!(!snap.trust_indicator.enrolled);
    assert_eq!(snap.trust_indicator.active_level, "UNENROLLED");
    assert_eq!(
        snap.trust_indicator.ledger_integrity.anchor_status,
        "ANCHORED_COMPLETE"
    );

    let _ = std::fs::remove_dir_all(&base);
}
