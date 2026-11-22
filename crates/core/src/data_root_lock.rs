#![forbid(unsafe_code)]

//! C-02 data-root exclusive lock (SEC-09 / T16) — create_new held-file shape.
//!
//! Honest limitation: this is an exclusive *create* lock, not `LockFileEx`/`flock`.
//! A crashed Core that leaves `zain-core.lock` behind blocks restart until the
//! stale file is removed (documented; native OS lock lands in a later increment).

use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

pub const LOCK_FILE_NAME: &str = "zain-core.lock";

#[derive(Debug)]
pub enum DataRootLockError {
    Io(io::Error),
    AlreadyLocked { path: PathBuf },
}

impl std::fmt::Display for DataRootLockError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) => write!(f, "data-root lock io: {error}"),
            Self::AlreadyLocked { path } => {
                write!(f, "data-root already locked: {}", path.display())
            }
        }
    }
}

impl From<io::Error> for DataRootLockError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// Exclusive lock held for the lifetime of this guard.
#[derive(Debug)]
pub struct DataRootLock {
    path: PathBuf,
    file: Option<File>,
}

impl DataRootLock {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn acquire(data_root: impl AsRef<Path>) -> Result<Self, DataRootLockError> {
        let data_root = data_root.as_ref();
        std::fs::create_dir_all(data_root)?;
        let path = data_root.join(LOCK_FILE_NAME);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut file) => {
                use std::io::Write as _;
                let _ = writeln!(file, "zain-core data-root lock");
                let _ = file.sync_all();
                Ok(Self {
                    path,
                    file: Some(file),
                })
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                Err(DataRootLockError::AlreadyLocked { path })
            }
            Err(error) => Err(DataRootLockError::Io(error)),
        }
    }
}

impl Drop for DataRootLock {
    fn drop(&mut self) {
        // Close the handle before unlinking so Windows can remove the file.
        drop(self.file.take());
        let _ = std::fs::remove_file(&self.path);
    }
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
        std::env::temp_dir().join(format!("zain-data-root-lock-{nanos}"))
    }

    #[test]
    fn second_acquire_fails_while_first_is_held() {
        let root = temp_root();
        let first = DataRootLock::acquire(&root).expect("first lock");
        let second = DataRootLock::acquire(&root);
        assert!(matches!(
            second,
            Err(DataRootLockError::AlreadyLocked { .. })
        ));
        drop(first);
        let third = DataRootLock::acquire(&root).expect("lock after drop");
        drop(third);
        let _ = std::fs::remove_dir_all(root);
    }
}
