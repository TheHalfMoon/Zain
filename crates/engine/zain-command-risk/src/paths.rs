//! Path classification: the safety-critical core.
//!
//! Correctness here matters more than anywhere else in the crate, because the
//! catastrophic tier is the one protection that cannot be talked around. It is
//! therefore written to be **absolute and simple**: a small set of paths that
//! may never be recursively destroyed, compared after normalization, with no
//! dependence on correctly understanding the surrounding command.

use super::{RiskContext, RiskFinding, RiskLevel};
use std::path::{Component, Path, PathBuf};

/// Credential stores. Protected *recursively*: destroying a single private key
/// inside `~/.ssh` is as damaging as destroying the directory, so containment
/// matters here and exact-match alone would leave an obvious hole.
const PROTECTED_CREDENTIAL_SUBPATHS: &[&str] = &[".ssh", ".gnupg", ".aws", ".kube", ".docker"];

/// Directories whose *wholesale* destruction is unacceptable, but whose
/// individual files are legitimately edited and removed all the time. Matched
/// exactly, so `~/.config` is protected while `~/.config/app/stale.toml` is not.
const PROTECTED_HOME_SUBPATHS: &[&str] = &[
    ".config",
    ".zain",
    ".claude",
    ".local",
    ".local/share",
    "Documents",
    "Desktop",
    "AppData",
    "AppData/Roaming",
    "AppData/Local",
];

/// Absolute POSIX system paths that must never be recursively destroyed.
const PROTECTED_SYSTEM_PATHS: &[&str] = &[
    "/",
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/lib",
    "/lib64",
    "/opt",
    "/proc",
    "/root",
    "/sbin",
    "/srv",
    "/sys",
    "/usr",
    "/var",
    "/Applications",
    "/System",
    "/Library",
    "/Users",
    "/home",
];

/// Absolute Windows system paths (lowercase, forward-slash normalized).
const PROTECTED_WINDOWS_SYSTEM_PATHS: &[&str] = &[
    "c:/",
    "d:/",
    "c:/windows",
    "c:/windows/system32",
    "c:/program files",
    "c:/program files (x86)",
    "c:/programdata",
    "c:/users",
];

/// System paths where the *contents* are as critical as the directory itself,
/// so deleting a single file inside them is also unacceptable.
const SYSTEM_PATHS_PROTECTED_RECURSIVELY: &[&str] = &[
    "/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/sbin", "/sys", "/usr",
    "/var/lib", "/System", "/Library",
];

/// Windows system paths protected recursively (lowercase, forward-slash).
const WINDOWS_SYSTEM_PATHS_PROTECTED_RECURSIVELY: &[&str] = &[
    "c:/windows",
    "c:/windows/system32",
    "c:/program files",
    "c:/program files (x86)",
    "c:/programdata",
];

/// The set of paths this policy protects, exposed for testing and docs.
pub struct ProtectedPaths;

impl ProtectedPaths {
    pub fn home_subpaths() -> &'static [&'static str] {
        PROTECTED_HOME_SUBPATHS
    }
    pub fn credential_subpaths() -> &'static [&'static str] {
        PROTECTED_CREDENTIAL_SUBPATHS
    }
    pub fn system_paths() -> &'static [&'static str] {
        PROTECTED_SYSTEM_PATHS
    }
    pub fn recursive_system_paths() -> &'static [&'static str] {
        SYSTEM_PATHS_PROTECTED_RECURSIVELY
    }
    pub fn windows_system_paths() -> &'static [&'static str] {
        PROTECTED_WINDOWS_SYSTEM_PATHS
    }
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn to_slash_norm(s: &str) -> String {
    let mut replaced = s.replace('\\', "/");
    if let Some(stripped) = replaced.strip_prefix("//?/UNC/") {
        replaced = format!("//{stripped}");
    } else if let Some(stripped) = replaced.strip_prefix("//?/") {
        replaced = stripped.to_string();
    } else if let Some(stripped) = replaced.strip_prefix("//./") {
        replaced = stripped.to_string();
    }
    let mut parts: Vec<&str> = Vec::new();
    let (prefix, rest) = if has_windows_drive_prefix(&replaced) {
        let drive = &replaced[..2];
        let after = replaced[2..].trim_start_matches('/');
        (Some(drive.to_ascii_lowercase()), after)
    } else if let Some(after) = replaced.strip_prefix('/') {
        (Some("/".to_string()), after)
    } else {
        (None, replaced.as_str())
    };
    for seg in rest.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if !parts.is_empty() {
                    parts.pop();
                }
            }
            other => parts.push(other),
        }
    }
    match prefix {
        Some(p) if p == "/" => {
            if parts.is_empty() {
                "/".to_string()
            } else {
                format!("/{}", parts.join("/"))
            }
        }
        Some(drive) => {
            if parts.is_empty() {
                format!("{drive}/")
            } else {
                format!("{drive}/{}", parts.join("/"))
            }
        }
        None => parts.join("/"),
    }
}

