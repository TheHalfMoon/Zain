#![forbid(unsafe_code)]

//! Persist Core-minted fencing epochs (SEC-09 / 07 §3).
//!
//! On each Server connection handshake Core loads the last epoch, mints
//! `last + 1`, fsyncs the new value, then uses it for the connection.

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use zain_contracts::FencingEpoch;

pub const EPOCH_FILE_NAME: &str = "fencing_epoch";

#[derive(Debug)]
pub enum FencingEpochStoreError {
    Io(io::Error),
    Parse { path: PathBuf, content: String },
}

impl std::fmt::Display for FencingEpochStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) => write!(f, "fencing epoch store io: {error}"),
            Self::Parse { path, content } => {
                write!(
                    f,
                    "fencing epoch store parse error at {}: {content:?}",
                    path.display()
                )
            }
        }
    }
}

impl From<io::Error> for FencingEpochStoreError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// Load the last persisted fencing epoch, or [`FencingEpoch::INITIAL`] when absent.
pub fn load_fencing_epoch(
    data_root: impl AsRef<Path>,
) -> Result<FencingEpoch, FencingEpochStoreError> {
    let path = data_root.as_ref().join(EPOCH_FILE_NAME);
    match std::fs::read_to_string(&path) {
        Ok(content) => {
            let trimmed = content.trim();
            let value = trimmed
                .parse::<u64>()
                .map_err(|_| FencingEpochStoreError::Parse {
                    path,
                    content: trimmed.to_string(),
                })?;
            Ok(FencingEpoch::new(value))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(FencingEpoch::INITIAL),
        Err(error) => Err(FencingEpochStoreError::Io(error)),
    }
}

/// Mint `last + 1`, persist with fsync, and return the new epoch.
pub fn mint_fencing_epoch(
    data_root: impl AsRef<Path>,
) -> Result<FencingEpoch, FencingEpochStoreError> {
    let data_root = data_root.as_ref();
    std::fs::create_dir_all(data_root)?;
    let last = load_fencing_epoch(data_root)?;
    let next = last.bump();
    persist_fencing_epoch(data_root, next)?;
    Ok(next)
}

fn persist_fencing_epoch(
    data_root: &Path,
    epoch: FencingEpoch,
) -> Result<(), FencingEpochStoreError> {
    let path = data_root.join(EPOCH_FILE_NAME);
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&path)?;
    write!(file, "{}", epoch.get())?;
    file.sync_all()?;
    // Best-effort directory fsync so the rename/create is durable on supporting OSes.
    if let Ok(dir) = File::open(data_root) {
        let _ = dir.sync_all();
    }
    Ok(())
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
        std::env::temp_dir().join(format!("zain-fencing-epoch-{nanos}"))
    }

    #[test]
    fn mint_bumps_and_persists_across_reloads() {
        let root = temp_root();
        assert_eq!(load_fencing_epoch(&root).expect("load").get(), 0);
        let first = mint_fencing_epoch(&root).expect("mint 1");
        assert_eq!(first.get(), 1);
        let second = mint_fencing_epoch(&root).expect("mint 2");
        assert_eq!(second.get(), 2);
        assert_eq!(load_fencing_epoch(&root).expect("reload").get(), 2);
        let _ = std::fs::remove_dir_all(root);
    }
}
