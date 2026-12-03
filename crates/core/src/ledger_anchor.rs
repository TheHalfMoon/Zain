#![forbid(unsafe_code)]

//! C-19 external ledger anchors (`ledger.anchor`, `ledger.verify`) using founder SSH-signed
//! git tags + git notes verified against `allowed_signers` (`17 §5` / `LED-03..05` / `T10b`).

use std::env;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use zain_contracts::{
    LedgerAnchorRequestPayload, LedgerAnchorResponsePayload, LedgerVerifyRequestPayload,
    LedgerVerifyResponsePayload,
};

use crate::effect_engine::EffectError;
use crate::git_topology::{
    QualifiedGitExecutable, discover_system_git, sanitized_git_environment_from,
};
use crate::ledger::{LedgerChainSummary, LedgerStore, StoredLocalAnchor};

pub const LEDGER_ANCHOR_TAG_PREFIX: &str = "zain-ledger-anchor/seq-";
pub const LEDGER_ANCHOR_NOTE_REF: &str = "refs/notes/zain-ledger-anchors";
pub const DEFAULT_ALLOWED_SIGNERS_REL_PATH: &str = ".github/allowed_signers";
const ANCHOR_GIT_TIMEOUT_MS: u64 = 15_000;
const ANCHOR_MAX_OUTPUT_BYTES: usize = 524_288;

#[derive(Debug, Clone, PartialEq, Eq)]
struct VerifiedAnchorRecord {
    tag_name: String,
    head_seq: u64,
    head_hash: String,
    ts_ms: u64,
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn format_git_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if cfg!(windows) {
        // Git `-c` config parsing treats backslashes as escapes; forward slashes are safe on Win32.
        raw.replace('\\', "/")
    } else {
        raw.into_owned()
    }
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn evidence_boundary(
    store: &LedgerStore,
    data_root: Option<&Path>,
) -> Result<PathBuf, EffectError> {
    let root = data_root
        .or_else(|| store.path().parent())
        .ok_or_else(|| EffectError::InvalidInput("cannot resolve Core data root".to_string()))?;
    fs::canonicalize(root)
        .map_err(|e| EffectError::InvalidInput(format!("cannot canonicalize Core data root: {e}")))
}

fn canonicalize_repo_path(
    raw_repo: &str,
    evidence_bound: &Path,
) -> Result<PathBuf, EffectError> {
    let trimmed = raw_repo.trim();
    if trimmed.is_empty() {
        return Err(EffectError::InvalidInput(
            "repo_path must be non-empty".to_string(),
        ));
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(EffectError::InvalidInput(
            "repo_path must be an absolute path".to_string(),
        ));
    }
    let resolved = fs::canonicalize(path)
        .map_err(|e| EffectError::InvalidInput(format!("invalid repo_path `{trimmed}`: {e}")))?;
    if !resolved.is_dir() {
        return Err(EffectError::InvalidInput(format!(
            "repo_path `{}` is not a directory",
            resolved.display()
        )));
    }
    if resolved.starts_with(evidence_bound) {
        return Err(EffectError::InvalidInput(
            "anchor git repository cannot live inside Core data_root".to_string(),
        ));
    }
    Ok(resolved)
}

fn canonicalize_outside_data_root_file(
    raw_path: &str,
    label: &str,
    evidence_bound: &Path,
) -> Result<PathBuf, EffectError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(EffectError::InvalidInput(format!(
            "{label} must be non-empty"
        )));
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(EffectError::InvalidInput(format!(
            "{label} must be an absolute path"
        )));
    }
    let resolved = fs::canonicalize(path)
        .map_err(|e| EffectError::InvalidInput(format!("invalid {label} `{trimmed}`: {e}")))?;
    let meta = fs::metadata(&resolved)
        .map_err(|e| EffectError::InvalidInput(format!("cannot inspect {label}: {e}")))?;
    if !meta.is_file() {
        return Err(EffectError::InvalidInput(format!(
            "{label} `{}` is not a regular file",
            resolved.display()
        )));
    }
    if resolved.starts_with(evidence_bound) {
        return Err(EffectError::InvalidInput(format!(
            "{label} cannot reside inside Core data_root"
        )));
    }
    Ok(resolved)
}

