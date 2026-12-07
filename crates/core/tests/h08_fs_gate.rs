#![forbid(unsafe_code)]

//! H-08 (`19 §3` / `FSG-01..FSG-09`) integration suite against `FsGateRoot` and `zain-core --fs-gate`.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use zain_core::{DiskQuotaOverride, FsGateError, FsGateRoot};

const HEALTHY_TEST_QUOTA: Option<DiskQuotaOverride> = Some(DiskQuotaOverride {
    available_bytes: 50_000_000_000,
    total_bytes: 200_000_000_000,
});

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn temp_dir(label: &str) -> PathBuf {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let base = std::env::temp_dir().join(format!("zain-h08-{label}-{}-{id}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(base.join("root")).expect("create root");
    std::fs::create_dir_all(base.join("outside")).expect("create outside");
    base
}

#[cfg(windows)]
fn make_junction(link: &Path, target: &Path) {
    let status = Command::new("cmd.exe")
        .args([
            "/c",
            "mklink",
            "/J",
            &link.to_string_lossy(),
            &target.to_string_lossy(),
        ])
        .status()
        .expect("run mklink /J");
    assert!(status.success(), "mklink /J must succeed");
}

#[test]
fn fsg01_to_09_object_authority_operations_and_reparse_isolation() {
    let base = temp_dir("ops");
    let root_dir = base.join("root");
    let outside_dir = base.join("outside");
    std::fs::write(outside_dir.join("outside.txt"), b"outside-secret").expect("seed outside");
    #[cfg(windows)]
    make_junction(&root_dir.join("junc"), &outside_dir);
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside_dir, root_dir.join("junc")).expect("symlink");

    let gate =
        FsGateRoot::open_with_options(&root_dir, false, HEALTHY_TEST_QUOTA).expect("open gate");

    // FSG-01..04: read, create/write, rename, delete through junction/reparse point all fail closed.
    assert!(matches!(
        gate.read_bytes("junc/outside.txt", true),
        Err(FsGateError::ReparsePointRejected(_))
    ));
    assert!(matches!(
        gate.write_atomic("junc/new.txt", b"escape", None),
        Err(FsGateError::ReparsePointRejected(_))
    ));
    assert!(!outside_dir.join("new.txt").exists());
    gate.write_atomic("nested/created/good.txt", b"hello-h08", None)
        .expect("create missing parents and write atomically");
    assert!(matches!(
        gate.rename_within_root("nested/created/good.txt", "junc/moved.txt", false),
        Err(FsGateError::ReparsePointRejected(_))
    ));
    assert!(matches!(
        gate.delete_file("junc/outside.txt", None),
        Err(FsGateError::ReparsePointRejected(_))
    ));

    // Read, stat, rename, and delete within root work end-to-end.
    let (data, obj1) = gate
        .read_bytes("nested/created/good.txt", true)
        .expect("read good.txt");
    assert_eq!(data, b"hello-h08");
    let renamed_id = gate
        .rename_within_root(
            "nested/created/good.txt",
            "nested/created/renamed.txt",
            false,
        )
        .expect("rename within root");
    assert_eq!(renamed_id.file_id, obj1.file_id);
    gate.delete_file("nested/created/renamed.txt", Some(renamed_id))
        .expect("delete with matching preimage");
    assert!(
        gate.stat_object("nested/created/renamed.txt")
            .expect("stat deleted")
            .is_none()
    );

    // FSG-05 & FSG-07: hardlink refusal on confidential read & in-place write; invalid names blocked.
    std::fs::hard_link(outside_dir.join("outside.txt"), root_dir.join("hl.txt"))
        .expect("hardlink hl.txt");
    assert!(matches!(
        gate.read_bytes("hl.txt", true),
        Err(FsGateError::HardlinkRejected { link_count: 2 })
    ));
    assert!(matches!(
        gate.write_in_place_checked("hl.txt", b"hijack"),
        Err(FsGateError::HardlinkRejected { link_count: 2 })
    ));
    for bad in [
        "../out.txt",
        "nested/foo.txt:stream",
        "NUL",
        "COM1.txt",
        "trailing. ",
        "dot.",
    ] {
        assert!(
            matches!(
                gate.write_atomic(bad, b"x", None),
                Err(FsGateError::InvalidName(_) | FsGateError::InvalidPath(_))
            ),
            "must reject invalid target `{bad}`"
        );
    }

    // P1 #4: rename_within_root with replace_existing=true must still reject destination junctions!
    gate.write_atomic("nested/src_rep.txt", b"safe-src", None)
        .expect("write rename source");
    #[cfg(windows)]
    {
        let rep_junc = gate
            .rename_within_root("nested/src_rep.txt", "junc", true)
            .expect_err("rename replace_existing=true onto junction must fail closed");
        assert!(matches!(rep_junc, FsGateError::ReparsePointRejected(_)));
    }

    // FSG-07 (8.3 alias + case-sensitive directory when host volume supports them).
    #[cfg(windows)]
    {
        let long_path = root_dir.join("long_filename_alias_target.txt");
        std::fs::write(&long_path, b"long-data").expect("write long filename");
        if let Ok(out) = Command::new("cmd.exe")
            .args([
                "/c",
                &format!("for %I in (\"{}\") do @echo %~snxI", long_path.display()),
            ])
            .output()
            && out.status.success()
        {
            let short_name = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if short_name.contains('~')
                && !short_name.eq_ignore_ascii_case("long_filename_alias_target.txt")
            {
                assert!(matches!(
                    gate.read_bytes(&short_name, true),
                    Err(FsGateError::InvalidName(_))
                ));
                assert!(matches!(
                    gate.rename_within_root("nested/src_rep.txt", &short_name, true),
                    Err(FsGateError::InvalidName(_))
                ));
            }
        }

        let cs_dir = root_dir.join("csdir");
        std::fs::create_dir_all(&cs_dir).expect("create csdir");
        if let Ok(cs_out) = Command::new("fsutil.exe")
            .args([
                "file",
                "setCaseSensitiveInfo",
                &cs_dir.to_string_lossy(),
                "enable",
            ])
            .output()
            && cs_out.status.success()
            && let Ok(query_out) = Command::new("fsutil.exe")
                .args([
                    "file",
                    "queryCaseSensitiveInfo",
                    &cs_dir.to_string_lossy(),
                ])
                .output()
            && query_out.status.success()
            && String::from_utf8_lossy(&query_out.stdout)
                .to_ascii_lowercase()
                .contains("is enabled")
        {
            assert!(matches!(
                gate.write_atomic("csdir/a.txt", b"case-test", None),
                Err(FsGateError::CaseSensitiveDirectoryNotAllowed(_))
            ));
        }
    }

    // FSG-01..04: concurrent background junction-swap race never escapes into outside_dir.
    #[cfg(windows)]
    {
        let swap_slot = root_dir.join("swapslot");
        let outside_race = outside_dir.clone();
        let stop_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_bg = std::sync::Arc::clone(&stop_flag);
        let bg = std::thread::spawn(move || {
            let mut idx = 0usize;
            while !stop_bg.load(Ordering::Relaxed) {
                if idx % 2 == 0 {
                    let _ = Command::new("cmd.exe")
                        .args(["/c", "rmdir", "/Q", &swap_slot.to_string_lossy()])
                        .status();
                    let _ = Command::new("cmd.exe")
                        .args([
                            "/c",
                            "mklink",
                            "/J",
                            &swap_slot.to_string_lossy(),
                            &outside_race.to_string_lossy(),
                        ])
                        .status();
                } else {
                    let _ = Command::new("cmd.exe")
                        .args(["/c", "rmdir", "/Q", &swap_slot.to_string_lossy()])
                        .status();
                    let _ = std::fs::create_dir_all(&swap_slot);
                }
                idx += 1;
            }
        });
        for i in 0..35 {
            let _ = gate.write_atomic("swapslot/probe.txt", format!("iter-{i}").as_bytes(), None);
        }
        stop_flag.store(true, Ordering::Relaxed);
        let _ = bg.join();
        assert!(
            !outside_dir.join("probe.txt").exists(),
            "FSG-01..04: concurrent junction swap must never write outside root"
        );
    }

    drop(gate);
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn zain_core_fs_gate_cli_mode_executes_and_fails_closed() {
    let base = temp_dir("cli");
    let root_dir = base.join("root");
    let outside_dir = base.join("outside");
    #[cfg(windows)]
    make_junction(&root_dir.join("esc"), &outside_dir);
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside_dir, root_dir.join("esc")).expect("symlink");

    let write_req = serde_json::json!({
        "op": "write_atomic",
        "path": "sub/file.txt",
        "content_base64": zain_contracts::encode_chunk_base64(b"via-cli-fs-gate"),
    });
    let mut child = Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .arg("--fs-gate")
        .arg(&root_dir)
        .arg("--quota-available-bytes")
        .arg("50000000000")
        .arg("--quota-total-bytes")
        .arg("200000000000")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn zain-core --fs-gate");
    child
        .stdin
        .as_mut()
        .expect("stdin")
        .write_all(write_req.to_string().as_bytes())
        .expect("write json");
    let output = child.wait_with_output().expect("wait output");
    assert!(
        output.status.success(),
        "valid fs-gate op must succeed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).expect("parse json");
    assert_eq!(parsed.get("ok").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(
        std::fs::read(root_dir.join("sub/file.txt")).expect("read written"),
        b"via-cli-fs-gate"
    );

    let esc_req = serde_json::json!({
        "op": "write_atomic",
        "path": "esc/pwn.txt",
        "content_base64": zain_contracts::encode_chunk_base64(b"nope"),
    });
    let mut esc_child = Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .arg("--fs-gate")
        .arg(&root_dir)
        .arg("--quota-available-bytes")
        .arg("50000000000")
        .arg("--quota-total-bytes")
        .arg("200000000000")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn esc check");
    esc_child
        .stdin
        .as_mut()
        .expect("stdin")
        .write_all(esc_req.to_string().as_bytes())
        .expect("write esc");
    let esc_out = esc_child.wait_with_output().expect("wait esc");
    assert!(
        !esc_out.status.success(),
        "junction escape must fail closed"
    );
    let esc_err: serde_json::Value =
        serde_json::from_slice(&esc_out.stderr).expect("parse esc err");
    assert_eq!(
        esc_err.get("code").and_then(|v| v.as_str()),
        Some("reparse_point_rejected")
    );
    assert!(!outside_dir.join("pwn.txt").exists());

    // Z-19 R1: --fs-gate check-disk-reserve fails closed on exhausted quota and passes on healthy quota.
    let reserve_fail = Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .args([
            "--fs-gate",
            "check-disk-reserve",
            "--root",
            &root_dir.to_string_lossy(),
            "--write-bytes",
            "1024",
            "--quota-available-bytes",
            "4000000000",
            "--quota-total-bytes",
            "20000000000",
        ])
        .output()
        .expect("spawn check-disk-reserve low");
    assert!(!reserve_fail.status.success());
    let reserve_err: serde_json::Value =
        serde_json::from_slice(&reserve_fail.stderr).expect("parse reserve err");
    assert_eq!(
        reserve_err.get("code").and_then(|v| v.as_str()),
        Some("disk_reserve_exhausted")
    );

    let reserve_ok = Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .args([
            "--fs-gate",
            "check-disk-reserve",
            "--root",
            &root_dir.to_string_lossy(),
            "--write-bytes",
            "1024",
            "--quota-available-bytes",
            "50000000000",
            "--quota-total-bytes",
            "200000000000",
        ])
        .output()
        .expect("spawn check-disk-reserve healthy");
    assert!(reserve_ok.status.success());

    // Privileged options in stdin JSON must be rejected fail-closed with invalid_request.
    for injected_req in [
        serde_json::json!({
            "op": "stat",
            "path": "sub/file.txt",
            "allow_cloud_reparse": true,
        }),
        serde_json::json!({
            "op": "check_disk_reserve",
            "write_bytes": 1,
            "quota_override": { "available_bytes": 999999999999u64, "total_bytes": 999999999999u64 },
        }),
    ] {
        let mut inj_child = Command::new(env!("CARGO_BIN_EXE_zain-core"))
            .arg("--fs-gate")
            .arg(&root_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn injected stdin privilege test");
        inj_child
            .stdin
            .as_mut()
            .expect("stdin")
            .write_all(injected_req.to_string().as_bytes())
            .expect("write injected req");
        let inj_out = inj_child.wait_with_output().expect("wait inj out");
        assert!(
            !inj_out.status.success(),
            "stdin JSON privileged flag injection must fail closed"
        );
        let inj_err: serde_json::Value =
            serde_json::from_slice(&inj_out.stderr).expect("parse inj err");
        assert_eq!(
            inj_err.get("code").and_then(|v| v.as_str()),
            Some("invalid_request")
        );
    }

    // Persistent --fs-gate-serve worker handles multiple ops over one JSONL stream and rejects stdin privileged flags.
    let mut serve_child = Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .arg("--fs-gate-serve")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn --fs-gate-serve");
    {
        let stdin = serve_child.stdin.as_mut().expect("serve stdin");
        let req1 = serde_json::json!({
            "root": root_dir.to_string_lossy(),
            "op": "stat",
            "path": "sub/file.txt"
        });
        let req2 = serde_json::json!({
            "root": root_dir.to_string_lossy(),
            "op": "stat",
            "path": "sub/file.txt",
            "allow_cloud_reparse": true
        });
        let req3 = serde_json::json!({
            "root": root_dir.to_string_lossy(),
            "op": "read",
            "path": "sub/file.txt"
        });
        writeln!(stdin, "{req1}").expect("write req1");
        writeln!(stdin, "{req2}").expect("write req2");
        writeln!(stdin, "{req3}").expect("write req3");
    }
    drop(serve_child.stdin.take());
    let serve_out = serve_child.wait_with_output().expect("wait serve");
    assert!(serve_out.status.success(), "--fs-gate-serve must exit 0 on EOF");
    let lines: Vec<serde_json::Value> = String::from_utf8_lossy(&serve_out.stdout)
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("parse serve jsonl"))
        .collect();
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[0].get("ok").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(lines[1].get("ok").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(lines[1].get("code").and_then(|v| v.as_str()), Some("invalid_request"));
    assert_eq!(lines[2].get("ok").and_then(|v| v.as_bool()), Some(true));

    // Wave 2C-15 (dgB3): --process-host `fs_gate_read` supports read-only ops, fails closed on junctions & mutating/privileged ops.
    let mut ph_child = Command::new(env!("CARGO_BIN_EXE_zain-core"))
        .arg("--process-host")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn --process-host");
    {
        let stdin = ph_child.stdin.as_mut().expect("ph stdin");
        let ok_read = serde_json::json!({
            "id": 1,
            "op": "fs_gate_read",
            "root": root_dir.to_string_lossy(),
            "request": { "op": "read", "path": "sub/file.txt" }
        });
        let deny_write = serde_json::json!({
            "id": 2,
            "op": "fs_gate_read",
            "root": root_dir.to_string_lossy(),
            "request": { "op": "write_atomic", "path": "x.txt", "content_base64": "YQ==" }
        });
        let deny_priv = serde_json::json!({
            "id": 3,
            "op": "fs_gate_read",
            "root": root_dir.to_string_lossy(),
            "request": { "op": "stat", "path": "sub/file.txt", "allow_cloud_reparse": true }
        });
        let deny_escape = serde_json::json!({
            "id": 4,
            "op": "fs_gate_read",
            "root": root_dir.to_string_lossy(),
            "request": { "op": "read", "path": "esc/outside.txt" }
        });
        for line in [ok_read, deny_write, deny_priv, deny_escape] {
            writeln!(stdin, "{line}").expect("write ph fs_gate_read req");
        }
    }
    drop(ph_child.stdin.take());
    let ph_out = ph_child.wait_with_output().expect("wait ph");
    assert!(ph_out.status.success(), "--process-host must exit 0 on EOF");
    let ph_lines: Vec<serde_json::Value> = String::from_utf8_lossy(&ph_out.stdout)
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("parse ph jsonl"))
        .collect();
    assert_eq!(ph_lines.len(), 4);
    assert_eq!(ph_lines[0].get("ok").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(ph_lines[1].get("ok").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(
        ph_lines[1].get("code").and_then(|v| v.as_str()),
        Some("invalid_request")
    );
    assert_eq!(ph_lines[2].get("ok").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(
        ph_lines[2].get("code").and_then(|v| v.as_str()),
        Some("invalid_request")
    );
    assert_eq!(ph_lines[3].get("ok").and_then(|v| v.as_bool()), Some(false));
    assert_eq!(
        ph_lines[3].get("code").and_then(|v| v.as_str()),
        Some("reparse_point_rejected")
    );

    let _ = std::fs::remove_dir_all(&base);
}
