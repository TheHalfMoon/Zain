#![forbid(unsafe_code)]

//! C-25 (`--process-host`) and H-08 (`--fs-gate`) safe CLI/JSON-RPC dispatchers.
//!
//! Keeps all OS handle manipulation behind `fs_gate` and `process_host` while
//! exposing concurrent JSONL stdio RPC (non-blocking `wait`, parent-PID watchdog,
//! fail-closed stream overflow).

use std::collections::BTreeMap;
use std::io::{BufRead as _, Read as _, Write as _};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use zain_contracts::{decode_chunk_base64, encode_chunk_base64};

use crate::fs_gate::{
    DiskQuotaOverride, FileObjectId, FsGateError, FsGateRoot, FsGateWriteReceipt,
    check_path_disk_reserve,
};
use crate::process_host::{
    JobContainedChild, ProcessHostError, ProcessIdentity, ProcessWaitHandle, QuiescenceStatus,
    SpawnContainedOptions, attest_quiescence, classify_escape_risk, spawn_parent_death_watchdog,
};

const MAX_BUFFERED_STREAM_BYTES: usize = 16 * 1024 * 1024;
const PIPE_DRAIN_WAIT_MS: u64 = 250;

fn object_id_to_json(id: FileObjectId) -> Value {
    json!({
        "volume_serial": id.volume_serial.to_string(),
        "file_id": id.file_id.to_string(),
        "link_count": id.link_count,
    })
}

fn receipt_to_json(receipt: FsGateWriteReceipt) -> Value {
    json!({
        "preimage_object_id": receipt.preimage_object_id.map(object_id_to_json),
        "staged_object_id": object_id_to_json(receipt.staged_object_id),
        "post_object_id": object_id_to_json(receipt.post_object_id),
    })
}

fn parse_u64_flexible(value: &Value) -> Result<u64, String> {
    if let Some(n) = value.as_u64() {
        return Ok(n);
    }
    if let Some(s) = value.as_str() {
        return s
            .parse::<u64>()
            .map_err(|err| format!("invalid u64 string `{s}`: {err}"));
    }
    Err("expected integer or numeric string for u64".to_string())
}

fn parse_u128_flexible(value: &Value) -> Result<u128, String> {
    if let Some(n) = value.as_u64() {
        return Ok(u128::from(n));
    }
    if let Some(s) = value.as_str() {
        return s
            .parse::<u128>()
            .map_err(|err| format!("invalid u128 string `{s}`: {err}"));
    }
    Err("expected integer or numeric string for u128".to_string())
}

fn parse_object_id(value: Option<&Value>) -> Result<Option<FileObjectId>, String> {
    let Some(val) = value else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let obj = val
        .as_object()
        .ok_or_else(|| "expected object for file object id".to_string())?;
    let volume_serial = parse_u64_flexible(
        obj.get("volume_serial")
            .ok_or_else(|| "missing `volume_serial`".to_string())?,
    )?;
    let file_id = parse_u128_flexible(
        obj.get("file_id")
            .ok_or_else(|| "missing `file_id`".to_string())?,
    )?;
    let link_count = obj
        .get("link_count")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(1);
    Ok(Some(FileObjectId {
        volume_serial,
        file_id,
        link_count,
    }))
}

fn fs_gate_error_code(err: &FsGateError) -> &'static str {
    match err {
        FsGateError::InvalidPath(_) => "invalid_path",
        FsGateError::InvalidName(_) => "invalid_name",
        FsGateError::ReparsePointRejected(_) => "reparse_point_rejected",
        FsGateError::CloudSyncedPlaceholderRejected { .. } => "cloud_reparse_rejected",
        FsGateError::CrossVolumeRejected { .. } => "cross_volume_rejected",
        FsGateError::CaseSensitiveDirectoryNotAllowed(_) => "case_sensitive_directory_not_allowed",
        FsGateError::HardlinkRejected { .. } => "hardlink_rejected",
        FsGateError::NotFound(_) => "not_found",
        FsGateError::AlreadyExists(_) => "already_exists",
        FsGateError::NotAFile(_) => "not_a_file",
        FsGateError::NotADirectory(_) => "not_a_directory",
        FsGateError::EscapedRoot(_) => "escaped_root",
        FsGateError::TargetChangedBeforeReplace(_) => "target_changed_before_replace",
        FsGateError::DiskReserveExhausted { .. } => "disk_reserve_exhausted",
        FsGateError::Io(_) => "io_error",
    }
}

fn required_str<'a>(
    map: &'a serde_json::Map<String, Value>,
    key: &str,
) -> Result<&'a str, (&'static str, String)> {
    map.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ("invalid_request", format!("missing string field `{key}`")))
}

