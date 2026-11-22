#![allow(unsafe_code)]

//! C-02 data-root exclusive lock (SEC-09 / T16).
//!
//! Uses an OS advisory exclusive lock on `zain-core.lock` so a crashed Core
//! releases the lock automatically. The lock file itself may remain on disk.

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

/// Exclusive lock held for the lifetime of this guard (and the process).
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
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)?;
        match try_lock_exclusive(&file) {
            Ok(()) => {
                use std::io::{Seek, SeekFrom, Write as _};
                file.set_len(0)?;
                file.seek(SeekFrom::Start(0))?;
                let _ = writeln!(file, "zain-core data-root lock");
                let _ = file.sync_all();
                Ok(Self {
                    path,
                    file: Some(file),
                })
            }
            Err(LockAttemptError::WouldBlock) => Err(DataRootLockError::AlreadyLocked { path }),
            Err(LockAttemptError::Io(error)) => Err(DataRootLockError::Io(error)),
        }
    }
}

impl Drop for DataRootLock {
    fn drop(&mut self) {
        if let Some(file) = self.file.take() {
            let _ = unlock_exclusive(&file);
            // Keep the lock file; OS lock is released on close.
            drop(file);
        }
    }
}

enum LockAttemptError {
    WouldBlock,
    Io(io::Error),
}

#[cfg(windows)]
fn try_lock_exclusive(file: &File) -> Result<(), LockAttemptError> {
    use std::mem::zeroed;
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: *mut std::ffi::c_void,
    }

    const LOCKFILE_FAIL_IMMEDIATELY: u32 = 0x0000_0001;
    const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x0000_0002;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LockFileEx(
            h_file: *mut std::ffi::c_void,
            dw_flags: u32,
            dw_reserved: u32,
            n_number_of_bytes_to_lock_low: u32,
            n_number_of_bytes_to_lock_high: u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
        fn GetLastError() -> u32;
    }

    const ERROR_LOCK_VIOLATION: u32 = 33;
    const ERROR_IO_PENDING: u32 = 997;

    // SAFETY: handle is owned by `file`; overlapped is zeroed stack memory for
    // whole-file lock (offset 0, length max).
    unsafe {
        let mut overlapped: Overlapped = zeroed();
        let ok = LockFileEx(
            file.as_raw_handle(),
            LOCKFILE_FAIL_IMMEDIATELY | LOCKFILE_EXCLUSIVE_LOCK,
            0,
            u32::MAX,
            u32::MAX,
            &mut overlapped,
        );
        if ok != 0 {
            return Ok(());
        }
        match GetLastError() {
            ERROR_LOCK_VIOLATION | ERROR_IO_PENDING => Err(LockAttemptError::WouldBlock),
            code => Err(LockAttemptError::Io(io::Error::from_raw_os_error(code as i32))),
        }
    }
}

#[cfg(windows)]
fn unlock_exclusive(file: &File) -> io::Result<()> {
    use std::mem::zeroed;
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: *mut std::ffi::c_void,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn UnlockFileEx(
            h_file: *mut std::ffi::c_void,
            dw_reserved: u32,
            n_number_of_bytes_to_unlock_low: u32,
            n_number_of_bytes_to_unlock_high: u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
    }

    // SAFETY: same handle/overlapped contract as LockFileEx above.
    unsafe {
        let mut overlapped: Overlapped = zeroed();
        let ok = UnlockFileEx(
            file.as_raw_handle(),
            0,
            u32::MAX,
            u32::MAX,
            &mut overlapped,
        );
        if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

#[cfg(unix)]
fn try_lock_exclusive(file: &File) -> Result<(), LockAttemptError> {
    use std::os::unix::io::AsRawFd;

    const LOCK_EX: i32 = 2;
    const LOCK_NB: i32 = 4;

    #[link(name = "c")]
    unsafe extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }

    // SAFETY: fd is owned by `file`; flock is the portable advisory lock API.
    unsafe {
        let rc = flock(file.as_raw_fd(), LOCK_EX | LOCK_NB);
        if rc == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::WouldBlock {
            Err(LockAttemptError::WouldBlock)
        } else {
            Err(LockAttemptError::Io(err))
        }
    }
}

#[cfg(unix)]
fn unlock_exclusive(file: &File) -> io::Result<()> {
    use std::os::unix::io::AsRawFd;

    const LOCK_UN: i32 = 8;

    #[link(name = "c")]
    unsafe extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }

    // SAFETY: fd is owned by `file`.
    unsafe {
        let rc = flock(file.as_raw_fd(), LOCK_UN);
        if rc == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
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

    #[test]
    fn lock_file_may_remain_after_release_and_is_reacquirable() {
        let root = temp_root();
        let first = DataRootLock::acquire(&root).expect("first");
        let path = first.path().to_path_buf();
        drop(first);
        assert!(path.exists(), "lock file retained after unlock");
        let second = DataRootLock::acquire(&root).expect("reacquire after process-local drop");
        drop(second);
        let _ = std::fs::remove_dir_all(root);
    }
}
