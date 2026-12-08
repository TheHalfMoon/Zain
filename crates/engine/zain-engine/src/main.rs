#![deny(unsafe_code)]

use std::io::{BufRead, Write};
use std::path::PathBuf;
use zain_engine::{EngineConfig, spawn_engine_server};
use zain_harness_api::api_socket_path;

struct ParsedArgs {
    socket_path: PathBuf,
    auth_token_stdin: bool,
    stdin_watchdog: bool,
}

fn parse_args() -> Result<ParsedArgs, String> {
    let mut socket_path: Option<PathBuf> = None;
    let mut auth_token_stdin = false;
    let mut stdin_watchdog = false;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--socket" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--socket requires a path value".to_string())?;
                socket_path = Some(PathBuf::from(value));
            }
            "--auth-token-stdin" => {
                auth_token_stdin = true;
            }
            "--stdin-watchdog" => {
                stdin_watchdog = true;
            }
            "--version" => {
                println!("zain-engine {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            "-h" | "--help" => {
                println!(
                    "Usage: zain-engine [--socket <path>] [--auth-token-stdin] [--stdin-watchdog] [--version] [--help]"
                );
                std::process::exit(0);
            }
            other => {
                return Err(format!("unknown argument: {other}"));
            }
        }
    }

    Ok(ParsedArgs {
        socket_path: socket_path.unwrap_or_else(api_socket_path),
        auth_token_stdin,
        stdin_watchdog,
    })
}

fn read_auth_token(from_stdin: bool) -> Result<String, String> {
    if from_stdin {
        let stdin = std::io::stdin();
        let mut line = String::new();
        stdin
            .lock()
            .read_line(&mut line)
            .map_err(|err| format!("failed to read auth token from stdin: {err}"))?;
        let trimmed = line.trim().to_string();
        if trimmed.is_empty() {
            return Err("auth token read from stdin was empty".to_string());
        }
        return Ok(trimmed);
    }

    match std::env::var("ZAIN_ENGINE_AUTH_TOKEN") {
        Ok(tok) if !tok.trim().is_empty() => Ok(tok),
        _ => Err("ZAIN_ENGINE_AUTH_TOKEN must be set (fail-closed)".to_string()),
    }
}

#[tokio::main(worker_threads = 2)]
async fn main() {
    let parsed = match parse_args() {
        Ok(parsed) => parsed,
        Err(err) => {
            eprintln!("zain-engine error: {err}");
            std::process::exit(2);
        }
    };

    let auth_token = match read_auth_token(parsed.auth_token_stdin) {
        Ok(tok) => tok,
        Err(err) => {
            eprintln!("zain-engine error: {err}");
            std::process::exit(2);
        }
    };

    let config = match EngineConfig::new(parsed.socket_path, auth_token) {
        Ok(cfg) => cfg.with_stdin_watchdog(parsed.stdin_watchdog),
        Err(err) => {
            eprintln!("zain-engine configuration error: {err}");
            std::process::exit(2);
        }
    };

    let handle = match spawn_engine_server(config).await {
        Ok(handle) => handle,
        Err(err) => {
            eprintln!("zain-engine bind error: {err}");
            std::process::exit(1);
        }
    };

    let ready_line = serde_json::json!({
        "ready": true,
        "endpoint": handle.endpoint,
        "pid": std::process::id(),
        "version": env!("CARGO_PKG_VERSION"),
    });
    println!("{ready_line}");
    let _ = std::io::stdout().flush();

    if parsed.stdin_watchdog {
        let mut stdin = tokio::io::stdin();
        let mut buf = [0u8; 256];
        loop {
            match tokio::io::AsyncReadExt::read(&mut stdin, &mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
    } else {
        let _ = tokio::signal::ctrl_c().await;
    }

    handle.shutdown().await;
}