fn execute_fs_gate_op(root: &FsGateRoot, req: &Value) -> Result<Value, (&'static str, String)> {
    let map = req.as_object().ok_or_else(|| {
        (
            "invalid_request",
            "request must be a JSON object".to_string(),
        )
    })?;
    let op = required_str(map, "op")?;
    match op {
        "stat" => {
            let path = required_str(map, "path")?;
            let id = root
                .stat_object(path)
                .map_err(|e| (fs_gate_error_code(&e), e.to_string()))?;
            Ok(json!({
                "ok": true,
                "exists": id.is_some(),
                "object_id": id.map(object_id_to_json),
            }))
        }
        "stat_metadata" => {
            let path = required_str(map, "path")?;
            let meta = root
                .stat_metadata(path)
                .map_err(|e| (fs_gate_error_code(&e), e.to_string()))?;
            Ok(match meta {
                Some(m) => json!({
                    "ok": true,
                    "exists": true,
                    "object_id": object_id_to_json(m.object_id),
                    "is_dir": m.is_dir,
                    "is_file": m.is_file,
                    "size_bytes": m.size_bytes,
                    "modified_epoch_ms": m.modified_epoch_ms,
                }),
                None => json!({
                    "ok": true,
                    "exists": false,
                    "object_id": Value::Null,
                }),
            })
        }
        "create_directory" => {
            let path = required_str(map, "path")?;
            let id = root
                .create_directory(path)
                .map_err(|e| (fs_gate_error_code(&e), e.to_string()))?;
            Ok(json!({
                "ok": true,
                "object_id": object_id_to_json(id),
            }))
        }
        "list_directory" => {
            let path = required_str(map, "path")?;
            let entries = root
                .list_directory(path)
                .map_err(|e| (fs_gate_error_code(&e), e.to_string()))?;
            let json_entries: Vec<Value> = entries
                .into_iter()
                .map(|entry| {
                    json!({
                        "name": entry.name,
                        "is_dir": entry.is_dir,
                        "is_file": entry.is_file,
                        "is_reparse_point": entry.is_reparse_point,
                        "size_bytes": entry.size_bytes,
                    })
                })
                .collect();
            Ok(json!({
                "ok": true,
                "entries": json_entries,
            }))
        }
        "batch_read" => {
            let paths = map
                .get("paths")
                .and_then(Value::as_array)
                .ok_or_else(|| ("invalid_request", "missing array field `paths`".to_string()))?;
            let reject_hardlinks = map
                .get("reject_hardlinks")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let mut results = Vec::with_capacity(paths.len());
            for item in paths {
                let rel_path = item
                    .as_str()
                    .ok_or_else(|| ("invalid_request", "each `paths` element must be a string".to_string()))?;
                match root.read_bytes(rel_path, reject_hardlinks) {
                    Ok((bytes, id)) => {
                        results.push(json!({
                            "path": rel_path,
                            "ok": true,
                            "content_base64": encode_chunk_base64(&bytes),
                            "object_id": object_id_to_json(id),
                        }));
                    }
                    Err(err) => {
                        results.push(json!({
                            "path": rel_path,
                            "ok": false,
                            "code": fs_gate_error_code(&err),
                            "error": err.to_string(),
                        }));
                    }
                }
            }
            Ok(json!({
                "ok": true,
                "results": results,
            }))
        }
        "read" => {
            let path = required_str(map, "path")?;
            let reject_hardlinks = map
                .get("reject_hardlinks")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let (bytes, id) = root
                .read_bytes(path, reject_hardlinks)
                .map_err(|e| (fs_gate_error_code(&e), e.to_string()))?;
            Ok(json!({
                "ok": true,
                "content_base64": encode_chunk_base64(&bytes),
                "object_id": object_id_to_json(id),
            }))
        }
        "write_atomic" => {
            let path = required_str(map, "path")?;
            let content_b64 = required_str(map, "content_base64")?;
            let bytes = decode_chunk_base64(content_b64)
                .map_err(|e| ("invalid_base64", format!("invalid `content_base64`: {e:?}")))?;
            let expected_preimage = parse_object_id(map.get("expected_preimage"))
                .map_err(|msg| ("invalid_request", msg))?;
            let receipt = root
                .write_atomic(path, &bytes, expected_preimage)
                .map_err(|e| (fs_gate_error_code(&e), e.to_string()))?;
            Ok(json!({
                "ok": true,
                "receipt": receipt_to_json(receipt),
            }))
        }
        "write_in_place_checked" => {
            let path = required_str(map, "path")?;
            let content_b64 = required_str(map, "content_base64")?;
            let bytes = decode_chunk_base64(content_b64)
                .map_err(|e| ("invalid_base64", format!("invalid `content_base64`: {e:?}")))?;
            let id = root
                .write_in_place_checked(path, &bytes)
                .map_err(|e| (fs_gate_error_code(&e), e.to_string()))?;
            Ok(json!({
                "ok": true,
                "object_id": object_id_to_json(id),
            }))
        }
        "rename" => {
            let from_path = required_str(map, "from_path")?;
            let to_path = required_str(map, "to_path")?;
            let replace_existing = map
                .get("replace_existing")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let id = root
                .rename_within_root(from_path, to_path, replace_existing)
                .map_err(|e| (fs_gate_error_code(&e), e.to_string()))?;
            Ok(json!({
                "ok": true,
                "object_id": object_id_to_json(id),
            }))
        }
        "delete" => {
            let path = required_str(map, "path")?;
            let expected_preimage = parse_object_id(map.get("expected_preimage"))
                .map_err(|msg| ("invalid_request", msg))?;
            root.delete_file(path, expected_preimage)
                .map_err(|e| (fs_gate_error_code(&e), e.to_string()))?;
            Ok(json!({ "ok": true }))
        }
        "check_disk_reserve" => {
            if map.contains_key("quota_override") {
                return Err((
                    "invalid_request",
                    "privileged fs-gate options must be passed via CLI flags, not stdin JSON"
                        .to_string(),
                ));
            }
            let write_bytes = match map.get("write_bytes") {
                Some(val) => parse_u64_flexible(val).map_err(|msg| ("invalid_request", msg))?,
                None => 0,
            };
            let status = root
                .check_disk_reserve(write_bytes)
                .map_err(|e| (fs_gate_error_code(&e), e.to_string()))?;
            Ok(json!({
                "ok": true,
                "available_bytes": status.available_bytes,
                "total_bytes": status.total_bytes,
                "required_reserve_bytes": status.required_reserve_bytes,
            }))
        }
        other => Err(("unknown_op", format!("unsupported fs-gate op `{other}`"))),
    }
}

/// Run one H-08 `fs-gate` request from stdin against `root` and print JSON output.
pub fn run_fs_gate(root_path: PathBuf) -> ExitCode {
    run_fs_gate_with_options(root_path, false, None)
}