fn discover_system_ssh_keygen(
    opened_project: &Path,
    evidence_root: &Path,
) -> Result<PathBuf, EffectError> {
    let path_var = env::var_os("PATH")
        .ok_or_else(|| EffectError::InvalidInput("PATH unavailable for ssh-keygen lookup".into()))?;
    let exe_name = if cfg!(windows) {
        "ssh-keygen.exe"
    } else {
        "ssh-keygen"
    };
    let project_boundary = fs::canonicalize(opened_project).map_err(|e| {
        EffectError::InvalidInput(format!("cannot canonicalize project root: {e}"))
    })?;
    let evidence_boundary = fs::canonicalize(evidence_root).map_err(|e| {
        EffectError::InvalidInput(format!("cannot canonicalize data root: {e}"))
    })?;

    for dir in env::split_paths(&path_var) {
        if !dir.is_absolute() {
            return Err(EffectError::InvalidInput(
                "refusing non-absolute PATH entry during ssh-keygen lookup".to_string(),
            ));
        }
        let candidate = dir.join(exe_name);
        let Ok(_) = fs::symlink_metadata(&candidate) else {
            continue;
        };
        let resolved = fs::canonicalize(&candidate).map_err(|e| {
            EffectError::InvalidInput(format!("cannot resolve ssh-keygen candidate: {e}"))
        })?;
        let meta = fs::metadata(&resolved).map_err(|e| {
            EffectError::InvalidInput(format!("cannot inspect ssh-keygen candidate: {e}"))
        })?;
        if !meta.is_file() || !is_exec(&meta) {
            return Err(EffectError::InvalidInput(
                "ssh-keygen candidate is not an executable file".to_string(),
            ));
        }
        if resolved.starts_with(&project_boundary) || resolved.starts_with(&evidence_boundary) {
            return Err(EffectError::InvalidInput(
                "refusing ssh-keygen candidate inside repo or Core data_root".to_string(),
            ));
        }
        return Ok(resolved);
    }
    Err(EffectError::InvalidInput(
        "system ssh-keygen executable not found on PATH".to_string(),
    ))
}

#[cfg(unix)]
fn is_exec(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt as _;
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn is_exec(_meta: &fs::Metadata) -> bool {
    true
}

fn read_bounded_stream<R: Read + Send + 'static>(mut stream: R) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut out = Vec::new();
        let mut buf = [0_u8; 4096];
        loop {
            match stream.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let take = n.min(ANCHOR_MAX_OUTPUT_BYTES.saturating_sub(out.len()));
                    out.extend_from_slice(&buf[..take]);
                    if out.len() >= ANCHOR_MAX_OUTPUT_BYTES {
                        break;
                    }
                }
            }
        }
        out
    })
}

fn run_hardened_git(
    git: &QualifiedGitExecutable,
    ssh_keygen: &Path,
    repo_path: &Path,
    allowed_signers: Option<&Path>,
    extra_config: &[(&str, String)],
    subcommand_args: &[String],
) -> Result<(ExitStatus, String, String), EffectError> {
    let git_dir = git
        .resolved_path()
        .parent()
        .unwrap_or_else(|| Path::new("."));
    let mut cmd = Command::new(git.resolved_path());
    cmd.current_dir(git_dir);
    cmd.env_clear();
    cmd.envs(sanitized_git_environment_from(env::vars_os()));
    cmd.env("GIT_CONFIG_NOSYSTEM", "1");
    cmd.env(
        "GIT_CONFIG_GLOBAL",
        if cfg!(windows) { "NUL" } else { "/dev/null" },
    );
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    cmd.args(["--no-pager", "--no-optional-locks", "-C"]);
    cmd.arg(repo_path);
    cmd.args(["-c", "core.fsmonitor=false"]);
    cmd.args(["-c", "protocol.allow=never"]);
    cmd.args(["-c", "gpg.format=ssh"]);
    cmd.args(["-c", &format!("gpg.ssh.program={}", format_git_path(ssh_keygen))]);
    if let Some(signers) = allowed_signers {
        cmd.args([
            "-c",
            &format!(
                "gpg.ssh.allowedSignersFile={}",
                format_git_path(signers)
            ),
        ]);
    }
    for (k, v) in extra_config {
        cmd.args(["-c", &format!("{k}={v}")]);
    }
    cmd.args(subcommand_args);

    let mut child = cmd
        .spawn()
        .map_err(|e| EffectError::InvalidInput(format!("failed to spawn git: {e}")))?;
    let stdout_handle = read_bounded_stream(child.stdout.take().expect("stdout piped"));
    let stderr_handle = read_bounded_stream(child.stderr.take().expect("stderr piped"));
    let deadline = Instant::now() + Duration::from_millis(ANCHOR_GIT_TIMEOUT_MS);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(EffectError::InvalidInput(
                        "git ledger anchor command timed out".to_string(),
                    ));
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(EffectError::InvalidInput(format!(
                    "failed polling git process: {e}"
                )));
            }
        }
    };
    let stdout = String::from_utf8_lossy(&stdout_handle.join().unwrap_or_default()).into_owned();
    let stderr = String::from_utf8_lossy(&stderr_handle.join().unwrap_or_default()).into_owned();
    Ok((status, stdout, stderr))
}