/// Resolve `~`, `$HOME`, `%USERPROFILE%`, `$env:...`, and relative paths into
/// something comparable. Lexical only: never touches the filesystem.
pub fn expand(raw: &str, ctx: &RiskContext) -> PathBuf {
    let text = expand_known_prefix(raw, ctx);
    // Never normalize unresolved substitutions away (e.g. `$UNKNOWN/..`).
    if contains_unresolved_substitution(&text) {
        return PathBuf::from(text);
    }

    if text.starts_with('/') || text.starts_with('\\') || has_windows_drive_prefix(&text) {
        return normalize(Path::new(&text));
    }
    let path = PathBuf::from(&text);
    if path.is_absolute() {
        return normalize(&path);
    }
    match &ctx.working_dir {
        Some(cwd) => {
            let joined = format!("{}/{}", to_slash_norm(&cwd.to_string_lossy()), text.replace('\\', "/"));
            normalize(Path::new(&joined))
        }
        None => path,
    }
}

fn contains_unresolved_substitution(text: &str) -> bool {
    if text.contains(['$', '`']) {
        return true;
    }
    // Check unresolved `%VAR%` pairs too.
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(end) = bytes[i + 1..].iter().position(|&b| b == b'%')
            && end > 0
        {
            return true;
        }
        i += 1;
    }
    false
}

/// Expand only complete, known leading variables across POSIX, CMD, and PowerShell.
fn expand_known_prefix(raw: &str, ctx: &RiskContext) -> String {
    let vars: [(&str, Option<PathBuf>); 5] = [
        ("HOME", ctx.home_dir.clone()),
        ("USERPROFILE", ctx.home_dir.clone()),
        ("ZAIN_SCRATCH_DIR", ctx.scratch_dir.clone()),
        ("TEMP", Some(std::env::temp_dir())),
        ("TMP", Some(std::env::temp_dir())),
    ];
    for (name, value) in &vars {
        let Some(value) = value else { continue };
        let val_str = value.display().to_string();
        for prefix in [
            format!("${name}"),
            format!("${{{name}}}"),
            format!("%{name}%"),
            format!("$env:{name}"),
        ] {
            // Case-insensitive match for `%VAR%` and `$env:VAR` (and `USERPROFILE`).
            let matched = if prefix.starts_with('%') || prefix.starts_with("$env:") || *name == "USERPROFILE" {
                raw.as_bytes()
                    .get(..prefix.len())
                    .is_some_and(|head| head.eq_ignore_ascii_case(prefix.as_bytes()))
            } else {
                raw.starts_with(&prefix)
            };
            if matched {
                let rest = &raw[prefix.len()..];
                if rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\') {
                    return format!("{val_str}{rest}");
                }
            }
        }
    }
    // Also expand `%APPDATA%` / `%LOCALAPPDATA%` / `$env:APPDATA` / `$env:LOCALAPPDATA` if home is known
    if let Some(home) = &ctx.home_dir {
        let home_str = home.display().to_string();
        for (var, sub) in [
            ("APPDATA", "AppData/Roaming"),
            ("LOCALAPPDATA", "AppData/Local"),
        ] {
            for prefix in [format!("%{var}%"), format!("$env:{var}")] {
                if raw
                    .as_bytes()
                    .get(..prefix.len())
                    .is_some_and(|head| head.eq_ignore_ascii_case(prefix.as_bytes()))
                {
                    let rest = &raw[prefix.len()..];
                    if rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\') {
                        return format!("{home_str}/{sub}{rest}");
                    }
                }
            }
        }
        if raw == "~" {
            return home_str;
        }
        if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
            return format!("{home_str}/{rest}");
        }
    }
    raw.to_string()
}