pub fn run_fs_gate_cli(args: &[String]) -> ExitCode {
    let Some(first) = args.first() else {
        let _ = writeln!(
            std::io::stderr(),
            "{}",
            json!({"ok": false, "code": "invalid_args", "error": "usage: zain-core --fs-gate <root> [--allow-cloud-reparse] [--quota-available-bytes <u64> --quota-total-bytes <u64>] | check-disk-reserve --root <path>"})
        );
        return ExitCode::from(2);
    };

    if first == "check-disk-reserve" {
        let mut root_path: Option<PathBuf> = None;
        let mut write_bytes: u64 = 0;
        let mut quota_avail: Option<u64> = None;
        let mut quota_total: Option<u64> = None;
        let mut idx = 1usize;
        while idx < args.len() {
            match args[idx].as_str() {
                "--root" => {
                    idx += 1;
                    let Some(val) = args.get(idx) else {
                        let _ = writeln!(
                            std::io::stderr(),
                            "{}",
                            json!({"ok": false, "code": "invalid_args", "error": "missing path after --root"})
                        );
                        return ExitCode::from(2);
                    };
                    root_path = Some(PathBuf::from(val));
                }
                "--write-bytes" => {
                    idx += 1;
                    let Some(raw) = args.get(idx) else {
                        let _ = writeln!(
                            std::io::stderr(),
                            "{}",
                            json!({"ok": false, "code": "invalid_args", "error": "missing integer after --write-bytes"})
                        );
                        return ExitCode::from(2);
                    };
                    match raw.parse::<u64>() {
                        Ok(v) => write_bytes = v,
                        Err(err) => {
                            let _ = writeln!(
                                std::io::stderr(),
                                "{}",
                                json!({"ok": false, "code": "invalid_args", "error": format!("invalid --write-bytes `{raw}`: {err}")})
                            );
                            return ExitCode::from(2);
                        }
                    }
                }
                "--quota-available-bytes" => {
                    idx += 1;
                    let Some(raw) = args.get(idx) else {
                        let _ = writeln!(
                            std::io::stderr(),
                            "{}",
                            json!({"ok": false, "code": "invalid_args", "error": "missing integer after --quota-available-bytes"})
                        );
                        return ExitCode::from(2);
                    };
                    match raw.parse::<u64>() {
                        Ok(v) => quota_avail = Some(v),
                        Err(err) => {
                            let _ = writeln!(
                                std::io::stderr(),
                                "{}",
                                json!({"ok": false, "code": "invalid_args", "error": format!("invalid --quota-available-bytes `{raw}`: {err}")})
                            );
                            return ExitCode::from(2);
                        }
                    }
                }
                "--quota-total-bytes" => {
                    idx += 1;
                    let Some(raw) = args.get(idx) else {
                        let _ = writeln!(
                            std::io::stderr(),
                            "{}",
                            json!({"ok": false, "code": "invalid_args", "error": "missing integer after --quota-total-bytes"})
                        );
                        return ExitCode::from(2);
                    };
                    match raw.parse::<u64>() {
                        Ok(v) => quota_total = Some(v),
                        Err(err) => {
                            let _ = writeln!(
                                std::io::stderr(),
                                "{}",
                                json!({"ok": false, "code": "invalid_args", "error": format!("invalid --quota-total-bytes `{raw}`: {err}")})
                            );
                            return ExitCode::from(2);
                        }
                    }
                }
                other => {
                    let _ = writeln!(
                        std::io::stderr(),
                        "{}",
                        json!({"ok": false, "code": "invalid_args", "error": format!("unknown check-disk-reserve flag `{other}`")})
                    );
                    return ExitCode::from(2);
                }
            }
            idx += 1;
        }
        let Some(root) = root_path else {
            let _ = writeln!(
                std::io::stderr(),
                "{}",
                json!({"ok": false, "code": "invalid_args", "error": "check-disk-reserve requires --root <path>"})
            );
            return ExitCode::from(2);
        };
        let quota_override = match (quota_avail, quota_total) {
            (Some(available_bytes), Some(total_bytes)) => Some(DiskQuotaOverride {
                available_bytes,
                total_bytes,
            }),
            (None, None) => None,
            _ => {
                let _ = writeln!(
                    std::io::stderr(),
                    "{}",
                    json!({"ok": false, "code": "invalid_args", "error": "--quota-available-bytes and --quota-total-bytes must be provided together"})
                );
                return ExitCode::from(2);
            }
        };
        return match check_path_disk_reserve(&root, write_bytes, quota_override, false) {
            Ok(status) => {
                let _ = writeln!(
                    std::io::stdout(),
                    "{}",
                    json!({
                        "ok": true,
                        "available_bytes": status.available_bytes,
                        "total_bytes": status.total_bytes,
                        "required_reserve_bytes": status.required_reserve_bytes,
                    })
                );
                let _ = std::io::stdout().flush();
                ExitCode::SUCCESS
            }
            Err(err) => {
                let _ = writeln!(
                    std::io::stderr(),
                    "{}",
                    json!({"ok": false, "code": fs_gate_error_code(&err), "error": err.to_string()})
                );
                let _ = std::io::stderr().flush();
                ExitCode::from(1)
            }
        };
    }

    let root_path = PathBuf::from(first);
    let (allow_cloud_reparse, quota_override, _) = match parse_fs_gate_flags(&args[1..], false) {
        Ok(parsed) => parsed,
        Err(code) => return code,
    };
    run_fs_gate_with_options(root_path, allow_cloud_reparse, quota_override)
}

