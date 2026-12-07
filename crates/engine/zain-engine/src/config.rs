use std::path::PathBuf;
use std::time::Duration;

/// Default hard frame ceiling (`1 MiB`) enforced on untrusted and client NDJSON frames.
pub const DEFAULT_MAX_FRAME_BYTES: usize = 1024 * 1024;
/// Default pre-authentication `Hello` timeout before closing an idle socket.
pub const DEFAULT_AUTH_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug)]
pub enum ConfigError {
    MissingAuthToken,
    InvalidSocketPath(String),
    Io(std::io::Error),
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingAuthToken => {
                f.write_str("zain-engine refuses to start without a non-empty auth token")
            }
            Self::InvalidSocketPath(msg) => write!(f, "invalid socket path: {msg}"),
            Self::Io(err) => write!(f, "configuration I/O error: {err}"),
        }
    }
}

impl std::error::Error for ConfigError {}

impl From<std::io::Error> for ConfigError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err)
    }
}

#[derive(Clone)]
pub struct EngineConfig {
    pub socket_path: PathBuf,
    pub auth_token: String,
    pub max_frame_bytes: usize,
    pub auth_timeout: Duration,
    pub stdin_watchdog: bool,
}

impl std::fmt::Debug for EngineConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EngineConfig")
            .field("socket_path", &self.socket_path)
            .field("auth_token", &"[REDACTED]")
            .field("max_frame_bytes", &self.max_frame_bytes)
            .field("auth_timeout", &self.auth_timeout)
            .field("stdin_watchdog", &self.stdin_watchdog)
            .finish()
    }
}

impl EngineConfig {
    pub fn new(socket_path: impl Into<PathBuf>, auth_token: impl Into<String>) -> Result<Self, ConfigError> {
        let socket_path = socket_path.into();
        let auth_token = auth_token.into();
        if auth_token.trim().is_empty() {
            return Err(ConfigError::MissingAuthToken);
        }
        #[cfg(windows)]
        {
            zain_transport::validate_socket_path(&socket_path)
                .map_err(|err| ConfigError::InvalidSocketPath(err.to_string()))?;
        }
        Ok(Self {
            socket_path,
            auth_token,
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
            auth_timeout: DEFAULT_AUTH_TIMEOUT,
            stdin_watchdog: false,
        })
    }

    pub fn with_max_frame_bytes(mut self, max_frame_bytes: usize) -> Self {
        self.max_frame_bytes = max_frame_bytes.max(1024);
        self
    }

    pub fn with_auth_timeout(mut self, timeout: Duration) -> Self {
        self.auth_timeout = timeout;
        self
    }

    pub fn with_stdin_watchdog(mut self, enabled: bool) -> Self {
        self.stdin_watchdog = enabled;
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_auth_token_and_redacts_debug() {
        let err = EngineConfig::new("zain-engine-test.sock", "   ").unwrap_err();
        assert!(matches!(err, ConfigError::MissingAuthToken));

        let cfg = EngineConfig::new("zain-engine-test.sock", "top-secret-token").unwrap();
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains("top-secret-token"));
        assert!(dbg.contains("[REDACTED]"));
    }
}