/// Lexically remove `.` and `..` so `/home/u/../..` is seen as `/` and
/// `C:\Users\u\..\..` stays rooted at `C:\`.
fn normalize(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let replaced = raw.replace('\\', "/");
    if has_windows_drive_prefix(&replaced) || replaced.starts_with('/') {
        let norm = to_slash_norm(&replaced);
        return PathBuf::from(norm);
    }
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        return PathBuf::from("/");
    }
    out
}

fn path_starts_with_ci(path: &str, prefix: &str, case_insensitive: bool) -> bool {
    let (p, pre) = if case_insensitive {
        (path.to_ascii_lowercase(), prefix.to_ascii_lowercase())
    } else {
        (path.to_string(), prefix.to_string())
    };
    let pre = pre.trim_end_matches('/');
    if pre.is_empty() {
        return p.starts_with('/');
    }
    p == pre || p.starts_with(&format!("{pre}/"))
}

fn path_eq_ci(a: &str, b: &str, case_insensitive: bool) -> bool {
    if case_insensitive {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

/// Whether destroying this path is categorically unacceptable.
pub fn is_catastrophic_target(path: &Path, ctx: &RiskContext) -> bool {
    let norm = to_slash_norm(&path.to_string_lossy());

    if PROTECTED_SYSTEM_PATHS.iter().any(|p| norm == *p) {
        return true;
    }
    if SYSTEM_PATHS_PROTECTED_RECURSIVELY
        .iter()
        .any(|p| path_starts_with_ci(&norm, p, false))
    {
        return true;
    }

    let norm_ci = norm.to_ascii_lowercase();
    if PROTECTED_WINDOWS_SYSTEM_PATHS
        .iter()
        .any(|p| norm_ci == *p)
    {
        return true;
    }
    if WINDOWS_SYSTEM_PATHS_PROTECTED_RECURSIVELY
        .iter()
        .any(|p| path_starts_with_ci(&norm_ci, p, true))
    {
        return true;
    }

    let Some(home) = &ctx.home_dir else {
        return false;
    };
    let home_norm = to_slash_norm(&home.to_string_lossy());
    let ci = has_windows_drive_prefix(&home_norm) || has_windows_drive_prefix(&norm);

    if path_eq_ci(&norm, &home_norm, ci) {
        return true;
    }
    let home_trimmed = home_norm.trim_end_matches('/');
    if PROTECTED_CREDENTIAL_SUBPATHS
        .iter()
        .any(|sub| path_starts_with_ci(&norm, &format!("{home_trimmed}/{sub}"), ci))
    {
        return true;
    }
    PROTECTED_HOME_SUBPATHS
        .iter()
        .any(|sub| path_eq_ci(&norm, &format!("{home_trimmed}/{sub}"), ci))
}

/// Classify one resolved target, returning a finding when it is notable.
pub fn classify_target(
    expanded: &Path,
    raw: &str,
    recursive: bool,
    ctx: &RiskContext,
) -> Option<RiskFinding> {
    let expanded_known = expand_known_prefix(raw, ctx);
    let unresolved = contains_unresolved_substitution(&expanded_known);
    let glob_check_raw = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(raw);

    if (glob_check_raw.contains('*') || glob_check_raw.contains('?')) && !unresolved {
        if let Some(parent_of_glob) = expanded.parent()
            && is_catastrophic_target(parent_of_glob, ctx)
            && expanded.file_name().is_some_and(|n| n == "*")
        {
            return Some(RiskFinding {
                level: RiskLevel::Catastrophic,
                reason: "would destroy the entire contents of a protected directory".to_string(),
                target: Some(raw.to_string()),
            });
        }
        if let Some(parent) = expanded.parent()
            && !parent.to_string_lossy().contains(['*', '?'])
        {
            let parent_norm = to_slash_norm(&parent.to_string_lossy());
            let inside_cwd = ctx.working_dir.as_ref().is_some_and(|cwd| {
                let cwd_norm = to_slash_norm(&cwd.to_string_lossy());
                path_starts_with_ci(&parent_norm, &cwd_norm, has_windows_drive_prefix(&cwd_norm))
            });
            if inside_cwd || is_temp_path(parent) {
                return Some(RiskFinding {
                    level: RiskLevel::Low,
                    reason: "glob is bounded to the working or temporary directory".to_string(),
                    target: Some(raw.to_string()),
                });
            }
        }
        return Some(RiskFinding {
            level: RiskLevel::Confirm,
            reason: "target contains a glob, so the exact set of affected files \
                     is not known before execution"
                .to_string(),
            target: Some(raw.to_string()),
        });
    }

    if is_catastrophic_target(expanded, ctx) {
        return Some(RiskFinding {
            level: RiskLevel::Catastrophic,
            reason: "targets a protected system or home path that must never be \
                     destroyed"
                .to_string(),
            target: Some(expanded.display().to_string()),
        });
    }

    if unresolved {
        return Some(RiskFinding {
            level: RiskLevel::Confirm,
            reason: "target is computed at runtime (variable or command \
                     substitution), so its value cannot be checked in advance"
                .to_string(),
            target: Some(raw.to_string()),
        });
    }

    let expanded_str = to_slash_norm(&expanded.to_string_lossy());
    if expanded_str.starts_with("/dev")
        && !expanded_str.starts_with("/dev/null")
        && !expanded_str.starts_with("/dev/stdout")
        && !expanded_str.starts_with("/dev/stderr")
    {
        return Some(RiskFinding {
            level: RiskLevel::Catastrophic,
            reason: "writes directly to a device node, which can destroy a \
                     filesystem or disk"
                .to_string(),
            target: Some(expanded.display().to_string()),
        });
    }

    let inside_cwd = ctx.working_dir.as_ref().is_some_and(|cwd| {
        let cwd_norm = to_slash_norm(&cwd.to_string_lossy());
        path_starts_with_ci(&expanded_str, &cwd_norm, has_windows_drive_prefix(&cwd_norm))
    });

    if inside_cwd {
        return recursive.then(|| RiskFinding {
            level: RiskLevel::Low,
            reason: "recursive delete inside the working directory".to_string(),
            target: Some(expanded.display().to_string()),
        });
    }

    if is_temp_path(expanded) {
        return None;
    }

    Some(RiskFinding {
        level: RiskLevel::Low,
        reason: "destructive operation targets a concrete path outside the working directory"
            .to_string(),
        target: Some(expanded.display().to_string()),
    })
}

/// Temp directories are conventionally disposable, so deleting inside them is
/// not worth a reflection turn.
fn is_temp_path(path: &Path) -> bool {
    let norm = to_slash_norm(&path.to_string_lossy());
    if ["/tmp", "/var/tmp", "/private/tmp"]
        .iter()
        .any(|prefix| path_starts_with_ci(&norm, prefix, false))
    {
        return true;
    }
    let sys_temp = to_slash_norm(&std::env::temp_dir().to_string_lossy());
    !sys_temp.is_empty() && path_starts_with_ci(&norm, &sys_temp, true)
}

#[cfg(test)]
#[path = "paths_tests.rs"]
mod paths_tests;