fn parse_fs_gate_flags(
    args: &[String],
    allow_parent_pid: bool,
) -> Result<(bool, Option<DiskQuotaOverride>, Option<u32>), ExitCode> {
    let mut allow_cloud_reparse = false;
    let mut quota_avail: Option<u64> = None;
    let mut quota_total: Option<u64> = None;
    let mut parent_pid: Option<u32> = None;
    let mut idx = 0usize;
    while idx < args.len() {
        match args[idx].as_str() {
            "--allow-cloud-reparse" => {
                allow_cloud_reparse = true;
            }
            "--quota-available-bytes" => {
                idx += 1;
                let Some(raw) = args.get(idx) else {
                    let _ = writeln!(
                        std::io::stderr(),
                        "{}",
                        json!({"ok": false, "code": "invalid_args", "error": "missing integer after --quota-available-bytes"})
                    );
                    return Err(ExitCode::from(2));
                };
                match raw.parse::<u64>() {
                    Ok(v) => quota_avail = Some(v),
                    Err(err) => {
                        let _ = writeln!(
                            std::io::stderr(),
                            "{}",
                            json!({"ok": false, "code": "invalid_args", "error": format!("invalid --quota-available-bytes `{raw}`: {err}")})
                        );
                        return Err(ExitCode::from(2));
                    }
                }
            }
            "--quota-total-bytes" => {
                idx += 1;
                let Some(raw) = args.get(idx) else {
                    let _ = writeln!(
                        std::io::stderr(),
                        "{}",
                        json!({"ok": false, "code": "invalid_args", "error": "missing integer after --quota-total-bytes"})
                    );
                    return Err(ExitCode::from(2));
                };
                match raw.parse::<u64>() {
                    Ok(v) => quota_total = Some(v),
                    Err(err) => {
                        let _ = writeln!(
                            std::io::stderr(),
                            "{}",
                            json!({"ok": false, "code": "invalid_args", "error": format!("invalid --quota-total-bytes `{raw}`: {err}")})
                        );
                        return Err(ExitCode::from(2));
                    }
                }
            }
            "--parent-pid" if allow_parent_pid => {
                idx += 1;
                let Some(raw) = args.get(idx) else {
                    let _ = writeln!(
                        std::io::stderr(),
                        "{}",
                        json!({"ok": false, "code": "invalid_args", "error": "missing integer after --parent-pid"})
                    );
                    return Err(ExitCode::from(2));
                };
                match raw.parse::<u32>() {
                    Ok(pid) if pid > 0 => parent_pid = Some(pid),
                    _ => {
                        let _ = writeln!(
                            std::io::stderr(),
                            "{}",
                            json!({"ok": false, "code": "invalid_args", "error": format!("invalid --parent-pid value `{raw}`")})
                        );
                        return Err(ExitCode::from(2));
                    }
                }
            }
            other => {
                let _ = writeln!(
                    std::io::stderr(),
                    "{}",
                    json!({"ok": false, "code": "invalid_args", "error": format!("unknown --fs-gate flag `{other}`")})
                );
                return Err(ExitCode::from(2));
            }
        }
        idx += 1;
    }
    let quota_override = match (quota_avail, quota_total) {
        (Some(available_bytes), Some(total_bytes)) => Some(DiskQuotaOverride {
            available_bytes,
            total_bytes,
        }),
        (None, None) => None,
        _ => {
            let _ = writeln!(
                std::io::stderr(),
                "{}",
                json!({"ok": false, "code": "invalid_args", "error": "--quota-available-bytes and --quota-total-bytes must be provided together"})
            );
            return Err(ExitCode::from(2));
        }
    };
    Ok((allow_cloud_reparse, quota_override, parent_pid))
}

/// Persistent JSONL H-08 `fs-gate` worker (`--fs-gate-serve`). Privileged options come only from CLI flags.
pub fn run_fs_gate_serve_cli(args: &[String]) -> ExitCode {
    let (allow_cloud_reparse, quota_override, parent_pid) =
        match parse_fs_gate_flags(args, true) {
            Ok(parsed) => parsed,
            Err(code) => return code,
        };
    if let Some(ppid) = parent_pid
        && let Err(err) = spawn_parent_death_watchdog(
            ppid,
            Box::new(|| {
                std::process::exit(1);
            }),
        )
    {
        let _ = writeln!(
            std::io::stderr(),
            "{}",
            json!({"ok": false, "code": process_host_error_code(&err), "error": err.to_string()})
        );
        return ExitCode::from(1);
    }

    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = stdout.lock();

    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp: Value = match serde_json::from_str::<Value>(trimmed) {
            Err(err) => {
                json!({"ok": false, "code": "invalid_json", "error": err.to_string()})
            }
            Ok(req) => {
                if req.get("allow_cloud_reparse").is_some() || req.get("quota_override").is_some() {
                    json!({
                        "ok": false,
                        "code": "invalid_request",
                        "error": "privileged fs-gate options must be passed via CLI flags, not stdin JSON"
                    })
                } else {
                    match req.get("root").and_then(Value::as_str) {
                        None => json!({
                            "ok": false,
                            "code": "invalid_request",
                            "error": "missing string field `root`"
                        }),
                        Some(root_str) => {
                            let root_path = PathBuf::from(root_str);
                            match FsGateRoot::open_with_options(
                                &root_path,
                                allow_cloud_reparse,
                                quota_override,
                            ) {
                                Err(err) => json!({
                                    "ok": false,
                                    "code": fs_gate_error_code(&err),
                                    "error": err.to_string()
                                }),
                                Ok(gate) => match execute_fs_gate_op(&gate, &req) {
                                    Ok(payload) => payload,
                                    Err((code, error)) => json!({
                                        "ok": false,
                                        "code": code,
                                        "error": error
                                    }),
                                },
                            }
                        }
                    }
                }
            }
        };
        if writeln!(out, "{resp}").is_err() || out.flush().is_err() {
            break;
        }
    }
    ExitCode::SUCCESS
}

