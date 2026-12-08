#![forbid(unsafe_code)]

//! C-25 (`17 §3` / `PH-01..PH-06`) live integration suite against `zain-core --process-host`.

use std::collections::BTreeMap;
use std::io::{BufRead as _, BufReader, Write as _};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use zain_core::{ProcessIdentity, QuiescenceStatus, attest_quiescence};

struct RpcClient {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    out_of_order: BTreeMap<u64, Value>,
}

impl RpcClient {
    fn spawn(extra_args: &[&str]) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_zain-core"));
        cmd.arg("--process-host");
        cmd.args(extra_args);
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn zain-core --process-host");
        let stdin = child.stdin.take().expect("stdin");
        let stdout = BufReader::new(child.stdout.take().expect("stdout"));
        Self {
            child,
            stdin,
            stdout,
            next_id: 1,
            out_of_order: BTreeMap::new(),
        }
    }

    fn send_async(&mut self, mut payload: Value) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        payload
            .as_object_mut()
            .expect("object")
            .insert("id".to_string(), json!(id));
        writeln!(self.stdin, "{payload}").expect("write rpc line");
        self.stdin.flush().expect("flush rpc line");
        id
    }

    fn recv_id(&mut self, expected_id: u64) -> Value {
        if let Some(found) = self.out_of_order.remove(&expected_id) {
            return found;
        }
        loop {
            let mut line = String::new();
            let n = self.stdout.read_line(&mut line).expect("read rpc line");
            assert!(n > 0, "unexpected EOF from zain-core --process-host");
            let val: Value = serde_json::from_str(&line)
                .unwrap_or_else(|err| panic!("parse rpc json failed on `{line}`: {err}"));
            let resp_id = val.get("id").and_then(Value::as_u64);
            if resp_id == Some(expected_id) {
                return val;
            }
            if let Some(id) = resp_id {
                self.out_of_order.insert(id, val);
            }
        }
    }

    fn call(&mut self, payload: Value) -> Value {
        let id = self.send_async(payload);
        self.recv_id(id)
    }
}