fn validate_signer_identity(raw: &str) -> Result<String, EffectError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(EffectError::InvalidInput(
            "signer_identity must be non-empty and contain no whitespace or control characters"
                .to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

fn ensure_valid_allowed_signers_file(path: &Path) -> Result<(), EffectError> {
    let bytes = fs::read(path)
        .map_err(|e| EffectError::InvalidInput(format!("cannot read allowed_signers: {e}")))?;
    let content = String::from_utf8(bytes)
        .map_err(|_| EffectError::InvalidInput("allowed_signers must be valid UTF-8".into()))?;
    if !content
        .lines()
        .any(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'))
    {
        return Err(EffectError::InvalidInput(
            "allowed_signers must contain at least one non-empty signer rule".to_string(),
        ));
    }
    Ok(())
}

fn parse_anchor_body_from_tag_object(tag_name: &str, raw_tag_obj: &str) -> Option<VerifiedAnchorRecord> {
    let norm = raw_tag_obj.replace("\r\n", "\n");
    let (_, message_and_sig) = norm.split_once("\n\n")?;
    let body_raw = match message_and_sig.split_once("\n-----BEGIN SSH SIGNATURE-----") {
        Some((msg, _)) => msg.trim(),
        None => return None,
    };
    let val = serde_json::from_str::<serde_json::Value>(body_raw).ok()?;
    let anchor_v = val.get("anchor_v")?.as_u64()?;
    let head_seq = val.get("head_seq")?.as_u64()?;
    let head_hash = val.get("head_hash")?.as_str()?.to_string();
    let ts = val.get("ts")?.as_u64()?;
    if anchor_v != 1 || head_seq == 0 || !is_sha256_hex(&head_hash) {
        return None;
    }
    if tag_name != format!("{LEDGER_ANCHOR_TAG_PREFIX}{head_seq}") {
        return None;
    }
    Some(VerifiedAnchorRecord {
        tag_name: tag_name.to_string(),
        head_seq,
        head_hash,
        ts_ms: ts,
    })
}

pub fn anchor_ledger(
    store: &mut LedgerStore,
    payload: &LedgerAnchorRequestPayload,
    data_root: Option<&Path>,
) -> Result<LedgerAnchorResponsePayload, EffectError> {
    store.checkpoint_wal()?;
    let summary = store.chain_summary()?;
    if !summary.valid || summary.head_seq == 0 {
        return Err(EffectError::InvalidInput(
            "cannot anchor an empty or invalid ledger".to_string(),
        ));
    }

    let evidence_bound = evidence_boundary(store, data_root)?;
    let repo_path = canonicalize_repo_path(&payload.repo_path, &evidence_bound)?;
    let signing_key =
        canonicalize_outside_data_root_file(&payload.signing_key_path, "signing_key_path", &evidence_bound)?;
    let default_signers = repo_path.join(DEFAULT_ALLOWED_SIGNERS_REL_PATH);
    let allowed_signers_raw = payload
        .allowed_signers_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or(default_signers);
    let allowed_signers = canonicalize_outside_data_root_file(
        &allowed_signers_raw.to_string_lossy(),
        "allowed_signers_path",
        &evidence_bound,
    )?;
    ensure_valid_allowed_signers_file(&allowed_signers)?;
    let signer_identity = validate_signer_identity(&payload.signer_identity)?;

    let git = discover_system_git(&repo_path, &evidence_bound)
        .map_err(|e| EffectError::InvalidInput(format!("git discovery failed: {e:?}")))?;
    let ssh_keygen = discover_system_ssh_keygen(&repo_path, &evidence_bound)?;

    let (head_status, _, head_err) = run_hardened_git(
        &git,
        &ssh_keygen,
        &repo_path,
        Some(&allowed_signers),
        &[],
        &["rev-parse".to_string(), "--verify".to_string(), "HEAD".to_string()],
    )?;
    if !head_status.success() {
        return Err(EffectError::InvalidInput(format!(
            "anchor repository must have a valid HEAD commit: {}",
            head_err.trim()
        )));
    }

    let ts_ms = now_millis();
    let tag_name = format!("{LEDGER_ANCHOR_TAG_PREFIX}{}", summary.head_seq);
    let body_json = serde_json::json!({
        "anchor_v": 1_u64,
        "head_hash": summary.head_hash,
        "head_seq": summary.head_seq,
        "ts": ts_ms,
    })
    .to_string();

    let (tag_status, _, tag_err) = run_hardened_git(
        &git,
        &ssh_keygen,
        &repo_path,
        Some(&allowed_signers),
        &[
            ("user.name", "Zain Ledger Anchor".to_string()),
            ("user.email", signer_identity.clone()),
            ("user.signingkey", format_git_path(&signing_key)),
        ],
        &[
            "tag".to_string(),
            "-f".to_string(),
            "-s".to_string(),
            tag_name.clone(),
            "-m".to_string(),
            body_json.clone(),
        ],
    )?;
    if !tag_status.success() {
        return Err(EffectError::InvalidGrant(format!(
            "failed creating SSH-signed ledger anchor tag: {}",
            tag_err.trim()
        )));
    }

    let (verify_status, _, verify_err) = run_hardened_git(
        &git,
        &ssh_keygen,
        &repo_path,
        Some(&allowed_signers),
        &[],
        &[
            "verify-tag".to_string(),
            "--raw".to_string(),
            tag_name.clone(),
        ],
    )?;
    if !verify_status.success() || verify_err.trim().is_empty() {
        let _ = run_hardened_git(
            &git,
            &ssh_keygen,
            &repo_path,
            Some(&allowed_signers),
            &[],
            &["tag".to_string(), "-d".to_string(), tag_name],
        );
        return Err(EffectError::InvalidGrant(format!(
            "created ledger anchor tag failed allowed_signers verification: {}",
            verify_err.trim()
        )));
    }

    let note_ref = if payload.attach_git_note != Some(false) {
        let (note_status, _, note_err) = run_hardened_git(
            &git,
            &ssh_keygen,
            &repo_path,
            Some(&allowed_signers),
            &[
                ("user.name", "Zain Ledger Anchor".to_string()),
                ("user.email", signer_identity.clone()),
            ],
            &[
                "notes".to_string(),
                format!("--ref={LEDGER_ANCHOR_NOTE_REF}"),
                "add".to_string(),
                "-f".to_string(),
                "-m".to_string(),
                body_json,
                "HEAD".to_string(),
            ],
        )?;
        if !note_status.success() {
            let _ = run_hardened_git(
                &git,
                &ssh_keygen,
                &repo_path,
                None,
                &[],
                &["tag".to_string(), "-d".to_string(), tag_name],
            );
            return Err(EffectError::InvalidInput(format!(
                "failed attaching ledger anchor git note: {}",
                note_err.trim()
            )));
        }
        Some(LEDGER_ANCHOR_NOTE_REF.to_string())
    } else {
        None
    };

    store.upsert_local_anchor(&StoredLocalAnchor {
        anchor_seq: summary.head_seq,
        head_hash: summary.head_hash.clone(),
        anchored_at_ms: ts_ms,
        tag_name: tag_name.clone(),
        note_ref: note_ref.clone(),
        repo_path: repo_path.to_string_lossy().into_owned(),
        allowed_signers_path: allowed_signers.to_string_lossy().into_owned(),
    })?;

    Ok(LedgerAnchorResponsePayload {
        tag_name,
        note_ref,
        head_seq: summary.head_seq,
        head_hash: summary.head_hash,
        anchored_at_ms: ts_ms,
        signer_identity,
    })
}

fn unanchored_response(summary: &LedgerChainSummary) -> LedgerVerifyResponsePayload {
    let (start_seq, end_seq, count) = if summary.head_seq > 0 {
        (Some(1), Some(summary.head_seq), summary.head_seq)
    } else {
        (None, None, 0)
    };
    let integrity_notice = if summary.head_seq == 0 {
        "Ledger is empty and unanchored; no events recorded yet.".to_string()
    } else {
        format!(
            "No external ledger anchor configured; all events (1..{head}) are unanchored and truncation or rewrite+rehash is undetectable by the local chain.",
            head = summary.head_seq
        )
    };
    LedgerVerifyResponsePayload {
        valid: summary.valid,
        event_count: summary.event_count,
        head_seq: summary.head_seq,
        head_hash: summary.head_hash.clone(),
        anchor_status: "UNANCHORED".to_string(),
        anchored_through_seq: 0,
        anchored_head_hash: None,
        anchored_at_ms: None,
        anchored_tag: None,
        unanchored_start_seq: start_seq,
        unanchored_end_seq: end_seq,
        unanchored_event_count: count,
        unanchored_chain_tamper_detectable: false,
        integrity_notice,
        invalid_anchor_tags: Vec::new(),
    }
}

pub fn verify_ledger_with_anchors(
    store: &LedgerStore,
    payload: &LedgerVerifyRequestPayload,
    data_root: Option<&Path>,
) -> Result<LedgerVerifyResponsePayload, EffectError> {
    verify_ledger_with_anchors_internal(store, payload, data_root, true)
}

/// Internal entry point enabling negative-control testing (`LED-04` / `T10b`).
/// `enforce_anchor_comparison = false` is NEVER exposed on IPC or wire protocol.
pub fn verify_ledger_with_anchors_internal(
    store: &LedgerStore,
    payload: &LedgerVerifyRequestPayload,
    data_root: Option<&Path>,
    enforce_anchor_comparison: bool,
) -> Result<LedgerVerifyResponsePayload, EffectError> {
    let summary = store.chain_summary()?;
    let local_hint = store.latest_local_anchor()?;
    let explicit_repo = payload
        .repo_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let explicit_signers = payload
        .allowed_signers_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (raw_repo, raw_signers) = match (explicit_repo, local_hint.as_ref()) {
        (Some(repo), hint_opt) => (
            repo.to_string(),
            explicit_signers
                .map(str::to_string)
                .or_else(|| {
                    hint_opt
                        .filter(|h| h.repo_path == repo)
                        .map(|h| h.allowed_signers_path.clone())
                })
                .unwrap_or_else(|| {
                    Path::new(repo)
                        .join(DEFAULT_ALLOWED_SIGNERS_REL_PATH)
                        .to_string_lossy()
                        .into_owned()
                }),
        ),
        (None, Some(hint)) => (
            hint.repo_path.clone(),
            explicit_signers
                .map(str::to_string)
                .unwrap_or_else(|| hint.allowed_signers_path.clone()),
        ),
        (None, None) => {
            if let Some(signers_only) = explicit_signers {
                return Err(EffectError::InvalidInput(format!(
                    "allowed_signers_path `{signers_only}` supplied without repo_path"
                )));
            }
            return Ok(unanchored_response(&summary));
        }
    };

    let evidence_bound = evidence_boundary(store, data_root)?;
    let repo_path = canonicalize_repo_path(&raw_repo, &evidence_bound)?;
    let git = discover_system_git(&repo_path, &evidence_bound)
        .map_err(|e| EffectError::InvalidInput(format!("git discovery failed: {e:?}")))?;
    let ssh_keygen = discover_system_ssh_keygen(&repo_path, &evidence_bound)?;

    let (list_status, list_stdout, list_stderr) = run_hardened_git(
        &git,
        &ssh_keygen,
        &repo_path,
        None,
        &[],
        &[
            "for-each-ref".to_string(),
            "--format=%(refname:strip=2)".to_string(),
            format!("refs/tags/{LEDGER_ANCHOR_TAG_PREFIX}*"),
        ],
    )?;
    if !list_status.success() {
        return Err(EffectError::InvalidInput(format!(
            "failed enumerating ledger anchor tags: {}",
            list_stderr.trim()
        )));
    }

    let tag_names: Vec<String> = list_stdout
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();

    let allowed_signers = match canonicalize_outside_data_root_file(
        &raw_signers,
        "allowed_signers_path",
        &evidence_bound,
    ) {
        Ok(p) => {
            ensure_valid_allowed_signers_file(&p)?;
            p
        }
        Err(err) => {
            if local_hint.is_some() || explicit_signers.is_some() || !tag_names.is_empty() {
                return Ok(LedgerVerifyResponsePayload {
                    valid: false,
                    event_count: summary.event_count,
                    head_seq: summary.head_seq,
                    head_hash: summary.head_hash,
                    anchor_status: "ANCHOR_SIGNATURE_INVALID".to_string(),
                    anchored_through_seq: 0,
                    anchored_head_hash: None,
                    anchored_at_ms: None,
                    anchored_tag: None,
                    unanchored_start_seq: if summary.head_seq > 0 { Some(1) } else { None },
                    unanchored_end_seq: if summary.head_seq > 0 {
                        Some(summary.head_seq)
                    } else {
                        None
                    },
                    unanchored_event_count: summary.head_seq,
                    unanchored_chain_tamper_detectable: false,
                    integrity_notice: format!(
                        "External anchor trust store missing or invalid ({err}); fail closed."
                    ),
                    invalid_anchor_tags: if tag_names.is_empty() {
                        vec!["<allowed_signers_missing>".to_string()]
                    } else {
                        tag_names
                    },
                });
            }
            return Ok(unanchored_response(&summary));
        }
    };

    if tag_names.is_empty() {
        if let Some(hint) = local_hint {
            return Ok(LedgerVerifyResponsePayload {
                valid: false,
                event_count: summary.event_count,
                head_seq: summary.head_seq,
                head_hash: summary.head_hash,
                anchor_status: "ANCHOR_SIGNATURE_INVALID".to_string(),
                anchored_through_seq: 0,
                anchored_head_hash: None,
                anchored_at_ms: None,
                anchored_tag: None,
                unanchored_start_seq: if summary.head_seq > 0 { Some(1) } else { None },
                unanchored_end_seq: if summary.head_seq > 0 {
                    Some(summary.head_seq)
                } else {
                    None
                },
                unanchored_event_count: summary.head_seq,
                unanchored_chain_tamper_detectable: false,
                integrity_notice: format!(
                    "Expected external anchor tag `{}` is missing from repository; fail closed.",
                    hint.tag_name
                ),
                invalid_anchor_tags: vec![hint.tag_name],
            });
        }
        return Ok(unanchored_response(&summary));
    }

    let mut verified_anchors = Vec::new();
    let mut invalid_anchor_tags = Vec::new();

    for tag_name in &tag_names {
        let (verify_status, _, verify_err) = run_hardened_git(
            &git,
            &ssh_keygen,
            &repo_path,
            Some(&allowed_signers),
            &[],
            &["verify-tag".to_string(), "--raw".to_string(), tag_name.clone()],
        )?;
        if !verify_status.success() || verify_err.trim().is_empty() {
            invalid_anchor_tags.push(tag_name.clone());
            continue;
        }
        let (cat_status, cat_stdout, _) = run_hardened_git(
            &git,
            &ssh_keygen,
            &repo_path,
            Some(&allowed_signers),
            &[],
            &["cat-file".to_string(), "tag".to_string(), tag_name.clone()],
        )?;
        if !cat_status.success() {
            invalid_anchor_tags.push(tag_name.clone());
            continue;
        }
        match parse_anchor_body_from_tag_object(tag_name, &cat_stdout) {
            Some(parsed) => verified_anchors.push(parsed),
            None => invalid_anchor_tags.push(tag_name.clone()),
        }
    }

    verified_anchors.sort_by_key(|a| a.head_seq);
    let latest = verified_anchors.last().cloned();

    let mut diverged_prefix = false;
    let mut truncated_below = false;
    let mut divergence_detail: Option<String> = None;

    if enforce_anchor_comparison {
        for anchor in &verified_anchors {
            if summary.head_seq < anchor.head_seq {
                truncated_below = true;
                divergence_detail = Some(format!(
                    "Ledger truncated below verified anchor `{}` (anchor head_seq={}, local head_seq={}).",
                    anchor.tag_name, anchor.head_seq, summary.head_seq
                ));
                break;
            }
            match store.get_event_record_by_seq(anchor.head_seq)? {
                Some((_, _, actual_hash)) if actual_hash == anchor.head_hash => {}
                Some((_, _, actual_hash)) => {
                    diverged_prefix = true;
                    divergence_detail = Some(format!(
                        "Anchored prefix diverged at seq {} (`{}` expects hash {}, local ledger has {}). Prefix rewrite detected.",
                        anchor.head_seq, anchor.tag_name, anchor.head_hash, actual_hash
                    ));
                    break;
                }
                None => {
                    diverged_prefix = true;
                    divergence_detail = Some(format!(
                        "Anchored seq {} (`{}`) is missing from local ledger.",
                        anchor.head_seq, anchor.tag_name
                    ));
                    break;
                }
            }
        }
    }

    let anchored_through_seq = latest.as_ref().map(|a| a.head_seq).unwrap_or(0);
    let (unanchored_start_seq, unanchored_end_seq, unanchored_event_count) =
        if summary.head_seq > anchored_through_seq {
            (
                Some(anchored_through_seq + 1),
                Some(summary.head_seq),
                summary.head_seq - anchored_through_seq,
            )
        } else {
            (None, None, 0)
        };

    let anchor_status = if !invalid_anchor_tags.is_empty() {
        "ANCHOR_SIGNATURE_INVALID".to_string()
    } else if truncated_below {
        "DIVERGED_TRUNCATED_BELOW_ANCHOR".to_string()
    } else if diverged_prefix {
        "DIVERGED_PREFIX_REWRITTEN".to_string()
    } else if anchored_through_seq == 0 {
        "UNANCHORED".to_string()
    } else if unanchored_event_count == 0 {
        "ANCHORED_COMPLETE".to_string()
    } else {
        "ANCHORED_PARTIAL".to_string()
    };

    let valid = summary.valid
        && invalid_anchor_tags.is_empty()
        && !truncated_below
        && !diverged_prefix;
    let unanchored_chain_tamper_detectable =
        valid && anchored_through_seq > 0 && unanchored_event_count == 0;

    let integrity_notice = if !invalid_anchor_tags.is_empty() {
        format!(
            "Rejected unverified or forged anchor tag(s): {}.",
            invalid_anchor_tags.join(", ")
        )
    } else if let Some(detail) = divergence_detail {
        detail
    } else if let (Some(anchor), Some(start), Some(end)) =
        (&latest, unanchored_start_seq, unanchored_end_seq)
    {
        format!(
            "Anchored through seq {anchored} ({tag}). Unanchored interval seq {start}..{end} ({unanchored_event_count} events) is protected only by the local chain; truncation or rewrite+rehash after seq {anchored} is not detectable by the chain.",
            anchored = anchor.head_seq,
            tag = anchor.tag_name,
        )
    } else if let Some(anchor) = &latest {
        format!(
            "Ledger verified and completely anchored through head seq {} ({}). Unanchored interval: none.",
            anchor.head_seq, anchor.tag_name
        )
    } else {
        unanchored_response(&summary).integrity_notice
    };

    Ok(LedgerVerifyResponsePayload {
        valid,
        event_count: summary.event_count,
        head_seq: summary.head_seq,
        head_hash: summary.head_hash,
        anchor_status,
        anchored_through_seq,
        anchored_head_hash: latest.as_ref().map(|a| a.head_hash.clone()),
        anchored_at_ms: latest.as_ref().map(|a| a.ts_ms),
        anchored_tag: latest.map(|a| a.tag_name),
        unanchored_start_seq,
        unanchored_end_seq,
        unanchored_event_count,
        unanchored_chain_tamper_detectable,
        integrity_notice,
        invalid_anchor_tags,
    })
}