fn run_fs_gate_with_options(
    root_path: PathBuf,
    allow_cloud_reparse: bool,
    quota_override: Option<DiskQuotaOverride>,
) -> ExitCode {
    let mut input = String::new();
    if let Err(err) = std::io::stdin().read_to_string(&mut input) {
        let _ = writeln!(
            std::io::stderr(),
            "{}",
            json!({"ok": false, "code": "stdin_read_error", "error": err.to_string()})
        );
        return ExitCode::from(1);
    }
    let req: Value = match serde_json::from_str(&input) {
        Ok(val) => val,
        Err(err) => {
            let _ = writeln!(
                std::io::stderr(),
                "{}",
                json!({"ok": false, "code": "invalid_json", "error": err.to_string()})
            );
            return ExitCode::from(2);
        }
    };
    if req.get("allow_cloud_reparse").is_some() || req.get("quota_override").is_some() {
        let _ = writeln!(
            std::io::stderr(),
            "{}",
            json!({
                "ok": false,
                "code": "invalid_request",
                "error": "privileged fs-gate options must be passed via CLI flags, not stdin JSON"
            })
        );
        return ExitCode::from(1);
    }
    let gate = match FsGateRoot::open_with_options(&root_path, allow_cloud_reparse, quota_override) {
        Ok(root) => root,
        Err(err) => {
            let _ = writeln!(
                std::io::stderr(),
                "{}",
                json!({"ok": false, "code": fs_gate_error_code(&err), "error": err.to_string()})
            );
            return ExitCode::from(1);
        }
    };
    match execute_fs_gate_op(&gate, &req) {
        Ok(payload) => {
            let _ = writeln!(std::io::stdout(), "{payload}");
            let _ = std::io::stdout().flush();
            ExitCode::SUCCESS
        }
        Err((code, error)) => {
            let _ = writeln!(
                std::io::stderr(),
                "{}",
                json!({"ok": false, "code": code, "error": error})
            );
            let _ = std::io::stderr().flush();
            ExitCode::from(1)
        }
    }
}

#[derive(Clone)]
struct StreamState {
    buf: Arc<Mutex<Vec<u8>>>,
    eof: Arc<AtomicBool>,
    overflowed: Arc<AtomicBool>,
}

impl StreamState {
    fn new() -> Self {
        Self {
            buf: Arc::new(Mutex::new(Vec::new())),
            eof: Arc::new(AtomicBool::new(false)),
            overflowed: Arc::new(AtomicBool::new(false)),
        }
    }

    fn drain(&self) -> Result<(Vec<u8>, bool), ()> {
        if self.overflowed.load(Ordering::Acquire) {
            return Err(());
        }
        let bytes = self
            .buf
            .lock()
            .map(|mut guard| std::mem::take(&mut *guard))
            .unwrap_or_default();
        Ok((bytes, self.eof.load(Ordering::Acquire)))
    }
}

struct ManagedChild {
    child: Option<JobContainedChild>,
    wait_handle: ProcessWaitHandle,
    identity: ProcessIdentity,
    stdin_writer: Option<std::fs::File>,
    stdout_state: StreamState,
    stderr_state: StreamState,
    stdout_thread: Option<JoinHandle<()>>,
    stderr_thread: Option<JoinHandle<()>>,
}

impl Drop for ManagedChild {
    fn drop(&mut self) {
        self.stdin_writer.take();
        if let Some(child) = self.child.as_ref() {
            let _ = child.terminate_tree();
        }
        // Drop JobContainedChild (closes job + ConPTY) before joining pipe readers so ConPTY reaches EOF.
        drop(self.child.take());
        if let Some(handle) = self.stdout_thread.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.stderr_thread.take() {
            let _ = handle.join();
        }
    }
}

fn spawn_pipe_pump(
    reader: Option<std::fs::File>,
    state: StreamState,
    stdout_sink: Option<(Arc<Mutex<std::io::Stdout>>, u64, &'static str)>,
) -> Option<JoinHandle<()>> {
    let Some(mut file) = reader else {
        state.eof.store(true, Ordering::Release);
        return None;
    };
    Some(thread::spawn(move || {
        let mut chunk = vec![0u8; 256 * 1024];
        loop {
            match file.read(&mut chunk) {
                Ok(0) | Err(_) => {
                    state.eof.store(true, Ordering::Release);
                    if let Some((sink, handle_id, stream_name)) = &stdout_sink {
                        emit_json_line(
                            sink,
                            &json!({
                                "event": format!("{stream_name}_eof"),
                                "handle_id": handle_id,
                            }),
                        );
                    }
                    break;
                }
                Ok(n) => {
                    if let Some((sink, handle_id, stream_name)) = &stdout_sink {
                        emit_json_line(
                            sink,
                            &json!({
                                "event": stream_name,
                                "handle_id": handle_id,
                                "data_base64": encode_chunk_base64(&chunk[..n]),
                            }),
                        );
                    } else if let Ok(mut guard) = state.buf.lock() {
                        if guard.len().saturating_add(n) > MAX_BUFFERED_STREAM_BYTES {
                            // Fail closed rather than silently corrupting buffered payloads (`P2 #6`).
                            state.overflowed.store(true, Ordering::Release);
                            guard.clear();
                        } else if !state.overflowed.load(Ordering::Acquire) {
                            guard.extend_from_slice(&chunk[..n]);
                        }
                    }
                }
            }
        }
    }))
}

fn emit_json_line(sink: &Arc<Mutex<std::io::Stdout>>, payload: &Value) {
    if let Ok(mut buf) = serde_json::to_vec(payload) {
        buf.push(b'\n');
        if let Ok(mut out) = sink.lock() {
            let _ = out.write_all(&buf);
            let _ = out.flush();
        }
    }
}

fn process_host_error_code(err: &ProcessHostError) -> &'static str {
    match err {
        ProcessHostError::InvalidArgument(_) => "invalid_argument",
        ProcessHostError::NotInJob => "not_in_job",
        ProcessHostError::UnsupportedPlatform => "unsupported_platform",
        ProcessHostError::ProcessCreationFailed(_) => "process_creation_failed",
        ProcessHostError::Io(_) => "io_error",
    }
}

fn with_id(req_id: Option<&Value>, mut obj: Value) -> Value {
    if let (Some(id), Some(map)) = (req_id, obj.as_object_mut()) {
        map.insert("id".to_string(), id.clone());
    }
    obj
}

fn err_resp(req_id: Option<&Value>, code: &str, message: impl Into<String>) -> Value {
    with_id(
        req_id,
        json!({
            "ok": false,
            "code": code,
            "error": message.into(),
        }),
    )
}