impl Drop for RpcClient {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(windows)]
fn strip_ansi_escapes(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' {
            match chars.peek().copied() {
                Some('[') => {
                    let _ = chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    let _ = chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\u{07}' {
                            break;
                        }
                        if c == '\u{1b}' && chars.peek() == Some(&'\\') {
                            let _ = chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if ch != '\r' {
            out.push(ch);
        }
    }
    out
}

#[cfg(windows)]
fn extract_child_identity(raw_output: &str) -> Option<ProcessIdentity> {
    let clean = strip_ansi_escapes(raw_output);
    let idx = clean.find("CHILD=")?;
    let rest = &clean[idx + "CHILD=".len()..];
    let token = rest
        .split(|c: char| !c.is_ascii_digit() && c != ':')
        .next()?;
    let (pid_str, ct_str) = token.split_once(':')?;
    Some(ProcessIdentity {
        pid: pid_str.parse().ok()?,
        creation_time_100ns: ct_str.parse().ok()?,
    })
}

#[cfg(windows)]
fn wait_for_child_marker(client: &mut RpcClient, handle_id: u64) -> ProcessIdentity {
    let deadline = Instant::now() + Duration::from_secs(12);
    let mut out_text = String::new();
    while Instant::now() < deadline {
        let drained = client.call(json!({ "op": "drain_output", "handle_id": handle_id }));
        let b64 = drained
            .get("stdout_base64")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !b64.is_empty() {
            let bytes = zain_contracts::decode_chunk_base64(b64).expect("valid b64");
            out_text.push_str(&String::from_utf8_lossy(&bytes));
            if let Some(id) = extract_child_identity(&out_text) {
                return id;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("expected CHILD=pid:ct marker, got `{out_text}`");
}

#[test]
fn ph05_escape_channels_fail_closed_and_attest_unknown_escape() {
    let mut client = RpcClient::spawn(&[]);
    for (program, args) in [
        ("wmic.exe", vec!["process", "call", "create", "cmd.exe"]),
        ("schtasks", vec!["/Create", "/TN", "t", "/TR", "cmd"]),
        ("sc.exe", vec!["create", "evil", "binPath=", "cmd"]),
        ("powershell.exe", vec!["-Command", "Invoke-WmiMethod Win32_Process Create"]),
        ("cmd.exe", vec!["/c", "wmic process call create calc"]),
        ("cmd.exe", vec!["/c", "schtasks /run /tn evil"]),
        ("cmd.exe", vec!["/c", "sc create evil binPath= cmd"]),
    ] {
        let resp = client.call(json!({
            "op": "spawn",
            "program": program,
            "args": args,
        }));
        assert_eq!(resp.get("ok").and_then(Value::as_bool), Some(false));
        assert_eq!(
            resp.get("code").and_then(Value::as_str),
            Some("escape_channel_rejected"),
            "escape primitive must fail closed: {resp}"
        );
    }

    let attest = client.call(json!({
        "op": "attest_quiescence",
        "identities": [],
        "escape_flagged": true,
    }));
    assert_eq!(attest.get("ok").and_then(Value::as_bool), Some(true));
    assert_eq!(
        attest.get("status").and_then(Value::as_str),
        Some("unknown_escape")
    );
}

#[cfg(windows)]
#[test]
fn ph01_abrupt_process_host_kill_reclaims_child_and_grandchild_and_attests_quiescence() {
    let mut client = RpcClient::spawn(&[]);
    let script = "$p = Start-Process ping.exe -ArgumentList '-n','30','127.0.0.1' -PassThru -NoNewWindow; Write-Output ('CHILD=' + $p.Id + ':' + $p.StartTime.ToFileTimeUtc() + '!'); [Console]::Out.Flush(); Start-Sleep -Seconds 30";
    let spawn_resp = client.call(json!({
        "op": "spawn",
        "program": "powershell.exe",
        "args": ["-NoProfile", "-NonInteractive", "-Command", script],
    }));
    assert_eq!(
        spawn_resp.get("ok").and_then(Value::as_bool),
        Some(true),
        "spawn powershell failed: {spawn_resp}"
    );
    let handle_id = spawn_resp.get("handle_id").and_then(Value::as_u64).expect("handle_id");
    let direct_child = ProcessIdentity {
        pid: spawn_resp.get("pid").and_then(Value::as_u64).expect("pid") as u32,
        creation_time_100ns: spawn_resp
            .get("creation_time_100ns")
            .and_then(Value::as_str)
            .expect("ct")
            .parse::<u64>()
            .expect("u64 ct"),
    };
    let grandchild = wait_for_child_marker(&mut client, handle_id);

    assert_eq!(
        attest_quiescence(&[direct_child, grandchild], false),
        QuiescenceStatus::Running
    );

    // PH-04: wrong creation_time must NOT treat a live PID as matching identity.
    let reused_identity = ProcessIdentity {
        pid: direct_child.pid,
        creation_time_100ns: direct_child.creation_time_100ns.wrapping_add(1),
    };
    assert_eq!(
        attest_quiescence(&[reused_identity], false),
        QuiescenceStatus::Terminated
    );

    // PH-01: Abruptly kill `zain-core --process-host` without sending terminate/close.
    client.child.kill().expect("abrupt kill process-host");
    let _ = client.child.wait();

    let kill_deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < kill_deadline
        && attest_quiescence(&[direct_child, grandchild], false) == QuiescenceStatus::Running
    {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(
        attest_quiescence(&[direct_child, grandchild], false),
        QuiescenceStatus::Terminated,
        "PH-01: both direct child and grandchild must terminate within <2s of process-host death"
    );
}

#[cfg(windows)]
#[test]
fn ph01_conpty_and_grandchild_kill_on_job_close_via_cli() {
    let mut client = RpcClient::spawn(&[]);
    let echo_spawn = client.call(json!({
        "op": "spawn",
        "program": "cmd.exe",
        "args": ["/C", "echo PH01-CONPTY-OK"],
        "conpty": true,
        "conpty_cols": 80,
        "conpty_rows": 24,
    }));
    assert_eq!(echo_spawn.get("ok").and_then(Value::as_bool), Some(true));
    let echo_hid = echo_spawn.get("handle_id").and_then(Value::as_u64).expect("handle_id");
    let wait_resp = client.call(json!({
        "op": "wait",
        "handle_id": echo_hid,
        "timeout_ms": 5000,
    }));
    assert_eq!(wait_resp.get("exited").and_then(Value::as_bool), Some(true));
    let out_bytes = zain_contracts::decode_chunk_base64(
        wait_resp.get("stdout_base64").and_then(Value::as_str).unwrap_or(""),
    )
    .expect("b64");
    assert!(
        String::from_utf8_lossy(&out_bytes).contains("PH01-CONPTY-OK"),
        "expected PH01-CONPTY-OK in conpty output"
    );
    let _ = client.call(json!({ "op": "close", "handle_id": echo_hid }));

    // ConPTY + grandchild tree abruptly orphaned -> KILL_ON_JOB_CLOSE must reap both!
    let script = "$p = Start-Process ping.exe -ArgumentList '-n','30','127.0.0.1' -PassThru -NoNewWindow; Write-Output ('CHILD=' + $p.Id + ':' + $p.StartTime.ToFileTimeUtc() + '!'); Start-Sleep -Seconds 30";
    let conpty_spawn = client.call(json!({
        "op": "spawn",
        "program": "powershell.exe",
        "args": ["-NoProfile", "-NonInteractive", "-Command", script],
        "conpty": true,
        "conpty_cols": 240,
        "conpty_rows": 24,
    }));
    assert_eq!(conpty_spawn.get("ok").and_then(Value::as_bool), Some(true));
    let conpty_hid = conpty_spawn.get("handle_id").and_then(Value::as_u64).expect("hid");
    let conpty_parent = ProcessIdentity {
        pid: conpty_spawn.get("pid").and_then(Value::as_u64).expect("pid") as u32,
        creation_time_100ns: conpty_spawn
            .get("creation_time_100ns")
            .and_then(Value::as_str)
            .expect("ct")
            .parse::<u64>()
            .expect("u64"),
    };
    let conpty_grandchild = wait_for_child_marker(&mut client, conpty_hid);
    assert_eq!(
        attest_quiescence(&[conpty_parent, conpty_grandchild], false),
        QuiescenceStatus::Running
    );

    client.child.kill().expect("kill conpty process-host");
    let _ = client.child.wait();

    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline
        && attest_quiescence(&[conpty_parent, conpty_grandchild], false)
            == QuiescenceStatus::Running
    {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(
        attest_quiescence(&[conpty_parent, conpty_grandchild], false),
        QuiescenceStatus::Terminated,
        "ConPTY parent and grandchild must both terminate on abrupt ProcessHost kill"
    );
}

#[cfg(windows)]
#[test]
fn ph01_concurrent_wait_does_not_block_terminate_and_parent_pid_watchdog_reaps_tree() {
    // 1. Concurrent wait + immediate terminate (`P1 #6`).
    let mut client = RpcClient::spawn(&[]);
    let spawn = client.call(json!({
        "op": "spawn",
        "program": "cmd.exe",
        "args": ["/C", "ping -n 30 127.0.0.1 >nul"],
    }));
    let hid = spawn.get("handle_id").and_then(Value::as_u64).expect("hid");

    let start = Instant::now();
    let wait_req_id = client.send_async(json!({
        "op": "wait",
        "handle_id": hid,
        "timeout_ms": 15000,
    }));
    let term_resp = client.call(json!({
        "op": "terminate",
        "handle_id": hid,
    }));
    assert_eq!(term_resp.get("ok").and_then(Value::as_bool), Some(true));
    let wait_resp = client.recv_id(wait_req_id);
    assert_eq!(wait_resp.get("exited").and_then(Value::as_bool), Some(true));
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "terminate must interrupt a concurrent wait without waiting 15s (elapsed={:?})",
        start.elapsed()
    );
    drop(client);

    // 2. `--parent-pid` watchdog reaps contained child even while stdin pipe stays open (`P1 #6`).
    let mut supervisor = Command::new("cmd.exe")
        .args(["/C", "ping -n 30 127.0.0.1 >nul"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn dummy supervisor");
    let sup_pid_str = supervisor.id().to_string();
    let mut watched_client = RpcClient::spawn(&["--parent-pid", &sup_pid_str]);
    let child_spawn = watched_client.call(json!({
        "op": "spawn",
        "program": "cmd.exe",
        "args": ["/C", "ping -n 30 127.0.0.1 >nul"],
    }));
    let child_id = ProcessIdentity {
        pid: child_spawn.get("pid").and_then(Value::as_u64).expect("pid") as u32,
        creation_time_100ns: child_spawn
            .get("creation_time_100ns")
            .and_then(Value::as_str)
            .expect("ct")
            .parse::<u64>()
            .expect("u64"),
    };
    assert_eq!(attest_quiescence(&[child_id], false), QuiescenceStatus::Running);

    supervisor.kill().expect("kill supervisor");
    let _ = supervisor.wait();

    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline
        && attest_quiescence(&[child_id], false) == QuiescenceStatus::Running
    {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(
        attest_quiescence(&[child_id], false),
        QuiescenceStatus::Terminated,
        "parent-pid watchdog must terminate contained child even with stdin open"
    );
}

#[cfg(unix)]
fn wait_for_unix_marker(client: &mut RpcClient, handle_id: u64, prefix: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut out_text = String::new();
    while Instant::now() < deadline {
        let drained = client.call(json!({ "op": "drain_output", "handle_id": handle_id }));
        let b64 = drained
            .get("stdout_base64")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !b64.is_empty() {
            let bytes = zain_contracts::decode_chunk_base64(b64).expect("valid b64");
            out_text.push_str(&String::from_utf8_lossy(&bytes));
            if out_text.contains(prefix) {
                return out_text;
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("expected `{prefix}` in unix stdout, got `{out_text}`");
}

#[cfg(unix)]
#[test]
fn unix_pipe_streaming_unicode_and_exit_code_accuracy() {
    let mut client = RpcClient::spawn(&[]);
    let spawn = client.call(json!({
        "op": "spawn",
        "program": "/bin/sh",
        "args": ["-c", "printf 'ZAIN_UTF8_✓_🚀\\n'; exit 42"],
    }));
    assert_eq!(spawn.get("ok").and_then(Value::as_bool), Some(true));
    let hid = spawn.get("handle_id").and_then(Value::as_u64).expect("hid");
    let wait_resp = client.call(json!({
        "op": "wait",
        "handle_id": hid,
        "timeout_ms": 5000,
    }));
    assert_eq!(wait_resp.get("exited").and_then(Value::as_bool), Some(true));
    assert_eq!(wait_resp.get("exit_code").and_then(Value::as_u64), Some(42));
    let out_bytes = zain_contracts::decode_chunk_base64(
        wait_resp.get("stdout_base64").and_then(Value::as_str).unwrap_or(""),
    )
    .expect("b64");
    assert!(
        String::from_utf8(out_bytes).expect("utf8").contains("ZAIN_UTF8_✓_🚀"),
        "Unix pipe must preserve UTF-8 stdout alongside exact exit code"
    );
    let _ = client.call(json!({ "op": "close", "handle_id": hid }));
}

#[cfg(unix)]
#[test]
fn unix_pty_streaming_resize_ctrl_c_and_eof() {
    let mut client = RpcClient::spawn(&[]);
    let spawn = client.call(json!({
        "op": "spawn",
        "program": "/bin/sh",
        "args": ["-c", "stty isig 2>/dev/null || true; printf 'PTY_READY\\n'; exec /bin/cat"],
        "conpty": true,
        "conpty_cols": 96,
        "conpty_rows": 28,
    }));
    assert_eq!(spawn.get("ok").and_then(Value::as_bool), Some(true), "{spawn}");
    let hid = spawn.get("handle_id").and_then(Value::as_u64).expect("hid");

    let _ = wait_for_unix_marker(&mut client, hid, "PTY_READY");
    let resize = client.call(json!({
        "op": "resize_pty",
        "handle_id": hid,
        "cols": 132,
        "rows": 40,
    }));
    assert_eq!(resize.get("ok").and_then(Value::as_bool), Some(true));

    // Ctrl+C (ETX 0x03) over PTY terminates foreground `/bin/cat` quickly.
    let ctrl_c = client.call(json!({
        "op": "write_stdin",
        "handle_id": hid,
        "data_base64": zain_contracts::encode_chunk_base64(&[0x03]),
    }));
    assert_eq!(ctrl_c.get("ok").and_then(Value::as_bool), Some(true));

    let wait_resp = client.call(json!({
        "op": "wait",
        "handle_id": hid,
        "timeout_ms": 4000,
    }));
    assert_eq!(wait_resp.get("exited").and_then(Value::as_bool), Some(true));
    let _ = client.call(json!({ "op": "close", "handle_id": hid }));
}

#[cfg(unix)]
#[test]
fn unix_concurrent_wait_terminate_tree_and_parent_pid_watchdog() {
    // 1. Concurrent wait + terminate reclaims parent and grandchild in < 2s.
    let mut client = RpcClient::spawn(&[]);
    let spawn = client.call(json!({
        "op": "spawn",
        "program": "/bin/sh",
        "args": ["-c", "sleep 30 & child=$!; printf 'GC=%s!\\n' \"$child\"; wait"],
    }));
    assert_eq!(spawn.get("ok").and_then(Value::as_bool), Some(true));
    let hid = spawn.get("handle_id").and_then(Value::as_u64).expect("hid");
    let direct_id = ProcessIdentity {
        pid: spawn.get("pid").and_then(Value::as_u64).expect("pid") as u32,
        creation_time_100ns: 0,
    };
    let out = wait_for_unix_marker(&mut client, hid, "GC=");
    let gc_token = out
        .split("GC=")
        .nth(1)
        .and_then(|s| s.split('!').next())
        .expect("grandchild pid")
        .trim()
        .parse::<u32>()
        .expect("u32 gc pid");
    let grandchild_id = ProcessIdentity {
        pid: gc_token,
        creation_time_100ns: 0,
    };
    assert_eq!(
        attest_quiescence(&[direct_id, grandchild_id], false),
        QuiescenceStatus::Running
    );

    let start = Instant::now();
    let wait_req_id = client.send_async(json!({
        "op": "wait",
        "handle_id": hid,
        "timeout_ms": 15000,
    }));
    let term_resp = client.call(json!({
        "op": "terminate",
        "handle_id": hid,
    }));
    assert_eq!(term_resp.get("ok").and_then(Value::as_bool), Some(true));
    let wait_resp = client.recv_id(wait_req_id);
    assert_eq!(wait_resp.get("exited").and_then(Value::as_bool), Some(true));
    assert!(start.elapsed() < Duration::from_secs(2));

    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline
        && attest_quiescence(&[direct_id, grandchild_id], false) == QuiescenceStatus::Running
    {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(
        attest_quiescence(&[direct_id, grandchild_id], false),
        QuiescenceStatus::Terminated
    );
    drop(client);

    // 2. `--parent-pid` watchdog reclaims contained child on supervisor exit.
    let mut supervisor = Command::new("/bin/sh")
        .args(["-c", "sleep 30"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn dummy unix supervisor");
    let sup_pid_str = supervisor.id().to_string();
    let mut watched_client = RpcClient::spawn(&["--parent-pid", &sup_pid_str]);
    let child_spawn = watched_client.call(json!({
        "op": "spawn",
        "program": "/bin/sh",
        "args": ["-c", "sleep 30"],
    }));
    assert_eq!(child_spawn.get("ok").and_then(Value::as_bool), Some(true));
    let child_id = ProcessIdentity {
        pid: child_spawn.get("pid").and_then(Value::as_u64).expect("pid") as u32,
        creation_time_100ns: 0,
    };
    assert_eq!(attest_quiescence(&[child_id], false), QuiescenceStatus::Running);

    supervisor.kill().expect("kill unix supervisor");
    let _ = supervisor.wait();

    let watchdog_deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < watchdog_deadline
        && attest_quiescence(&[child_id], false) == QuiescenceStatus::Running
    {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(
        attest_quiescence(&[child_id], false),
        QuiescenceStatus::Terminated
    );
}