fn parse_spawn_options(
    map: &serde_json::Map<String, Value>,
) -> Result<SpawnContainedOptions, String> {
    let program = map
        .get("program")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing string `program`".to_string())?
        .to_string();
    let args = map
        .get("args")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_string)
                        .ok_or_else(|| "every item in `args` must be a string".to_string())
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()?
        .unwrap_or_default();
    let cwd = map.get("cwd").and_then(Value::as_str).map(PathBuf::from);
    let mut env = BTreeMap::new();
    if let Some(env_val) = map.get("env")
        && let Some(env_obj) = env_val.as_object()
    {
        for (k, v) in env_obj {
            if let Some(s) = v.as_str() {
                env.insert(k.clone(), s.to_string());
            }
        }
    }
    Ok(SpawnContainedOptions {
        program,
        args,
        cwd,
        env,
        clear_env: map
            .get("clear_env")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        conpty: map.get("conpty").and_then(Value::as_bool).unwrap_or(false),
        conpty_cols: map
            .get("conpty_cols")
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
            .unwrap_or(120),
        conpty_rows: map
            .get("conpty_rows")
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
            .unwrap_or(30),
    })
}

fn handle_process_host_request(
    line: &str,
    children: &Arc<Mutex<BTreeMap<u64, ManagedChild>>>,
    next_id: &mut u64,
    stdout_sink: &Arc<Mutex<std::io::Stdout>>,
) -> Option<Value> {
    let req: Value = match serde_json::from_str(line) {
        Ok(val) => val,
        Err(err) => return Some(err_resp(None, "invalid_json", err.to_string())),
    };
    let req_id = req.get("id").cloned();
    let Some(map) = req.as_object() else {
        return Some(err_resp(
            req_id.as_ref(),
            "invalid_request",
            "request must be a JSON object",
        ));
    };
    let Some(op) = map.get("op").and_then(Value::as_str) else {
        return Some(err_resp(
            req_id.as_ref(),
            "invalid_request",
            "missing string field `op`",
        ));
    };

    match op {
        "classify_escape" => {
            let program = map.get("program").and_then(Value::as_str).unwrap_or("");
            let args: Vec<String> = map
                .get("args")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let reason = classify_escape_risk(program, &args);
            Some(with_id(
                req_id.as_ref(),
                json!({ "ok": true, "escape_reason": reason }),
            ))
        }
        "spawn" => {
            let opts = match parse_spawn_options(map) {
                Ok(opts) => opts,
                Err(msg) => return Some(err_resp(req_id.as_ref(), "invalid_request", msg)),
            };
            if let Some(reason) = classify_escape_risk(&opts.program, &opts.args) {
                return Some(err_resp(req_id.as_ref(), "escape_channel_rejected", reason));
            }
            let stream_events = map
                .get("stream_events")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut child = match JobContainedChild::spawn(&opts) {
                Ok(c) => c,
                Err(err) => {
                    return Some(err_resp(
                        req_id.as_ref(),
                        process_host_error_code(&err),
                        err.to_string(),
                    ));
                }
            };
            let handle_id = *next_id;
            *next_id += 1;
            let identity = child.identity();
            let wait_handle = child.wait_handle();
            let stdin_writer = child.stdin_writer.take();
            let stdout_state = StreamState::new();
            let stderr_state = StreamState::new();
            let out_sink = stream_events.then(|| (Arc::clone(stdout_sink), handle_id, "stdout"));
            let err_sink = stream_events.then(|| (Arc::clone(stdout_sink), handle_id, "stderr"));
            let stdout_thread =
                spawn_pipe_pump(child.stdout_reader.take(), stdout_state.clone(), out_sink);
            let stderr_thread =
                spawn_pipe_pump(child.stderr_reader.take(), stderr_state.clone(), err_sink);
            if let Ok(mut guard) = children.lock() {
                guard.insert(
                    handle_id,
                    ManagedChild {
                        child: Some(child),
                        wait_handle,
                        identity,
                        stdin_writer,
                        stdout_state,
                        stderr_state,
                        stdout_thread,
                        stderr_thread,
                    },
                );
            }
            Some(with_id(
                req_id.as_ref(),
                json!({
                    "ok": true,
                    "handle_id": handle_id,
                    "pid": identity.pid,
                    "creation_time_100ns": identity.creation_time_100ns.to_string(),
                }),
            ))
        }
        "write_stdin" => {
            let Some(hid) = map.get("handle_id").and_then(Value::as_u64) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing `handle_id`",
                ));
            };
            let Ok(mut guard) = children.lock() else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "internal_error",
                    "children lock poisoned",
                ));
            };
            let Some(entry) = guard.get_mut(&hid) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "unknown_handle",
                    format!("unknown handle_id {hid}"),
                ));
            };
            if let Some(b64) = map.get("data_base64").and_then(Value::as_str) {
                let bytes = match decode_chunk_base64(b64) {
                    Ok(b) => b,
                    Err(e) => {
                        return Some(err_resp(
                            req_id.as_ref(),
                            "invalid_base64",
                            format!("invalid `data_base64`: {e:?}"),
                        ));
                    }
                };
                if let Some(writer) = entry.stdin_writer.as_mut() {
                    if let Err(err) = writer.write_all(&bytes).and_then(|()| writer.flush()) {
                        return Some(err_resp(req_id.as_ref(), "io_error", err.to_string()));
                    }
                } else {
                    return Some(err_resp(
                        req_id.as_ref(),
                        "stdin_closed",
                        "child stdin is already closed",
                    ));
                }
            }
            if map.get("eof").and_then(Value::as_bool).unwrap_or(false) {
                entry.stdin_writer.take();
            }
            Some(with_id(req_id.as_ref(), json!({ "ok": true })))
        }
        "drain_output" => {
            let Some(hid) = map.get("handle_id").and_then(Value::as_u64) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing `handle_id`",
                ));
            };
            let Ok(guard) = children.lock() else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "internal_error",
                    "children lock poisoned",
                ));
            };
            let Some(entry) = guard.get(&hid) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "unknown_handle",
                    format!("unknown handle_id {hid}"),
                ));
            };
            let Ok((out, out_eof)) = entry.stdout_state.drain() else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "stream_buffer_overflow",
                    "stdout buffered stream exceeded limit",
                ));
            };
            let Ok((err, err_eof)) = entry.stderr_state.drain() else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "stream_buffer_overflow",
                    "stderr buffered stream exceeded limit",
                ));
            };
            Some(with_id(
                req_id.as_ref(),
                json!({
                    "ok": true,
                    "stdout_base64": encode_chunk_base64(&out),
                    "stderr_base64": encode_chunk_base64(&err),
                    "stdout_eof": out_eof,
                    "stderr_eof": err_eof,
                }),
            ))
        }
        "wait" => {
            let Some(hid) = map.get("handle_id").and_then(Value::as_u64) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing `handle_id`",
                ));
            };
            let timeout_ms = map
                .get("timeout_ms")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(5_000);
            let snapshot = {
                let Ok(guard) = children.lock() else {
                    return Some(err_resp(
                        req_id.as_ref(),
                        "internal_error",
                        "children lock poisoned",
                    ));
                };
                let Some(entry) = guard.get(&hid) else {
                    return Some(err_resp(
                        req_id.as_ref(),
                        "unknown_handle",
                        format!("unknown handle_id {hid}"),
                    ));
                };
                (
                    entry.wait_handle.clone(),
                    entry.stdout_state.clone(),
                    entry.stderr_state.clone(),
                )
            };
            let children_ref = Arc::clone(children);
            let sink_ref = Arc::clone(stdout_sink);
            // Run blocking OS wait off the stdin RPC loop so `terminate`/`spawn`/EOF respond immediately (`P1 #6`).
            thread::spawn(move || {
                let (wait_handle, stdout_state, stderr_state) = snapshot;
                let exit_code = match wait_handle.wait_timeout(timeout_ms) {
                    Ok(code) => code,
                    Err(err) => {
                        emit_json_line(
                            &sink_ref,
                            &err_resp(
                                req_id.as_ref(),
                                process_host_error_code(&err),
                                err.to_string(),
                            ),
                        );
                        return;
                    }
                };
                if exit_code.is_some() {
                    if let Ok(mut guard) = children_ref.lock()
                        && let Some(entry) = guard.get_mut(&hid)
                    {
                        entry.stdin_writer.take();
                        if let Some(child) = entry.child.as_mut() {
                            child.release_pseudo_console();
                        }
                    }
                    let deadline = Instant::now() + Duration::from_millis(PIPE_DRAIN_WAIT_MS);
                    while Instant::now() < deadline
                        && (!stdout_state.eof.load(Ordering::Acquire)
                            || !stderr_state.eof.load(Ordering::Acquire))
                    {
                        thread::sleep(Duration::from_millis(2));
                    }
                }
                let Ok((out, out_eof)) = stdout_state.drain() else {
                    emit_json_line(
                        &sink_ref,
                        &err_resp(
                            req_id.as_ref(),
                            "stream_buffer_overflow",
                            "stdout buffered stream exceeded limit",
                        ),
                    );
                    return;
                };
                let Ok((err, err_eof)) = stderr_state.drain() else {
                    emit_json_line(
                        &sink_ref,
                        &err_resp(
                            req_id.as_ref(),
                            "stream_buffer_overflow",
                            "stderr buffered stream exceeded limit",
                        ),
                    );
                    return;
                };
                emit_json_line(
                    &sink_ref,
                    &with_id(
                        req_id.as_ref(),
                        json!({
                            "ok": true,
                            "exited": exit_code.is_some(),
                            "exit_code": exit_code,
                            "stdout_base64": encode_chunk_base64(&out),
                            "stderr_base64": encode_chunk_base64(&err),
                            "stdout_eof": out_eof,
                            "stderr_eof": err_eof,
                        }),
                    ),
                );
            });
            None
        }
        "terminate" => {
            let Some(hid) = map.get("handle_id").and_then(Value::as_u64) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing `handle_id`",
                ));
            };
            let Ok(mut guard) = children.lock() else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "internal_error",
                    "children lock poisoned",
                ));
            };
            let Some(entry) = guard.get_mut(&hid) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "unknown_handle",
                    format!("unknown handle_id {hid}"),
                ));
            };
            entry.stdin_writer.take();
            let Some(child) = entry.child.as_ref() else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "unknown_handle",
                    format!("closed handle_id {hid}"),
                ));
            };
            Some(match child.terminate_tree() {
                Ok(()) => with_id(req_id.as_ref(), json!({ "ok": true })),
                Err(err) => err_resp(
                    req_id.as_ref(),
                    process_host_error_code(&err),
                    err.to_string(),
                ),
            })
        }
        "resize_pty" => {
            let Some(hid) = map.get("handle_id").and_then(Value::as_u64) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing `handle_id`",
                ));
            };
            let Some(cols) = map
                .get("cols")
                .and_then(Value::as_u64)
                .and_then(|v| u16::try_from(v).ok())
            else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing u16 `cols`",
                ));
            };
            let Some(rows) = map
                .get("rows")
                .and_then(Value::as_u64)
                .and_then(|v| u16::try_from(v).ok())
            else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing u16 `rows`",
                ));
            };
            let Ok(guard) = children.lock() else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "internal_error",
                    "children lock poisoned",
                ));
            };
            let Some(entry) = guard.get(&hid) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "unknown_handle",
                    format!("unknown handle_id {hid}"),
                ));
            };
            let Some(child) = entry.child.as_ref() else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "unknown_handle",
                    format!("closed handle_id {hid}"),
                ));
            };
            Some(match child.resize_pseudo_console(cols, rows) {
                Ok(()) => with_id(req_id.as_ref(), json!({ "ok": true })),
                Err(err) => err_resp(
                    req_id.as_ref(),
                    process_host_error_code(&err),
                    err.to_string(),
                ),
            })
        }
        "close" => {
            let Some(hid) = map.get("handle_id").and_then(Value::as_u64) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing `handle_id`",
                ));
            };
            let removed_entry = children.lock().ok().and_then(|mut g| g.remove(&hid));
            let removed = removed_entry.is_some();
            drop(removed_entry);
            Some(with_id(
                req_id.as_ref(),
                json!({ "ok": true, "removed": removed }),
            ))
        }
        "attest_quiescence" => {
            let escape_flagged = map
                .get("escape_flagged")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut ids = Vec::new();
            if let Some(arr) = map.get("identities").and_then(Value::as_array) {
                for item in arr {
                    let Some(obj) = item.as_object() else {
                        return Some(err_resp(
                            req_id.as_ref(),
                            "invalid_request",
                            "identity entry must be object",
                        ));
                    };
                    let Some(pid) = obj
                        .get("pid")
                        .and_then(Value::as_u64)
                        .and_then(|v| u32::try_from(v).ok())
                        .filter(|&p| p > 0 && p <= i32::MAX as u32)
                    else {
                        return Some(err_resp(
                            req_id.as_ref(),
                            "invalid_request",
                            "identity missing valid positive PID",
                        ));
                    };
                    let creation_time_100ns = match obj.get("creation_time_100ns") {
                        Some(val) => match parse_u64_flexible(val) {
                            Ok(ct) => ct,
                            Err(msg) => {
                                return Some(err_resp(req_id.as_ref(), "invalid_request", msg));
                            }
                        },
                        None => {
                            return Some(err_resp(
                                req_id.as_ref(),
                                "invalid_request",
                                "identity missing `creation_time_100ns`",
                            ));
                        }
                    };
                    ids.push(ProcessIdentity {
                        pid,
                        creation_time_100ns,
                    });
                }
            }
            if let Some(arr) = map.get("handle_ids").and_then(Value::as_array)
                && let Ok(guard) = children.lock()
            {
                for h in arr {
                    if let Some(hid) = h.as_u64()
                        && let Some(entry) = guard.get(&hid)
                    {
                        ids.push(entry.identity);
                    }
                }
            }
            Some(match attest_quiescence(&ids, escape_flagged) {
                QuiescenceStatus::Terminated => with_id(
                    req_id.as_ref(),
                    json!({ "ok": true, "status": "terminated" }),
                ),
                QuiescenceStatus::Running => {
                    with_id(req_id.as_ref(), json!({ "ok": true, "status": "running" }))
                }
                QuiescenceStatus::UnknownEscape { reason } => with_id(
                    req_id.as_ref(),
                    json!({ "ok": true, "status": "unknown_escape", "reason": reason }),
                ),
                QuiescenceStatus::UnsupportedPlatform => with_id(
                    req_id.as_ref(),
                    json!({ "ok": true, "status": "unsupported_platform" }),
                ),
            })
        }
        "fs_gate_read" => {
            if map.contains_key("allow_cloud_reparse") || map.contains_key("quota_override") {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "privileged fs-gate options cannot be passed via fs_gate_read",
                ));
            }
            let Some(root_str) = map.get("root").and_then(Value::as_str) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing string field `root`",
                ));
            };
            let Some(inner_req) = map.get("request") else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing object field `request`",
                ));
            };
            let Some(inner_obj) = inner_req.as_object() else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "`request` must be a JSON object",
                ));
            };
            if inner_obj.contains_key("allow_cloud_reparse")
                || inner_obj.contains_key("quota_override")
            {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "privileged fs-gate options cannot be passed inside fs_gate_read request",
                ));
            }
            let Some(fs_op) = inner_obj.get("op").and_then(Value::as_str) else {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    "missing string field `request.op`",
                ));
            };
            if !matches!(
                fs_op,
                "stat" | "stat_metadata" | "list_directory" | "read" | "batch_read"
            ) {
                return Some(err_resp(
                    req_id.as_ref(),
                    "invalid_request",
                    format!("fs_gate_read only permits read-only ops, got `{fs_op}`"),
                ));
            }
            let root_path = PathBuf::from(root_str);
            Some(match FsGateRoot::open_with_options(&root_path, false, None) {
                Err(err) => err_resp(
                    req_id.as_ref(),
                    fs_gate_error_code(&err),
                    err.to_string(),
                ),
                Ok(gate) => match execute_fs_gate_op(&gate, inner_req) {
                    Ok(payload) => with_id(req_id.as_ref(), payload),
                    Err((code, error)) => err_resp(req_id.as_ref(), code, error),
                },
            })
        }
        other => Some(err_resp(
            req_id.as_ref(),
            "unknown_op",
            format!("unsupported process-host op `{other}`"),
        )),
    }
}

/// Run C-25 `ProcessHost` JSONL stdio daemon. All contained children die on stdin EOF or parent exit.
pub fn run_process_host(parent_pid: Option<u32>) -> ExitCode {
    let stdin = std::io::stdin();
    let stdout_sink = Arc::new(Mutex::new(std::io::stdout()));
    let children: Arc<Mutex<BTreeMap<u64, ManagedChild>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let mut next_id: u64 = 1;

    if let Some(ppid) = parent_pid {
        let watchdog_children = Arc::clone(&children);
        if let Err(err) = spawn_parent_death_watchdog(
            ppid,
            Box::new(move || {
                if let Ok(mut guard) = watchdog_children.lock() {
                    guard.clear();
                }
                std::process::exit(1);
            }),
        ) {
            let _ = writeln!(
                std::io::stderr(),
                "{}",
                json!({"ok": false, "code": process_host_error_code(&err), "error": err.to_string()})
            );
            return ExitCode::from(1);
        }
    }

    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(resp) =
            handle_process_host_request(trimmed, &children, &mut next_id, &stdout_sink)
        {
            emit_json_line(&stdout_sink, &resp);
        }
    }

    if let Ok(mut guard) = children.lock() {
        guard.clear();
    }
    ExitCode::SUCCESS
}
