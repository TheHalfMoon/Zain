#![allow(unsafe_code)]

//! H-08 (`19 §3` / `FSG-01..FSG-09`) object-authority file gate.
//!
//! Authority is over filesystem objects opened handle-by-handle beneath a held
//! root directory handle with reparse-point rejection, ancestor deletion locks
//! (`!FILE_SHARE_DELETE`), hardlink exclusion, and atomic temp+rename replace.

use std::fmt;
use std::io;

/// Minimum free-space floor (`5 GB` SI, matching `Z-19` proposed value `max(5 GB, 10% of volume)`).
pub const MIN_DISK_RESERVE_BYTES: u64 = 5_000_000_000;

/// Compute the required free-space reserve `max(5 GB, 10% of volume)`.
pub const fn compute_disk_reserve_bytes(total_bytes: u64) -> u64 {
    let ten_percent = total_bytes / 10;
    if ten_percent > MIN_DISK_RESERVE_BYTES {
        ten_percent
    } else {
        MIN_DISK_RESERVE_BYTES
    }
}

/// Deterministic volume quota snapshot (used for small-quota tests and isolated fixtures).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiskQuotaOverride {
    pub available_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiskReserveStatus {
    pub available_bytes: u64,
    pub total_bytes: u64,
    pub required_reserve_bytes: u64,
}

/// Returns true for Windows Cloud Files / OneDrive Files On-Demand reparse tags (`IO_REPARSE_TAG_CLOUD`..`IO_REPARSE_TAG_CLOUD_F` and `IO_REPARSE_TAG_CLOUD_ROOT`).
pub const fn is_cloud_reparse_tag(reparse_tag: u32) -> bool {
    let masked = reparse_tag & 0xFFFF_0FFF;
    masked == 0x9000_001A || masked == 0x9000_001B
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileObjectId {
    pub volume_serial: u64,
    pub file_id: u128,
    pub link_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FsGateWriteReceipt {
    pub preimage_object_id: Option<FileObjectId>,
    pub staged_object_id: FileObjectId,
    pub post_object_id: FileObjectId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FsGateMetadata {
    pub object_id: FileObjectId,
    pub is_dir: bool,
    pub is_file: bool,
    pub size_bytes: u64,
    pub modified_epoch_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FsGateDirEntry {
    pub name: String,
    pub is_dir: bool,
    pub is_file: bool,
    pub is_reparse_point: bool,
    pub size_bytes: u64,
}

#[derive(Debug)]
pub enum FsGateError {
    InvalidPath(String),
    InvalidName(String),
    ReparsePointRejected(String),
    CloudSyncedPlaceholderRejected {
        path: String,
        reparse_tag: u32,
    },
    CrossVolumeRejected {
        expected: u64,
        actual: u64,
    },
    CaseSensitiveDirectoryNotAllowed(String),
    HardlinkRejected {
        link_count: u32,
    },
    NotFound(String),
    AlreadyExists(String),
    NotAFile(String),
    NotADirectory(String),
    EscapedRoot(String),
    TargetChangedBeforeReplace(String),
    DiskReserveExhausted {
        available_bytes: u64,
        required_reserve_bytes: u64,
        write_bytes: u64,
    },
    Io(io::Error),
}

impl fmt::Display for FsGateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPath(msg) => write!(f, "fs-gate invalid path: {msg}"),
            Self::InvalidName(msg) => write!(f, "fs-gate invalid component name: {msg}"),
            Self::ReparsePointRejected(msg) => write!(f, "fs-gate reparse point rejected: {msg}"),
            Self::CloudSyncedPlaceholderRejected { path, reparse_tag } => write!(
                f,
                "fs-gate OneDrive/cloud placeholder reparse point rejected for `{path}` (tag=0x{reparse_tag:08x}; founder allowlist required)"
            ),
            Self::CrossVolumeRejected { expected, actual } => write!(
                f,
                "fs-gate cross-volume mount rejected (expected serial {expected}, actual {actual})"
            ),
            Self::CaseSensitiveDirectoryNotAllowed(msg) => {
                write!(f, "fs-gate per-directory case sensitivity rejected: {msg}")
            }
            Self::HardlinkRejected { link_count } => write!(
                f,
                "fs-gate hardlinked object rejected (link_count={link_count} > 1)"
            ),
            Self::NotFound(msg) => write!(f, "fs-gate target not found: {msg}"),
            Self::AlreadyExists(msg) => write!(f, "fs-gate target already exists: {msg}"),
            Self::NotAFile(msg) => write!(f, "fs-gate target is not a regular file: {msg}"),
            Self::NotADirectory(msg) => write!(f, "fs-gate component is not a directory: {msg}"),
            Self::EscapedRoot(msg) => write!(f, "fs-gate resolved object escaped root: {msg}"),
            Self::TargetChangedBeforeReplace(msg) => {
                write!(
                    f,
                    "fs-gate target object identity changed before replace: {msg}"
                )
            }
            Self::DiskReserveExhausted {
                available_bytes,
                required_reserve_bytes,
                write_bytes,
            } => write!(
                f,
                "fs-gate disk reserve exhausted: available={available_bytes} bytes minus write={write_bytes} bytes is below required reserve={required_reserve_bytes} bytes"
            ),
            Self::Io(err) => write!(f, "fs-gate io error: {err}"),
        }
    }
}

impl std::error::Error for FsGateError {}

impl From<io::Error> for FsGateError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct FsGateBypassFlags {
    pub(crate) skip_reparse_check: bool,
    pub(crate) skip_cloud_reparse_check: bool,
    pub(crate) skip_disk_reserve_check: bool,
    pub(crate) skip_hardlink_check: bool,
    pub(crate) allow_ancestor_delete_share: bool,
    pub(crate) skip_name_check: bool,
    pub(crate) skip_final_object_id_recheck: bool,
    pub(crate) truncate_before_validate: bool,
}

const RESERVED_DOS_STEMS: [&str; 28] = [
    "CON",
    "PRN",
    "AUX",
    "NUL",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "COM\u{00B9}",
    "COM\u{00B2}",
    "COM\u{00B3}",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
    "LPT\u{00B9}",
    "LPT\u{00B2}",
    "LPT\u{00B3}",
];

fn validate_component(comp: &str, skip_name_check: bool) -> Result<(), FsGateError> {
    if comp.is_empty() || comp == "." || comp == ".." {
        return Err(FsGateError::InvalidPath(format!(
            "empty or traversal component `{comp}`"
        )));
    }
    if comp.chars().any(|c| c == '\0' || (c as u32) < 0x20) {
        return Err(FsGateError::InvalidName(format!(
            "control character in `{comp}`"
        )));
    }
    if skip_name_check {
        return Ok(());
    }
    if comp.contains(':') {
        return Err(FsGateError::InvalidName(format!(
            "alternate data stream or drive colon rejected in `{comp}`"
        )));
    }
    if comp.ends_with('.') || comp.ends_with(' ') {
        return Err(FsGateError::InvalidName(format!(
            "trailing dot or space rejected in `{comp}`"
        )));
    }
    let stem = comp.split('.').next().unwrap_or("").to_uppercase();
    if RESERVED_DOS_STEMS.iter().any(|reserved| *reserved == stem) {
        return Err(FsGateError::InvalidName(format!(
            "reserved DOS device name `{comp}`"
        )));
    }
    Ok(())
}

fn parse_relative_components(
    rel_path: &str,
    skip_name_check: bool,
) -> Result<(Vec<String>, String), FsGateError> {
    if rel_path.is_empty() {
        return Err(FsGateError::InvalidPath("empty relative path".to_string()));
    }
    if rel_path.starts_with('/') || rel_path.starts_with('\\') {
        return Err(FsGateError::InvalidPath(format!(
            "absolute path rejected: `{rel_path}`"
        )));
    }
    let bytes = rel_path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(FsGateError::InvalidPath(format!(
            "drive-prefixed path rejected: `{rel_path}`"
        )));
    }
    let normalized = rel_path.replace('\\', "/");
    let parts: Vec<String> = normalized.split('/').map(str::to_string).collect();
    for part in &parts {
        validate_component(part, skip_name_check)?;
    }
    let Some((leaf, parents)) = parts.split_last() else {
        return Err(FsGateError::InvalidPath("missing target leaf".to_string()));
    };
    Ok((parents.to_vec(), leaf.clone()))
}

fn temp_file_name() -> Result<String, FsGateError> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes)
        .map_err(|err| FsGateError::Io(io::Error::other(format!("getrandom failed: {err}"))))?;
    let mut hex = String::with_capacity(16);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    Ok(format!(".zain-fsgate-{hex}.tmp"))
}

#[cfg(windows)]
mod platform {
    use super::{
        DiskQuotaOverride, DiskReserveStatus, FileObjectId, FsGateBypassFlags, FsGateDirEntry,
        FsGateError, FsGateMetadata, FsGateWriteReceipt, compute_disk_reserve_bytes,
        is_cloud_reparse_tag, parse_relative_components, temp_file_name,
    };
    use std::ffi::c_void;
    use std::fs::File;
    use std::io::{self, Read as _, Write as _};
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt as _;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::path::{Path, PathBuf};

    const INVALID_HANDLE_VALUE: RawHandle = (-1isize) as RawHandle;
    const FILE_READ_DATA: u32 = 0x0001;
    const FILE_LIST_DIRECTORY: u32 = 0x0001;
    const FILE_WRITE_DATA: u32 = 0x0002;
    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    const DELETE: u32 = 0x0001_0000;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const FILE_SHARE_DELETE: u32 = 0x0000_0004;
    const OPEN_EXISTING: u32 = 3;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    const FILE_OPEN: u32 = 1;
    const FILE_CREATE: u32 = 2;
    const FILE_OVERWRITE: u32 = 4;
    const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
    const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const NT_FILE_RENAME_INFORMATION_CLASS: u32 = 10;
    const NT_FILE_DIRECTORY_INFO_CLASS: u32 = 1;
    const FILE_ATTRIBUTE_TAG_INFO_CLASS: u32 = 9;
    const FILE_ID_INFO_CLASS: u32 = 18;
    const FILE_CASE_SENSITIVE_INFO_CLASS: u32 = 71;
    const FLAG_CASE_SENSITIVE_DIR: u32 = 0x0000_0001;

    const STATUS_NO_MORE_FILES: i32 = 0x8000_0006_u32 as i32;
    const STATUS_NO_SUCH_FILE: i32 = 0xC000_000F_u32 as i32;

    const STATUS_NOT_IMPLEMENTED: i32 = 0xC000_0002_u32 as i32;
    const STATUS_INVALID_INFO_CLASS: i32 = 0xC000_0003_u32 as i32;
    const STATUS_INVALID_PARAMETER: i32 = 0xC000_000D_u32 as i32;
    const STATUS_OBJECT_NAME_NOT_FOUND: i32 = 0xC000_0034_u32 as i32;
    const STATUS_OBJECT_PATH_NOT_FOUND: i32 = 0xC000_003A_u32 as i32;
    const STATUS_OBJECT_NAME_COLLISION: i32 = 0xC000_0035_u32 as i32;
    const STATUS_ACCESS_DENIED: i32 = 0xC000_0022_u32 as i32;
    const STATUS_SHARING_VIOLATION: i32 = 0xC000_0043_u32 as i32;
    const STATUS_NOT_SUPPORTED: i32 = 0xC000_00BB_u32 as i32;

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    #[repr(C)]
    struct ObjectAttributes {
        length: u32,
        root_directory: RawHandle,
        object_name: *const UnicodeString,
        attributes: u32,
        security_descriptor: *mut c_void,
        security_quality_of_service: *mut c_void,
    }

    #[repr(C)]
    struct IoStatusBlock {
        status_or_pointer: usize,
        information: usize,
    }

    #[repr(C)]
    #[derive(Debug)]
    pub(super) struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    #[repr(C)]
    #[derive(Debug)]
    pub(super) struct ByHandleFileInformation {
        dw_file_attributes: u32,
        ft_creation_time: FileTime,
        ft_last_access_time: FileTime,
        ft_last_write_time: FileTime,
        dw_volume_serial_number: u32,
        n_file_size_high: u32,
        n_file_size_low: u32,
        n_number_of_links: u32,
        n_file_index_high: u32,
        n_file_index_low: u32,
    }

    #[repr(C)]
    struct FileIdInfo {
        volume_serial_number: u64,
        file_id: [u8; 16],
    }

    #[repr(C)]
    struct FileCaseSensitiveInformation {
        flags: u32,
    }

    #[repr(C)]
    struct FileAttributeTagInfo {
        file_attributes: u32,
        reparse_tag: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *mut c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: RawHandle,
        ) -> RawHandle;
        fn GetDiskFreeSpaceExW(
            lp_directory_name: *const u16,
            lp_free_bytes_available_to_caller: *mut u64,
            lp_total_number_of_bytes: *mut u64,
            lp_total_number_of_free_bytes: *mut u64,
        ) -> i32;
        fn GetFinalPathNameByHandleW(
            h_file: RawHandle,
            lpsz_file_path: *mut u16,
            cch_file_path: u32,
            dw_flags: u32,
        ) -> u32;
        fn GetFileInformationByHandle(
            h_file: RawHandle,
            lp_file_information: *mut ByHandleFileInformation,
        ) -> i32;
        fn GetFileInformationByHandleEx(
            h_file: RawHandle,
            file_information_class: u32,
            lp_file_information: *mut c_void,
            dw_buffer_size: u32,
        ) -> i32;
        fn SetFileInformationByHandle(
            h_file: RawHandle,
            file_information_class: u32,
            lp_file_information: *const c_void,
            dw_buffer_size: u32,
        ) -> i32;
    }

    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtCreateFile(
            file_handle: *mut RawHandle,
            desired_access: u32,
            object_attributes: *const ObjectAttributes,
            io_status_block: *mut IoStatusBlock,
            allocation_size: *const i64,
            file_attributes: u32,
            share_access: u32,
            create_disposition: u32,
            create_options: u32,
            ea_buffer: *mut c_void,
            ea_length: u32,
        ) -> i32;
        fn NtQueryInformationFile(
            file_handle: RawHandle,
            io_status_block: *mut IoStatusBlock,
            file_information: *mut c_void,
            length: u32,
            file_information_class: u32,
        ) -> i32;
        fn NtSetInformationFile(
            file_handle: RawHandle,
            io_status_block: *mut IoStatusBlock,
            file_information: *const c_void,
            length: u32,
            file_information_class: u32,
        ) -> i32;
        fn NtQueryDirectoryFile(
            file_handle: RawHandle,
            event: RawHandle,
            apc_routine: *mut c_void,
            apc_context: *mut c_void,
            io_status_block: *mut IoStatusBlock,
            file_information: *mut c_void,
            length: u32,
            file_information_class: u32,
            return_single_entry: u8,
            file_name: *const UnicodeString,
            restart_scan: u8,
        ) -> i32;
        fn RtlNtStatusToDosError(status: i32) -> u32;
    }

    #[cfg_attr(test, allow(dead_code))]
    pub(super) struct AncestorGuard {
        // Ancestors kept alive without FILE_SHARE_DELETE across the operation (`FSG-06`).
        handles: Vec<OwnedHandle>,
    }

    impl AncestorGuard {
        fn new() -> Self {
            Self {
                handles: Vec::new(),
            }
        }

        fn push(&mut self, handle: OwnedHandle) {
            self.handles.push(handle);
        }

        pub(super) fn parent(&self, fallback: &OwnedHandle) -> RawHandle {
            self.handles
                .last()
                .map_or_else(|| fallback.as_raw_handle(), AsRawHandle::as_raw_handle)
        }
    }

    impl Drop for AncestorGuard {
        fn drop(&mut self) {
            while let Some(h) = self.handles.pop() {
                drop(h);
            }
        }
    }

    pub struct FsGateRoot {
        pub(super) root_handle: OwnedHandle,
        root_final_prefix: String,
        root_object_id: FileObjectId,
        root_path: PathBuf,
        allow_cloud_reparse: bool,
        quota_override: Option<DiskQuotaOverride>,
    }

    fn wide_nul(path: &Path) -> Vec<u16> {
        let mut out: Vec<u16> = path.as_os_str().encode_wide().collect();
        out.push(0);
        out
    }

    fn nt_error_to_fs_gate(status: i32, context: &str) -> FsGateError {
        if matches!(
            status,
            STATUS_OBJECT_NAME_NOT_FOUND | STATUS_OBJECT_PATH_NOT_FOUND
        ) {
            return FsGateError::NotFound(context.to_string());
        }
        if status == STATUS_OBJECT_NAME_COLLISION {
            return FsGateError::AlreadyExists(context.to_string());
        }
        if status == STATUS_SHARING_VIOLATION {
            return FsGateError::Io(io::Error::from_raw_os_error(32));
        }
        if status == STATUS_ACCESS_DENIED {
            return FsGateError::Io(io::Error::from_raw_os_error(5));
        }
        // SAFETY: `RtlNtStatusToDosError` takes an NTSTATUS by value cleanly.
        let win32 = unsafe { RtlNtStatusToDosError(status) };
        FsGateError::Io(io::Error::from_raw_os_error(win32 as i32))
    }

    fn final_path_by_handle(handle: RawHandle) -> Result<String, FsGateError> {
        let mut cap = 512u32;
        loop {
            let mut buf = vec![0u16; cap as usize];
            // SAFETY: `handle` is an open handle and `buf` holds `cap` u16 units.
            let needed = unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), cap, 0) };
            if needed == 0 {
                return Err(FsGateError::Io(io::Error::last_os_error()));
            }
            if needed < cap {
                return Ok(String::from_utf16_lossy(&buf[..needed as usize]));
            }
            cap = needed + 1;
        }
    }

    fn query_handle_info(
        handle: RawHandle,
    ) -> Result<(ByHandleFileInformation, FileObjectId), FsGateError> {
        // SAFETY: `handle` is an open handle and structs are zero-initialized POD.
        unsafe {
            let mut info: ByHandleFileInformation = zeroed();
            if GetFileInformationByHandle(handle, &mut info) == 0 {
                return Err(FsGateError::Io(io::Error::last_os_error()));
            }
            let mut fid: FileIdInfo = zeroed();
            let obj_id = if GetFileInformationByHandleEx(
                handle,
                FILE_ID_INFO_CLASS,
                (&mut fid as *mut FileIdInfo).cast::<c_void>(),
                size_of::<FileIdInfo>() as u32,
            ) != 0
            {
                FileObjectId {
                    volume_serial: fid.volume_serial_number,
                    file_id: u128::from_le_bytes(fid.file_id),
                    link_count: info.n_number_of_links,
                }
            } else {
                FileObjectId {
                    volume_serial: u64::from(info.dw_volume_serial_number),
                    file_id: (u128::from(info.n_file_index_high) << 32)
                        | u128::from(info.n_file_index_low),
                    link_count: info.n_number_of_links,
                }
            };
            Ok((info, obj_id))
        }
    }

    #[cfg_attr(test, allow(dead_code))]
    pub(super) fn interpret_case_sensitive_query(
        status: i32,
        flags: u32,
        label: &str,
    ) -> Result<(), FsGateError> {
        if status == 0 {
            if (flags & FLAG_CASE_SENSITIVE_DIR) != 0 {
                return Err(FsGateError::CaseSensitiveDirectoryNotAllowed(
                    label.to_string(),
                ));
            }
            return Ok(());
        }
        if matches!(
            status,
            STATUS_NOT_SUPPORTED
                | STATUS_INVALID_PARAMETER
                | STATUS_INVALID_INFO_CLASS
                | STATUS_NOT_IMPLEMENTED
        ) {
            return Ok(());
        }
        Err(nt_error_to_fs_gate(status, label))
    }

    fn check_dir_case_sensitivity(handle: RawHandle, label: &str) -> Result<(), FsGateError> {
        // SAFETY: `handle` is an open directory handle and `info` is stack POD.
        unsafe {
            let mut iosb: IoStatusBlock = zeroed();
            let mut info: FileCaseSensitiveInformation = zeroed();
            let st = NtQueryInformationFile(
                handle,
                &mut iosb,
                (&mut info as *mut FileCaseSensitiveInformation).cast::<c_void>(),
                size_of::<FileCaseSensitiveInformation>() as u32,
                FILE_CASE_SENSITIVE_INFO_CLASS,
            );
            interpret_case_sensitive_query(st, info.flags, label)
        }
    }

    fn normalize_root_prefix(raw_final: &str) -> String {
        if raw_final.ends_with('\\') {
            raw_final.to_string()
        } else {
            format!("{raw_final}\\")
        }
    }

    fn is_under_root_prefix(root_prefix: &str, candidate_final: &str) -> bool {
        let root_no_slash = root_prefix.trim_end_matches('\\');
        if candidate_final.eq_ignore_ascii_case(root_no_slash) {
            return true;
        }
        candidate_final.len() > root_prefix.len()
            && candidate_final
                .get(..root_prefix.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(root_prefix))
    }

    pub(super) fn nt_open_relative(
        parent_handle: RawHandle,
        component: &str,
        desired_access: u32,
        share_access: u32,
        create_disposition: u32,
        create_options: u32,
    ) -> Result<OwnedHandle, FsGateError> {
        let wchars: Vec<u16> = component.encode_utf16().collect();
        let byte_len = u16::try_from(wchars.len().saturating_mul(2))
            .map_err(|_| FsGateError::InvalidName("component exceeds u16 bytes".to_string()))?;
        let ustr = UnicodeString {
            length: byte_len,
            maximum_length: byte_len,
            buffer: wchars.as_ptr(),
        };
        let oa = ObjectAttributes {
            length: size_of::<ObjectAttributes>() as u32,
            root_directory: parent_handle,
            object_name: &ustr,
            attributes: OBJ_CASE_INSENSITIVE,
            security_descriptor: std::ptr::null_mut(),
            security_quality_of_service: std::ptr::null_mut(),
        };
        let mut handle: RawHandle = std::ptr::null_mut();
        // SAFETY: `wchars`, `ustr`, and `oa` remain live on stack across the synchronous `NtCreateFile` call.
        unsafe {
            let mut iosb: IoStatusBlock = zeroed();
            let status = NtCreateFile(
                &mut handle,
                desired_access,
                &oa,
                &mut iosb,
                std::ptr::null(),
                FILE_ATTRIBUTE_NORMAL,
                share_access,
                create_disposition,
                create_options,
                std::ptr::null_mut(),
                0,
            );
            if status != 0 {
                return Err(nt_error_to_fs_gate(status, component));
            }
            if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                return Err(FsGateError::Io(io::Error::other(
                    "NtCreateFile returned null/invalid handle",
                )));
            }
            Ok(OwnedHandle::from_raw_handle(handle))
        }
    }

    fn query_reparse_tag(handle: RawHandle) -> Option<u32> {
        // SAFETY: `handle` is an open handle and `FileAttributeTagInfo` is stack-allocated POD.
        unsafe {
            let mut info: FileAttributeTagInfo = zeroed();
            let ok = GetFileInformationByHandleEx(
                handle,
                FILE_ATTRIBUTE_TAG_INFO_CLASS,
                (&mut info as *mut FileAttributeTagInfo).cast::<c_void>(),
                size_of::<FileAttributeTagInfo>() as u32,
            );
            if ok != 0 {
                Some(info.reparse_tag)
            } else {
                None
            }
        }
    }

    pub(super) fn check_reparse_policy(
        tag: Option<u32>,
        label: &str,
        allow_cloud_reparse: bool,
        bypass: FsGateBypassFlags,
    ) -> Result<(), FsGateError> {
        if bypass.skip_reparse_check {
            return Ok(());
        }
        if let Some(reparse_tag) = tag
            && is_cloud_reparse_tag(reparse_tag)
        {
            if allow_cloud_reparse || bypass.skip_cloud_reparse_check {
                return Ok(());
            }
            return Err(FsGateError::CloudSyncedPlaceholderRejected {
                path: label.to_string(),
                reparse_tag,
            });
        }
        Err(FsGateError::ReparsePointRejected(label.to_string()))
    }

    pub(super) fn query_volume_space(path: &Path) -> Result<(u64, u64), FsGateError> {
        let mut cursor = Some(path);
        while let Some(dir) = cursor {
            if dir.exists() {
                let wide = wide_nul(dir);
                let mut available: u64 = 0;
                let mut total: u64 = 0;
                let mut total_free: u64 = 0;
                // SAFETY: `wide` is NUL-terminated UTF-16 and output pointers are valid stack locals.
                let ok = unsafe {
                    GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, &mut total, &mut total_free)
                };
                if ok != 0 {
                    return Ok((available, total));
                }
                return Err(FsGateError::Io(io::Error::last_os_error()));
            }
            cursor = dir.parent();
        }
        Err(FsGateError::NotFound(path.display().to_string()))
    }

    pub fn check_path_disk_reserve(
        path: &Path,
        write_bytes: u64,
        quota_override: Option<DiskQuotaOverride>,
        skip_check: bool,
    ) -> Result<DiskReserveStatus, FsGateError> {
        let (available_bytes, total_bytes) = match quota_override {
            Some(q) => (q.available_bytes, q.total_bytes),
            None => query_volume_space(path)?,
        };
        let required_reserve_bytes = compute_disk_reserve_bytes(total_bytes);
        let status = DiskReserveStatus {
            available_bytes,
            total_bytes,
            required_reserve_bytes,
        };
        if !skip_check && available_bytes.saturating_sub(write_bytes) < required_reserve_bytes {
            return Err(FsGateError::DiskReserveExhausted {
                available_bytes,
                required_reserve_bytes,
                write_bytes,
            });
        }
        Ok(status)
    }

    pub(super) fn validate_opened_handle(
        root: &FsGateRoot,
        handle: RawHandle,
        expected_component: Option<&str>,
        bypass: FsGateBypassFlags,
    ) -> Result<(ByHandleFileInformation, FileObjectId), FsGateError> {
        let (info, obj_id) = query_handle_info(handle)?;
        if !bypass.skip_reparse_check
            && (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            let tag = query_reparse_tag(handle);
            check_reparse_policy(
                tag,
                expected_component.unwrap_or("<root>"),
                root.allow_cloud_reparse,
                bypass,
            )?;
        }
        if obj_id.volume_serial != root.root_object_id.volume_serial {
            return Err(FsGateError::CrossVolumeRejected {
                expected: root.root_object_id.volume_serial,
                actual: obj_id.volume_serial,
            });
        }
        let final_path = final_path_by_handle(handle)?;
        if !bypass.skip_reparse_check && !is_under_root_prefix(&root.root_final_prefix, &final_path)
        {
            return Err(FsGateError::EscapedRoot(final_path));
        }
        if let Some(comp) = expected_component
            && !bypass.skip_reparse_check
            && !bypass.skip_name_check
        {
            let leaf = final_path.rsplit('\\').next().unwrap_or("");
            if !leaf.eq_ignore_ascii_case(comp) {
                return Err(FsGateError::InvalidName(format!(
                    "8.3 or aliased name `{comp}` resolved to `{leaf}`"
                )));
            }
        }
        if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0 && !bypass.skip_name_check {
            check_dir_case_sensitivity(handle, expected_component.unwrap_or("<root>"))?;
        }
        Ok((info, obj_id))
    }

    fn replace_by_handle(
        temp_handle: RawHandle,
        parent_handle: RawHandle,
        leaf_name: &str,
        replace_existing: bool,
    ) -> Result<(), FsGateError> {
        let name_utf16: Vec<u16> = leaf_name.encode_utf16().collect();
        let name_bytes_no_nul = u32::try_from(name_utf16.len() * 2)
            .map_err(|_| FsGateError::InvalidName("target name too long".to_string()))?;
        let ptr_align = size_of::<RawHandle>();
        let root_dir_offset = ptr_align;
        let name_len_offset = root_dir_offset + size_of::<RawHandle>();
        let header_size = name_len_offset + 4;
        let min_struct = (header_size + 2 + (ptr_align - 1)) & !(ptr_align - 1);
        let total_bytes = (header_size + name_utf16.len() * 2).max(min_struct);
        let qwords = total_bytes.div_ceil(8);
        let mut buf = vec![0u64; qwords];
        let raw_bytes = buf.as_mut_ptr().cast::<u8>();
        // SAFETY: `buf` is zero-initialized, pointer-aligned (`div_ceil(8)`), and sized >= `min_struct` &
        // `header_size + FileNameLength` matching NT `FILE_RENAME_INFORMATION`.
        unsafe {
            *raw_bytes = if replace_existing { 1u8 } else { 0u8 };
            std::ptr::write_unaligned(
                raw_bytes.add(root_dir_offset).cast::<RawHandle>(),
                parent_handle,
            );
            std::ptr::write_unaligned(
                raw_bytes.add(name_len_offset).cast::<u32>(),
                name_bytes_no_nul,
            );
            std::ptr::copy_nonoverlapping(
                name_utf16.as_ptr().cast::<u8>(),
                raw_bytes.add(header_size),
                name_utf16.len() * 2,
            );
            let mut iosb: IoStatusBlock = zeroed();
            let status = NtSetInformationFile(
                temp_handle,
                &mut iosb,
                raw_bytes.cast::<c_void>(),
                total_bytes as u32,
                NT_FILE_RENAME_INFORMATION_CLASS,
            );
            if status != 0 {
                return Err(nt_error_to_fs_gate(status, leaf_name));
            }
        }
        Ok(())
    }

    impl FsGateRoot {
        pub fn open(root: impl AsRef<Path>) -> Result<Self, FsGateError> {
            Self::open_with_options(root, false, None)
        }

        pub fn open_with_options(
            root: impl AsRef<Path>,
            allow_cloud_reparse: bool,
            quota_override: Option<DiskQuotaOverride>,
        ) -> Result<Self, FsGateError> {
            let root = root.as_ref();
            let wide = wide_nul(root);
            // SAFETY: `wide` is NUL-terminated UTF-16. Handle is checked before wrapping in `OwnedHandle`.
            let handle = unsafe {
                let raw = CreateFileW(
                    wide.as_ptr(),
                    FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    std::ptr::null_mut(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                    std::ptr::null_mut(),
                );
                if raw == INVALID_HANDLE_VALUE || raw.is_null() {
                    let err = io::Error::last_os_error();
                    return Err(if err.kind() == io::ErrorKind::NotFound {
                        FsGateError::NotFound(root.display().to_string())
                    } else {
                        FsGateError::Io(err)
                    });
                }
                OwnedHandle::from_raw_handle(raw)
            };
            let (info, root_object_id) = query_handle_info(handle.as_raw_handle())?;
            if (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                let tag = query_reparse_tag(handle.as_raw_handle());
                check_reparse_policy(
                    tag,
                    &root.display().to_string(),
                    allow_cloud_reparse,
                    FsGateBypassFlags::default(),
                )?;
            }
            if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) == 0 {
                return Err(FsGateError::NotADirectory(root.display().to_string()));
            }
            check_dir_case_sensitivity(handle.as_raw_handle(), &root.display().to_string())?;
            let root_final = final_path_by_handle(handle.as_raw_handle())?;
            Ok(Self {
                root_handle: handle,
                root_final_prefix: normalize_root_prefix(&root_final),
                root_object_id,
                root_path: root.to_path_buf(),
                allow_cloud_reparse,
                quota_override,
            })
        }

        pub fn with_quota_override(mut self, quota_override: Option<DiskQuotaOverride>) -> Self {
            self.quota_override = quota_override;
            self
        }

        pub fn check_disk_reserve(
            &self,
            write_bytes: u64,
        ) -> Result<DiskReserveStatus, FsGateError> {
            self.check_disk_reserve_impl(write_bytes, FsGateBypassFlags::default())
        }

        pub(crate) fn check_disk_reserve_impl(
            &self,
            write_bytes: u64,
            bypass: FsGateBypassFlags,
        ) -> Result<DiskReserveStatus, FsGateError> {
            check_path_disk_reserve(
                &self.root_path,
                write_bytes,
                self.quota_override,
                bypass.skip_disk_reserve_check,
            )
        }

        pub fn root_path(&self) -> &Path {
            &self.root_path
        }

        pub fn root_object_id(&self) -> FileObjectId {
            self.root_object_id
        }

        pub(super) fn walk_parents(
            &self,
            parents: &[String],
            create_missing: bool,
            bypass: FsGateBypassFlags,
        ) -> Result<AncestorGuard, FsGateError> {
            let mut guard = AncestorGuard::new();
            let dir_share = if bypass.allow_ancestor_delete_share {
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
            } else {
                FILE_SHARE_READ | FILE_SHARE_WRITE
            };
            let reparse_opt = if bypass.skip_reparse_check {
                0
            } else {
                FILE_OPEN_REPARSE_POINT
            };
            let disp = if create_missing {
                crate_or_open_disposition()
            } else {
                FILE_OPEN
            };
            for comp in parents {
                let parent_raw = guard.parent(&self.root_handle);
                let dir_handle = nt_open_relative(
                    parent_raw,
                    comp,
                    FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                    dir_share,
                    disp,
                    FILE_DIRECTORY_FILE | reparse_opt | FILE_SYNCHRONOUS_IO_NONALERT,
                )?;
                let (info, _) =
                    validate_opened_handle(self, dir_handle.as_raw_handle(), Some(comp), bypass)?;
                if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) == 0 {
                    return Err(FsGateError::NotADirectory(comp.clone()));
                }
                guard.push(dir_handle);
            }
            Ok(guard)
        }

        fn stat_leaf_under(
            &self,
            parent_handle: RawHandle,
            leaf: &str,
            bypass: FsGateBypassFlags,
        ) -> Result<Option<(ByHandleFileInformation, FileObjectId)>, FsGateError> {
            let reparse_opt = if bypass.skip_reparse_check {
                0
            } else {
                FILE_OPEN_REPARSE_POINT
            };
            match nt_open_relative(
                parent_handle,
                leaf,
                FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                FILE_OPEN,
                reparse_opt | FILE_SYNCHRONOUS_IO_NONALERT,
            ) {
                Ok(h) => {
                    let info_pair =
                        validate_opened_handle(self, h.as_raw_handle(), Some(leaf), bypass)?;
                    Ok(Some(info_pair))
                }
                Err(FsGateError::NotFound(_)) => Ok(None),
                Err(other) => Err(other),
            }
        }

        pub fn stat_object(&self, rel_path: &str) -> Result<Option<FileObjectId>, FsGateError> {
            self.stat_object_impl(rel_path, FsGateBypassFlags::default())
        }

        pub fn stat_metadata(
            &self,
            rel_path: &str,
        ) -> Result<Option<FsGateMetadata>, FsGateError> {
            let trimmed = rel_path.trim();
            if trimmed.is_empty() || trimmed == "." {
                let (info, object_id) = validate_opened_handle(
                    self,
                    self.root_handle.as_raw_handle(),
                    None,
                    FsGateBypassFlags::default(),
                )?;
                return Ok(Some(file_info_to_metadata(info, object_id)));
            }
            let (parents, leaf) = parse_relative_components(rel_path, false)?;
            let guard = match self.walk_parents(&parents, false, FsGateBypassFlags::default()) {
                Ok(g) => g,
                Err(FsGateError::NotFound(_)) => return Ok(None),
                Err(err) => return Err(err),
            };
            let parent_raw = guard.parent(&self.root_handle);
            Ok(self
                .stat_leaf_under(parent_raw, &leaf, FsGateBypassFlags::default())?
                .map(|(info, object_id)| file_info_to_metadata(info, object_id)))
        }

        pub fn create_directory(&self, rel_path: &str) -> Result<FileObjectId, FsGateError> {
            self.create_directory_impl(rel_path, FsGateBypassFlags::default())
        }

        pub(crate) fn create_directory_impl(
            &self,
            rel_path: &str,
            bypass: FsGateBypassFlags,
        ) -> Result<FileObjectId, FsGateError> {
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let mut all_parts = parents;
            all_parts.push(leaf);
            let guard = self.walk_parents(&all_parts, true, bypass)?;
            let dir_raw = guard.parent(&self.root_handle);
            let (_, obj_id) = validate_opened_handle(
                self,
                dir_raw,
                all_parts.last().map(String::as_str),
                bypass,
            )?;
            Ok(obj_id)
        }

        pub fn list_directory(
            &self,
            rel_path: &str,
        ) -> Result<Vec<FsGateDirEntry>, FsGateError> {
            self.list_directory_impl(rel_path, FsGateBypassFlags::default())
        }

        pub(crate) fn list_directory_impl(
            &self,
            rel_path: &str,
            bypass: FsGateBypassFlags,
        ) -> Result<Vec<FsGateDirEntry>, FsGateError> {
            let trimmed = rel_path.trim();
            let (_guard, leaf_name) = if trimmed.is_empty() || trimmed == "." {
                (None, None)
            } else {
                let (parents, leaf) =
                    parse_relative_components(rel_path, bypass.skip_name_check)?;
                let mut all_parts = parents;
                all_parts.push(leaf.clone());
                let guard = self.walk_parents(&all_parts, false, bypass)?;
                (Some(guard), Some(leaf))
            };
            let target_raw = if let Some(ref g) = _guard {
                g.parent(&self.root_handle)
            } else {
                self.root_handle.as_raw_handle()
            };
            let (info, _) =
                validate_opened_handle(self, target_raw, leaf_name.as_deref(), bypass)?;
            if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) == 0 {
                return Err(FsGateError::NotADirectory(rel_path.to_string()));
            }
            let mut entries = query_directory_entries(target_raw)?;
            entries.sort_by(|a, b| a.name.cmp(&b.name));
            Ok(entries)
        }

        pub(crate) fn stat_object_impl(
            &self,
            rel_path: &str,
            bypass: FsGateBypassFlags,
        ) -> Result<Option<FileObjectId>, FsGateError> {
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let guard = match self.walk_parents(&parents, false, bypass) {
                Ok(g) => g,
                Err(FsGateError::NotFound(_)) => return Ok(None),
                Err(err) => return Err(err),
            };
            let parent_raw = guard.parent(&self.root_handle);
            Ok(self
                .stat_leaf_under(parent_raw, &leaf, bypass)?
                .map(|(_, id)| id))
        }

        pub fn read_bytes(
            &self,
            rel_path: &str,
            reject_hardlinks: bool,
        ) -> Result<(Vec<u8>, FileObjectId), FsGateError> {
            self.read_bytes_impl(rel_path, reject_hardlinks, FsGateBypassFlags::default())
        }

        pub(crate) fn read_bytes_impl(
            &self,
            rel_path: &str,
            reject_hardlinks: bool,
            bypass: FsGateBypassFlags,
        ) -> Result<(Vec<u8>, FileObjectId), FsGateError> {
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let _guard = self.walk_parents(&parents, false, bypass)?;
            let parent_raw = _guard.parent(&self.root_handle);
            let reparse_opt = if bypass.skip_reparse_check {
                0
            } else {
                FILE_OPEN_REPARSE_POINT
            };
            let file_handle = nt_open_relative(
                parent_raw,
                &leaf,
                FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                FILE_SHARE_READ,
                FILE_OPEN,
                FILE_NON_DIRECTORY_FILE | reparse_opt | FILE_SYNCHRONOUS_IO_NONALERT,
            )?;
            let (info, obj_id) =
                validate_opened_handle(self, file_handle.as_raw_handle(), Some(&leaf), bypass)?;
            if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
                return Err(FsGateError::NotAFile(rel_path.to_string()));
            }
            if reject_hardlinks && !bypass.skip_hardlink_check && obj_id.link_count > 1 {
                return Err(FsGateError::HardlinkRejected {
                    link_count: obj_id.link_count,
                });
            }
            let mut file = File::from(file_handle);
            let mut buf = Vec::new();
            file.read_to_end(&mut buf)?;
            Ok((buf, obj_id))
        }

        pub fn write_atomic(
            &self,
            rel_path: &str,
            bytes: &[u8],
            expected_preimage: Option<FileObjectId>,
        ) -> Result<FsGateWriteReceipt, FsGateError> {
            self.write_atomic_impl(
                rel_path,
                bytes,
                expected_preimage,
                FsGateBypassFlags::default(),
                || {},
            )
        }

        pub(crate) fn write_atomic_impl<F: FnOnce()>(
            &self,
            rel_path: &str,
            bytes: &[u8],
            expected_preimage: Option<FileObjectId>,
            bypass: FsGateBypassFlags,
            before_replace_hook: F,
        ) -> Result<FsGateWriteReceipt, FsGateError> {
            self.check_disk_reserve_impl(bytes.len() as u64, bypass)?;
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let _guard = self.walk_parents(&parents, true, bypass)?;
            let parent_raw = _guard.parent(&self.root_handle);

            let initial_target = self.stat_leaf_under(parent_raw, &leaf, bypass)?;
            let initial_preimage = match initial_target {
                Some((info, id)) => {
                    if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
                        return Err(FsGateError::NotAFile(rel_path.to_string()));
                    }
                    Some(id)
                }
                None => None,
            };
            if let Some(expected) = expected_preimage
                && initial_preimage != Some(expected)
            {
                return Err(FsGateError::TargetChangedBeforeReplace(
                    rel_path.to_string(),
                ));
            }

            let temp_name = temp_file_name()?;
            let reparse_opt = if bypass.skip_reparse_check {
                0
            } else {
                FILE_OPEN_REPARSE_POINT
            };
            let temp_handle = nt_open_relative(
                parent_raw,
                &temp_name,
                FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | DELETE | SYNCHRONIZE,
                FILE_SHARE_READ,
                FILE_CREATE,
                FILE_NON_DIRECTORY_FILE | reparse_opt | FILE_SYNCHRONOUS_IO_NONALERT,
            )?;

            let write_res: Result<FsGateWriteReceipt, FsGateError> = (|| {
                let mut temp_file = File::from(temp_handle);
                temp_file.write_all(bytes)?;
                temp_file.sync_all()?;
                let (_, staged_object_id) = query_handle_info(temp_file.as_raw_handle())?;

                before_replace_hook();

                if !bypass.skip_final_object_id_recheck {
                    if let Some(expected_id) = initial_preimage {
                        // Lock existing target exclusively (`share_access = 0`) to inspect pre-image
                        // object id and reparse/name status right before atomic replace.
                        let target_lock = match nt_open_relative(
                            parent_raw,
                            &leaf,
                            FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                            0,
                            FILE_OPEN,
                            reparse_opt | FILE_SYNCHRONOUS_IO_NONALERT,
                        ) {
                            Ok(h) => h,
                            Err(FsGateError::NotFound(_)) => {
                                return Err(FsGateError::TargetChangedBeforeReplace(
                                    rel_path.to_string(),
                                ));
                            }
                            Err(err) => return Err(err),
                        };
                        let (info, current_id) = validate_opened_handle(
                            self,
                            target_lock.as_raw_handle(),
                            Some(&leaf),
                            bypass,
                        )?;
                        if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
                            return Err(FsGateError::NotAFile(rel_path.to_string()));
                        }
                        if current_id != expected_id {
                            return Err(FsGateError::TargetChangedBeforeReplace(
                                rel_path.to_string(),
                            ));
                        }
                    } else if self.stat_leaf_under(parent_raw, &leaf, bypass)?.is_some() {
                        return Err(FsGateError::TargetChangedBeforeReplace(
                            rel_path.to_string(),
                        ));
                    }
                }

                // When creating a new file (`initial_preimage == None`), `replace_existing = false`
                // ensures NTFS fails closed on any concurrent racer (`AlreadyExists`) instead of clobbering.
                let replace_existing = initial_preimage.is_some();
                replace_by_handle(
                    temp_file.as_raw_handle(),
                    parent_raw,
                    &leaf,
                    replace_existing,
                )?;
                let (_, post_object_id) = query_handle_info(temp_file.as_raw_handle())?;
                if post_object_id.file_id != staged_object_id.file_id {
                    return Err(FsGateError::TargetChangedBeforeReplace(
                        rel_path.to_string(),
                    ));
                }
                Ok(FsGateWriteReceipt {
                    preimage_object_id: initial_preimage,
                    staged_object_id,
                    post_object_id,
                })
            })();

            if write_res.is_err()
                && let Ok(cleanup) = nt_open_relative(
                    parent_raw,
                    &temp_name,
                    DELETE | SYNCHRONIZE,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    FILE_OPEN,
                    FILE_NON_DIRECTORY_FILE
                        | FILE_OPEN_REPARSE_POINT
                        | FILE_SYNCHRONOUS_IO_NONALERT,
                )
            {
                let _ = mark_delete_on_close(cleanup.as_raw_handle());
            }
            write_res
        }

        pub fn write_in_place_checked(
            &self,
            rel_path: &str,
            bytes: &[u8],
        ) -> Result<FileObjectId, FsGateError> {
            self.write_in_place_checked_impl(rel_path, bytes, FsGateBypassFlags::default())
        }

        pub(crate) fn write_in_place_checked_impl(
            &self,
            rel_path: &str,
            bytes: &[u8],
            bypass: FsGateBypassFlags,
        ) -> Result<FileObjectId, FsGateError> {
            self.check_disk_reserve_impl(bytes.len() as u64, bypass)?;
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let _guard = self.walk_parents(&parents, false, bypass)?;
            let parent_raw = _guard.parent(&self.root_handle);
            let reparse_opt = if bypass.skip_reparse_check {
                0
            } else {
                FILE_OPEN_REPARSE_POINT
            };
            let disposition = if bypass.truncate_before_validate {
                FILE_OVERWRITE
            } else {
                FILE_OPEN
            };
            let handle = nt_open_relative(
                parent_raw,
                &leaf,
                FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                0,
                disposition,
                FILE_NON_DIRECTORY_FILE | reparse_opt | FILE_SYNCHRONOUS_IO_NONALERT,
            )?;
            let (info, obj_id) =
                validate_opened_handle(self, handle.as_raw_handle(), Some(&leaf), bypass)?;
            if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
                return Err(FsGateError::NotAFile(rel_path.to_string()));
            }
            if !bypass.skip_hardlink_check && obj_id.link_count > 1 {
                return Err(FsGateError::HardlinkRejected {
                    link_count: obj_id.link_count,
                });
            }
            let mut file = File::from(handle);
            file.set_len(0)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            let (_, updated) = query_handle_info(file.as_raw_handle())?;
            Ok(updated)
        }

        pub fn rename_within_root(
            &self,
            from_rel: &str,
            to_rel: &str,
            replace_existing: bool,
        ) -> Result<FileObjectId, FsGateError> {
            self.rename_within_root_impl(
                from_rel,
                to_rel,
                replace_existing,
                FsGateBypassFlags::default(),
            )
        }

        pub(crate) fn rename_within_root_impl(
            &self,
            from_rel: &str,
            to_rel: &str,
            replace_existing: bool,
            bypass: FsGateBypassFlags,
        ) -> Result<FileObjectId, FsGateError> {
            let (from_parents, from_leaf) =
                parse_relative_components(from_rel, bypass.skip_name_check)?;
            let (to_parents, to_leaf) = parse_relative_components(to_rel, bypass.skip_name_check)?;
            let _from_guard = self.walk_parents(&from_parents, false, bypass)?;
            let _to_guard = self.walk_parents(&to_parents, true, bypass)?;
            let from_parent_raw = _from_guard.parent(&self.root_handle);
            let to_parent_raw = _to_guard.parent(&self.root_handle);

            // Always validate destination leaf even when `replace_existing == true` (`FSG-07` / `P1 #4`).
            if self
                .stat_leaf_under(to_parent_raw, &to_leaf, bypass)?
                .is_some()
                && !replace_existing
            {
                return Err(FsGateError::AlreadyExists(to_rel.to_string()));
            }

            let reparse_opt = if bypass.skip_reparse_check {
                0
            } else {
                FILE_OPEN_REPARSE_POINT
            };
            let src_handle = nt_open_relative(
                from_parent_raw,
                &from_leaf,
                DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                0,
                FILE_OPEN,
                FILE_NON_DIRECTORY_FILE | reparse_opt | FILE_SYNCHRONOUS_IO_NONALERT,
            )?;
            validate_opened_handle(self, src_handle.as_raw_handle(), Some(&from_leaf), bypass)?;
            if self
                .stat_leaf_under(to_parent_raw, &to_leaf, bypass)?
                .is_some()
                && !replace_existing
            {
                return Err(FsGateError::AlreadyExists(to_rel.to_string()));
            }
            replace_by_handle(
                src_handle.as_raw_handle(),
                to_parent_raw,
                &to_leaf,
                replace_existing,
            )?;
            let (_, post_id) = query_handle_info(src_handle.as_raw_handle())?;
            Ok(post_id)
        }

        pub fn delete_file(
            &self,
            rel_path: &str,
            expected_preimage: Option<FileObjectId>,
        ) -> Result<(), FsGateError> {
            self.delete_file_impl(rel_path, expected_preimage, FsGateBypassFlags::default())
        }

        pub(crate) fn delete_file_impl(
            &self,
            rel_path: &str,
            expected_preimage: Option<FileObjectId>,
            bypass: FsGateBypassFlags,
        ) -> Result<(), FsGateError> {
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let _guard = self.walk_parents(&parents, false, bypass)?;
            let parent_raw = _guard.parent(&self.root_handle);
            let reparse_opt = if bypass.skip_reparse_check {
                0
            } else {
                FILE_OPEN_REPARSE_POINT
            };
            let handle = nt_open_relative(
                parent_raw,
                &leaf,
                DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                0,
                FILE_OPEN,
                FILE_NON_DIRECTORY_FILE | reparse_opt | FILE_SYNCHRONOUS_IO_NONALERT,
            )?;
            let (info, obj_id) =
                validate_opened_handle(self, handle.as_raw_handle(), Some(&leaf), bypass)?;
            if (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
                return Err(FsGateError::NotAFile(rel_path.to_string()));
            }
            if let Some(expected) = expected_preimage
                && !bypass.skip_final_object_id_recheck
                && obj_id != expected
            {
                return Err(FsGateError::TargetChangedBeforeReplace(
                    rel_path.to_string(),
                ));
            }
            mark_delete_on_close(handle.as_raw_handle())
        }
    }

    const fn filetime_to_epoch_ms(ft: &FileTime) -> Option<u64> {
        const WINDOWS_TO_UNIX_100NS: u64 = 116_444_736_000_000_000;
        let ticks = ((ft.dw_high_date_time as u64) << 32) | (ft.dw_low_date_time as u64);
        if ticks < WINDOWS_TO_UNIX_100NS {
            None
        } else {
            Some((ticks - WINDOWS_TO_UNIX_100NS) / 10_000)
        }
    }

    fn file_info_to_metadata(info: ByHandleFileInformation, object_id: FileObjectId) -> FsGateMetadata {
        let is_dir = (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        let size_bytes = if is_dir {
            0
        } else {
            (u64::from(info.n_file_size_high) << 32) | u64::from(info.n_file_size_low)
        };
        FsGateMetadata {
            object_id,
            is_dir,
            is_file: !is_dir,
            size_bytes,
            modified_epoch_ms: filetime_to_epoch_ms(&info.ft_last_write_time),
        }
    }

    fn query_directory_entries(dir_handle: RawHandle) -> Result<Vec<FsGateDirEntry>, FsGateError> {
        let mut buf = vec![0u8; 64 * 1024];
        let mut entries = Vec::new();
        let mut restart_scan: u8 = 1;
        loop {
            // SAFETY: `dir_handle` is an open directory handle with `FILE_LIST_DIRECTORY` access
            // and `buf` is a contiguous writable byte buffer of `buf.len()` bytes.
            let (status, iosb) = unsafe {
                let mut iosb: IoStatusBlock = zeroed();
                let status = NtQueryDirectoryFile(
                    dir_handle,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    &mut iosb,
                    buf.as_mut_ptr().cast::<c_void>(),
                    buf.len() as u32,
                    NT_FILE_DIRECTORY_INFO_CLASS,
                    0,
                    std::ptr::null(),
                    restart_scan,
                );
                (status, iosb)
            };
            restart_scan = 0;
            if status == STATUS_NO_MORE_FILES || status == STATUS_NO_SUCH_FILE {
                break;
            }
            if status != 0 {
                return Err(nt_error_to_fs_gate(status, "list_directory"));
            }
            let filled = iosb.information.min(buf.len());
            if filled < 64 {
                break;
            }
            let mut offset = 0usize;
            while offset + 64 <= filled {
                let entry_slice = &buf[offset..filled];
                let next_offset =
                    u32::from_le_bytes(entry_slice[0..4].try_into().unwrap_or([0; 4])) as usize;
                let end_of_file =
                    i64::from_le_bytes(entry_slice[40..48].try_into().unwrap_or([0; 8]));
                let file_attributes =
                    u32::from_le_bytes(entry_slice[56..60].try_into().unwrap_or([0; 4]));
                let file_name_len =
                    u32::from_le_bytes(entry_slice[60..64].try_into().unwrap_or([0; 4])) as usize;
                let name_start = offset + 64;
                let name_end = name_start.saturating_add(file_name_len);
                if name_end <= filled {
                    let utf16_len = file_name_len / 2;
                    let mut units = Vec::with_capacity(utf16_len);
                    for i in 0..utf16_len {
                        let lo = buf[name_start + i * 2];
                        let hi = buf[name_start + i * 2 + 1];
                        units.push(u16::from_le_bytes([lo, hi]));
                    }
                    let name = String::from_utf16_lossy(&units);
                    if name != "." && name != ".." {
                        let is_dir = (file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                        let is_reparse_point =
                            (file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
                        entries.push(FsGateDirEntry {
                            name,
                            is_dir,
                            is_file: !is_dir && !is_reparse_point,
                            is_reparse_point,
                            size_bytes: if is_dir || end_of_file < 0 {
                                0
                            } else {
                                end_of_file as u64
                            },
                        });
                    }
                }
                if next_offset == 0 || next_offset > filled - offset {
                    break;
                }
                offset += next_offset;
            }
        }
        Ok(entries)
    }

    const fn crate_or_open_disposition() -> u32 {
        3 // FILE_OPEN_IF
    }

    #[repr(C)]
    struct FileDispositionInfo {
        delete_file: u8,
    }

    const FILE_DISPOSITION_INFO_CLASS: u32 = 4;

    fn mark_delete_on_close(handle: RawHandle) -> Result<(), FsGateError> {
        let info = FileDispositionInfo { delete_file: 1 };
        // SAFETY: `handle` was opened with `DELETE` access and `info` is 1-byte POD.
        let ok = unsafe {
            SetFileInformationByHandle(
                handle,
                FILE_DISPOSITION_INFO_CLASS,
                (&info as *const FileDispositionInfo).cast::<c_void>(),
                size_of::<FileDispositionInfo>() as u32,
            )
        };
        if ok == 0 {
            return Err(FsGateError::Io(io::Error::last_os_error()));
        }
        Ok(())
    }
}

#[cfg(unix)]
mod platform {
    use super::{
        DiskQuotaOverride, DiskReserveStatus, FileObjectId, FsGateBypassFlags, FsGateDirEntry,
        FsGateError, FsGateMetadata, FsGateWriteReceipt, compute_disk_reserve_bytes,
        parse_relative_components, temp_file_name,
    };
    use std::ffi::CString;
    use std::fs::File;
    use std::io::{self, Read as _, Write as _};
    use std::os::unix::ffi::OsStrExt as _;
    use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd, RawFd};
    use std::path::{Path, PathBuf};

    const O_RDONLY: i32 = 0;
    const O_WRONLY: i32 = 1;
    const O_RDWR: i32 = 2;
    const O_CREAT: i32 = 0o100;
    const O_EXCL: i32 = 0o200;
    const O_TRUNC: i32 = 0o1000;
    const O_CLOEXEC: i32 = 0o2000000;
    const O_DIRECTORY: i32 = 0o200000;
    const O_NOFOLLOW: i32 = 0o400000;
    #[cfg(target_os = "macos")]
    const O_NONBLOCK: i32 = 0x0004;
    #[cfg(not(target_os = "macos"))]
    const O_NONBLOCK: i32 = 0o4000;
    #[cfg(target_os = "macos")]
    const ELOOP_ERRNO: i32 = 62;
    #[cfg(not(target_os = "macos"))]
    const ELOOP_ERRNO: i32 = 40;

    #[repr(C)]
    struct RawDir {
        _private: [u8; 0],
    }

    #[cfg(target_os = "macos")]
    #[repr(C)]
    struct RawDirent {
        d_ino: u64,
        d_seekoff: u64,
        d_reclen: u16,
        d_namlen: u16,
        d_type: u8,
        d_name: [u8; 1024],
    }

    #[cfg(not(target_os = "macos"))]
    #[repr(C)]
    struct RawDirent {
        d_ino: u64,
        d_off: i64,
        d_reclen: u16,
        d_type: u8,
        d_name: [u8; 256],
    }

    struct DirGuard(*mut RawDir);

    impl Drop for DirGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was opened via `fdopendir`.
                unsafe {
                    closedir(self.0);
                }
            }
        }
    }

    unsafe extern "C" {
        fn open(path: *const i8, oflag: i32, ...) -> i32;
        fn openat(dirfd: i32, pathname: *const i8, flags: i32, ...) -> i32;
        fn mkdirat(dirfd: i32, pathname: *const i8, mode: u32) -> i32;
        fn linkat(
            olddirfd: i32,
            oldpath: *const i8,
            newdirfd: i32,
            newpath: *const i8,
            flags: i32,
        ) -> i32;
        fn renameat(olddirfd: i32, oldpath: *const i8, newdirfd: i32, newpath: *const i8) -> i32;
        fn unlinkat(dirfd: i32, pathname: *const i8, flags: i32) -> i32;
        fn fdopendir(fd: i32) -> *mut RawDir;
        fn readdir(dirp: *mut RawDir) -> *mut RawDirent;
        fn closedir(dirp: *mut RawDir) -> i32;
    }

    fn fd_stat(fd: RawFd) -> Result<(bool, FileObjectId), FsGateError> {
        // Fallback through `std::fs::File` metadata would consume `OwnedFd`; query via `/proc` or `stat`.
        use std::os::unix::fs::MetadataExt as _;
        let duped = unsafe { libc_dup(fd)? };
        let f = File::from(duped);
        let meta = f.metadata()?;
        let id = FileObjectId {
            volume_serial: meta.dev(),
            file_id: u128::from(meta.ino()),
            link_count: meta.nlink() as u32,
        };
        Ok((meta.is_dir(), id))
    }

    fn libc_dup(fd: RawFd) -> io::Result<OwnedFd> {
        unsafe extern "C" {
            fn dup(oldfd: i32) -> i32;
        }
        // SAFETY: `fd` is an open file descriptor owned by the caller.
        let new_fd = unsafe { dup(fd) };
        if new_fd < 0 {
            Err(io::Error::last_os_error())
        } else {
            // SAFETY: `new_fd` is newly created and owned.
            Ok(unsafe { OwnedFd::from_raw_fd(new_fd) })
        }
    }

    pub struct FsGateRoot {
        root_fd: OwnedFd,
        root_object_id: FileObjectId,
        root_path: PathBuf,
        #[allow(dead_code)]
        allow_cloud_reparse: bool,
        quota_override: Option<DiskQuotaOverride>,
    }

    #[cfg(all(target_os = "linux", target_pointer_width = "64"))]
    #[repr(C)]
    #[derive(Default)]
    struct StatVfs {
        f_bsize: u64,
        f_frsize: u64,
        f_blocks: u64,
        f_bfree: u64,
        f_bavail: u64,
        f_files: u64,
        f_ffree: u64,
        f_favail: u64,
        f_fsid: u64,
        f_flag: u64,
        f_namemax: u64,
        __f_spare: [i32; 6],
    }

    #[cfg(all(target_os = "macos", target_pointer_width = "64"))]
    #[repr(C)]
    #[derive(Default)]
    struct StatVfs {
        f_bsize: u64,
        f_frsize: u64,
        f_blocks: u32,
        f_bfree: u32,
        f_bavail: u32,
        f_files: u32,
        f_ffree: u32,
        f_favail: u32,
        f_fsid: u64,
        f_flag: u64,
        f_namemax: u64,
    }

    #[cfg(all(
        any(target_os = "linux", target_os = "macos"),
        target_pointer_width = "64"
    ))]
    fn query_unix_volume_space(path: &Path) -> Result<DiskQuotaOverride, FsGateError> {
        unsafe extern "C" {
            fn statvfs(path: *const i8, buf: *mut StatVfs) -> i32;
        }
        let mut probe_path = if path.as_os_str().is_empty() {
            PathBuf::from(".")
        } else {
            path.to_path_buf()
        };
        while !probe_path.exists() {
            let Some(parent) = probe_path.parent() else {
                break;
            };
            if parent.as_os_str().is_empty() {
                probe_path = PathBuf::from(".");
                break;
            }
            probe_path = parent.to_path_buf();
        }
        let c_path = CString::new(probe_path.as_os_str().as_bytes())
            .map_err(|_| FsGateError::InvalidPath("NUL byte in path".to_string()))?;
        let mut buf = StatVfs::default();
        // SAFETY: `c_path` is a valid NUL-terminated string and `buf` is a zeroed `StatVfs` struct.
        let rc = unsafe { statvfs(c_path.as_ptr(), &mut buf as *mut StatVfs) };
        if rc != 0 {
            return Err(FsGateError::Io(io::Error::last_os_error()));
        }
        let bsize = if buf.f_frsize > 0 {
            buf.f_frsize
        } else {
            buf.f_bsize
        };
        Ok(DiskQuotaOverride {
            available_bytes: u64::from(buf.f_bavail).saturating_mul(bsize),
            total_bytes: u64::from(buf.f_blocks).saturating_mul(bsize),
        })
    }

    #[cfg(not(all(
        any(target_os = "linux", target_os = "macos"),
        target_pointer_width = "64"
    )))]
    fn query_unix_volume_space(_path: &Path) -> Result<DiskQuotaOverride, FsGateError> {
        Err(FsGateError::Io(io::Error::new(
            io::ErrorKind::Unsupported,
            "volume disk reserve check unsupported on this Unix target without quota_override",
        )))
    }

    pub fn check_path_disk_reserve(
        path: &Path,
        write_bytes: u64,
        quota_override: Option<DiskQuotaOverride>,
        skip_check: bool,
    ) -> Result<DiskReserveStatus, FsGateError> {
        let quota = match quota_override {
            Some(q) => q,
            None => query_unix_volume_space(path)?,
        };
        let required_reserve_bytes = compute_disk_reserve_bytes(quota.total_bytes);
        if !skip_check && quota.available_bytes.saturating_sub(write_bytes) < required_reserve_bytes
        {
            return Err(FsGateError::DiskReserveExhausted {
                available_bytes: quota.available_bytes,
                required_reserve_bytes,
                write_bytes,
            });
        }
        Ok(DiskReserveStatus {
            available_bytes: quota.available_bytes,
            total_bytes: quota.total_bytes,
            required_reserve_bytes,
        })
    }

    fn cstr(s: &str) -> Result<CString, FsGateError> {
        CString::new(s).map_err(|_| FsGateError::InvalidName("NUL byte in name".to_string()))
    }

    fn open_dir_at(
        dirfd: RawFd,
        comp: &str,
        create: bool,
        bypass: FsGateBypassFlags,
    ) -> Result<OwnedFd, FsGateError> {
        let cname = cstr(comp)?;
        let nofollow = if bypass.skip_reparse_check {
            0
        } else {
            O_NOFOLLOW
        };
        let flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | nofollow;
        // SAFETY: `cname` is valid NUL-terminated string.
        let mut fd = unsafe { openat(dirfd, cname.as_ptr(), flags) };
        if fd < 0 && create {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::NotFound {
                // SAFETY: `cname` is valid NUL-terminated string.
                let mk = unsafe { mkdirat(dirfd, cname.as_ptr(), 0o755) };
                if mk == 0 {
                    fd = unsafe { openat(dirfd, cname.as_ptr(), flags) };
                }
            }
        }
        if fd < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(ELOOP_ERRNO) {
                return Err(FsGateError::ReparsePointRejected(comp.to_string()));
            }
            if err.kind() == io::ErrorKind::NotFound {
                return Err(FsGateError::NotFound(comp.to_string()));
            }
            return Err(FsGateError::Io(err));
        }
        // SAFETY: `fd` is owned.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    impl FsGateRoot {
        pub fn open(root: impl AsRef<Path>) -> Result<Self, FsGateError> {
            Self::open_with_options(root, false, None)
        }

        pub fn open_with_options(
            root: impl AsRef<Path>,
            allow_cloud_reparse: bool,
            quota_override: Option<DiskQuotaOverride>,
        ) -> Result<Self, FsGateError> {
            let path = root.as_ref();
            let cpath = CString::new(path.as_os_str().as_bytes())
                .map_err(|_| FsGateError::InvalidPath("NUL byte in root path".to_string()))?;
            // SAFETY: `cpath` is valid NUL-terminated bytes.
            let fd = unsafe {
                open(
                    cpath.as_ptr(),
                    O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
                )
            };
            if fd < 0 {
                return Err(FsGateError::Io(io::Error::last_os_error()));
            }
            // SAFETY: `fd` is owned.
            let owned = unsafe { OwnedFd::from_raw_fd(fd) };
            let (is_dir, root_object_id) = fd_stat(owned.as_raw_fd())?;
            if !is_dir {
                return Err(FsGateError::NotADirectory(path.display().to_string()));
            }
            Ok(Self {
                root_fd: owned,
                root_object_id,
                root_path: path.to_path_buf(),
                allow_cloud_reparse,
                quota_override,
            })
        }

        pub fn with_quota_override(mut self, quota_override: Option<DiskQuotaOverride>) -> Self {
            self.quota_override = quota_override;
            self
        }

        pub fn check_disk_reserve(
            &self,
            write_bytes: u64,
        ) -> Result<DiskReserveStatus, FsGateError> {
            self.check_disk_reserve_impl(write_bytes, FsGateBypassFlags::default())
        }

        pub(crate) fn check_disk_reserve_impl(
            &self,
            write_bytes: u64,
            bypass: FsGateBypassFlags,
        ) -> Result<DiskReserveStatus, FsGateError> {
            check_path_disk_reserve(
                &self.root_path,
                write_bytes,
                self.quota_override,
                bypass.skip_disk_reserve_check,
            )
        }

        pub fn root_path(&self) -> &Path {
            &self.root_path
        }

        pub fn root_object_id(&self) -> FileObjectId {
            self.root_object_id
        }

        pub(super) fn walk_parents(
            &self,
            parents: &[String],
            create: bool,
            bypass: FsGateBypassFlags,
        ) -> Result<Vec<OwnedFd>, FsGateError> {
            let mut guards = Vec::new();
            for comp in parents {
                let parent_fd = guards
                    .last()
                    .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd);
                let dir_fd = open_dir_at(parent_fd, comp, create, bypass)?;
                let (is_dir, obj_id) = fd_stat(dir_fd.as_raw_fd())?;
                if !is_dir {
                    return Err(FsGateError::NotADirectory(comp.clone()));
                }
                if obj_id.volume_serial != self.root_object_id.volume_serial {
                    return Err(FsGateError::CrossVolumeRejected {
                        expected: self.root_object_id.volume_serial,
                        actual: obj_id.volume_serial,
                    });
                }
                guards.push(dir_fd);
            }
            Ok(guards)
        }

        pub fn stat_object(&self, rel_path: &str) -> Result<Option<FileObjectId>, FsGateError> {
            self.stat_object_impl(rel_path, FsGateBypassFlags::default())
        }

        pub fn stat_metadata(
            &self,
            rel_path: &str,
        ) -> Result<Option<FsGateMetadata>, FsGateError> {
            use std::os::unix::fs::MetadataExt as _;
            let target_fd = {
                let trimmed = rel_path.trim();
                if trimmed.is_empty() || trimmed == "." {
                    libc_dup(self.root_fd.as_raw_fd())?
                } else {
                    let (parents, leaf) = parse_relative_components(rel_path, false)?;
                    let guards = match self.walk_parents(&parents, false, FsGateBypassFlags::default()) {
                        Ok(g) => g,
                        Err(FsGateError::NotFound(_)) => return Ok(None),
                        Err(err) => return Err(err),
                    };
                    let parent_fd = guards
                        .last()
                        .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd);
                    let cname = cstr(&leaf)?;
                    // SAFETY: valid descriptors and CString.
                    let fd = unsafe {
                        openat(
                            parent_fd,
                            cname.as_ptr(),
                            O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK,
                        )
                    };
                    if fd < 0 {
                        let err = io::Error::last_os_error();
                        if err.kind() == io::ErrorKind::NotFound {
                            return Ok(None);
                        }
                        if err.raw_os_error() == Some(ELOOP_ERRNO) {
                            return Err(FsGateError::ReparsePointRejected(leaf));
                        }
                        return Err(FsGateError::Io(err));
                    }
                    // SAFETY: owned fd.
                    unsafe { OwnedFd::from_raw_fd(fd) }
                }
            };
            let f = File::from(target_fd);
            let meta = f.metadata()?;
            let object_id = FileObjectId {
                volume_serial: meta.dev(),
                file_id: u128::from(meta.ino()),
                link_count: meta.nlink() as u32,
            };
            let modified_epoch_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64);
            let is_dir = meta.is_dir();
            Ok(Some(FsGateMetadata {
                object_id,
                is_dir,
                is_file: meta.is_file(),
                size_bytes: if is_dir { 0 } else { meta.len() },
                modified_epoch_ms,
            }))
        }

        pub fn create_directory(&self, rel_path: &str) -> Result<FileObjectId, FsGateError> {
            let (parents, leaf) = parse_relative_components(rel_path, false)?;
            let mut all_parts = parents;
            all_parts.push(leaf);
            let guards = self.walk_parents(&all_parts, true, FsGateBypassFlags::default())?;
            let dir_fd = guards
                .last()
                .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd);
            let (_, id) = fd_stat(dir_fd)?;
            Ok(id)
        }

        pub fn list_directory(
            &self,
            rel_path: &str,
        ) -> Result<Vec<FsGateDirEntry>, FsGateError> {
            let trimmed = rel_path.trim();
            let _guards: Vec<OwnedFd>;
            let dir_raw_fd = if trimmed.is_empty() || trimmed == "." {
                _guards = Vec::new();
                self.root_fd.as_raw_fd()
            } else {
                let (parents, leaf) = parse_relative_components(rel_path, false)?;
                let mut all_parts = parents;
                all_parts.push(leaf);
                _guards = self.walk_parents(&all_parts, false, FsGateBypassFlags::default())?;
                _guards
                    .last()
                    .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd)
            };
            let duped = libc_dup(dir_raw_fd)?;
            let raw_dup = duped.as_raw_fd();
            // SAFETY: `raw_dup` is an owned directory descriptor; on success `fdopendir` takes ownership.
            let dirp = unsafe { fdopendir(raw_dup) };
            if dirp.is_null() {
                return Err(FsGateError::Io(io::Error::last_os_error()));
            }
            std::mem::forget(duped);
            let _dir_guard = DirGuard(dirp);
            let mut entries = Vec::new();
            loop {
                // SAFETY: `_dir_guard` owns valid `DIR*`.
                let ent = unsafe { readdir(dirp) };
                if ent.is_null() {
                    break;
                }
                // SAFETY: `readdir` returned a valid non-null `RawDirent` pointer.
                let name_cstr = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr().cast()) };
                let name_bytes = name_cstr.to_bytes();
                if name_bytes == b"." || name_bytes == b".." {
                    continue;
                }
                let name = String::from_utf8_lossy(name_bytes).into_owned();
                // Inspect child strictly handle-relatively via `openat(dir_raw_fd, ...)`.
                let child_fd = unsafe {
                    openat(
                        dir_raw_fd,
                        name_cstr.as_ptr(),
                        O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK,
                    )
                };
                if child_fd < 0 {
                    let err = io::Error::last_os_error();
                    if err.raw_os_error() == Some(ELOOP_ERRNO) {
                        entries.push(FsGateDirEntry {
                            name,
                            is_dir: false,
                            is_file: false,
                            is_reparse_point: true,
                            size_bytes: 0,
                        });
                        continue;
                    }
                    if err.kind() == io::ErrorKind::NotFound {
                        continue;
                    }
                    return Err(FsGateError::Io(err));
                }
                // SAFETY: `child_fd` is newly opened and owned.
                let child_file = File::from(unsafe { OwnedFd::from_raw_fd(child_fd) });
                let meta = child_file.metadata()?;
                let file_type = meta.file_type();
                let is_reparse_point = file_type.is_symlink();
                let is_dir = file_type.is_dir();
                entries.push(FsGateDirEntry {
                    name,
                    is_dir,
                    is_file: file_type.is_file(),
                    is_reparse_point,
                    size_bytes: if is_dir || is_reparse_point || !file_type.is_file() {
                        0
                    } else {
                        meta.len()
                    },
                });
            }
            entries.sort_by(|a, b| a.name.cmp(&b.name));
            Ok(entries)
        }

        pub(crate) fn stat_object_impl(
            &self,
            rel_path: &str,
            bypass: FsGateBypassFlags,
        ) -> Result<Option<FileObjectId>, FsGateError> {
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let guards = match self.walk_parents(&parents, false, bypass) {
                Ok(g) => g,
                Err(FsGateError::NotFound(_)) => return Ok(None),
                Err(err) => return Err(err),
            };
            let parent_fd = guards
                .last()
                .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd);
            let cname = cstr(&leaf)?;
            let nofollow = if bypass.skip_reparse_check {
                0
            } else {
                O_NOFOLLOW
            };
            // SAFETY: valid descriptors and CString.
            let fd = unsafe {
                openat(
                    parent_fd,
                    cname.as_ptr(),
                    O_RDONLY | O_CLOEXEC | O_NONBLOCK | nofollow,
                )
            };
            if fd < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::NotFound {
                    return Ok(None);
                }
                if err.raw_os_error() == Some(ELOOP_ERRNO) {
                    return Err(FsGateError::ReparsePointRejected(leaf));
                }
                return Err(FsGateError::Io(err));
            }
            // SAFETY: owned fd.
            let owned = unsafe { OwnedFd::from_raw_fd(fd) };
            let (_, id) = fd_stat(owned.as_raw_fd())?;
            Ok(Some(id))
        }

        pub fn read_bytes(
            &self,
            rel_path: &str,
            reject_hardlinks: bool,
        ) -> Result<(Vec<u8>, FileObjectId), FsGateError> {
            self.read_bytes_impl(rel_path, reject_hardlinks, FsGateBypassFlags::default())
        }

        pub(crate) fn read_bytes_impl(
            &self,
            rel_path: &str,
            reject_hardlinks: bool,
            bypass: FsGateBypassFlags,
        ) -> Result<(Vec<u8>, FileObjectId), FsGateError> {
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let guards = self.walk_parents(&parents, false, bypass)?;
            let parent_fd = guards
                .last()
                .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd);
            let cname = cstr(&leaf)?;
            let nofollow = if bypass.skip_reparse_check {
                0
            } else {
                O_NOFOLLOW
            };
            // SAFETY: valid fd and cname.
            let fd = unsafe {
                openat(
                    parent_fd,
                    cname.as_ptr(),
                    O_RDONLY | O_CLOEXEC | O_NONBLOCK | nofollow,
                )
            };
            if fd < 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() == Some(ELOOP_ERRNO) {
                    return Err(FsGateError::ReparsePointRejected(leaf));
                }
                return Err(FsGateError::Io(err));
            }
            // SAFETY: owned fd.
            let owned = unsafe { OwnedFd::from_raw_fd(fd) };
            let (_, id) = fd_stat(owned.as_raw_fd())?;
            let file_check = File::from(owned);
            let meta = file_check.metadata()?;
            if !meta.file_type().is_file() {
                return Err(FsGateError::NotAFile(rel_path.to_string()));
            }
            if reject_hardlinks && !bypass.skip_hardlink_check && id.link_count > 1 {
                return Err(FsGateError::HardlinkRejected {
                    link_count: id.link_count,
                });
            }
            let mut file = file_check;
            let mut buf = Vec::new();
            file.read_to_end(&mut buf)?;
            Ok((buf, id))
        }

        pub fn write_atomic(
            &self,
            rel_path: &str,
            bytes: &[u8],
            expected_preimage: Option<FileObjectId>,
        ) -> Result<FsGateWriteReceipt, FsGateError> {
            self.write_atomic_impl(
                rel_path,
                bytes,
                expected_preimage,
                FsGateBypassFlags::default(),
                || {},
            )
        }

        pub(crate) fn write_atomic_impl<F: FnOnce()>(
            &self,
            rel_path: &str,
            bytes: &[u8],
            expected_preimage: Option<FileObjectId>,
            bypass: FsGateBypassFlags,
            before_replace_hook: F,
        ) -> Result<FsGateWriteReceipt, FsGateError> {
            self.check_disk_reserve_impl(bytes.len() as u64, bypass)?;
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let guards = self.walk_parents(&parents, true, bypass)?;
            let parent_fd = guards
                .last()
                .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd);
            let initial_preimage = self.stat_object_impl(rel_path, bypass)?;
            if let Some(expected) = expected_preimage
                && initial_preimage != Some(expected)
            {
                return Err(FsGateError::TargetChangedBeforeReplace(
                    rel_path.to_string(),
                ));
            }
            let tmp_name = temp_file_name()?;
            let ctmp = cstr(&tmp_name)?;
            let cleaf = cstr(&leaf)?;
            // SAFETY: creating exclusive temp file under validated parent fd.
            let fd = unsafe {
                openat(
                    parent_fd,
                    ctmp.as_ptr(),
                    O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW,
                    0o644,
                )
            };
            if fd < 0 {
                return Err(FsGateError::Io(io::Error::last_os_error()));
            }
            // SAFETY: owned fd.
            let mut temp_file = File::from(unsafe { OwnedFd::from_raw_fd(fd) });
            temp_file.write_all(bytes)?;
            temp_file.sync_all()?;
            let (_, staged_object_id) = fd_stat(temp_file.as_raw_fd())?;
            before_replace_hook();
            if !bypass.skip_final_object_id_recheck {
                let current_id = self.stat_object_impl(rel_path, bypass)?;
                if current_id != initial_preimage {
                    // SAFETY: remove orphaned temp file cleanly.
                    unsafe {
                        unlinkat(parent_fd, ctmp.as_ptr(), 0);
                    }
                    return Err(FsGateError::TargetChangedBeforeReplace(
                        rel_path.to_string(),
                    ));
                }
            }
            if initial_preimage.is_none() && !bypass.skip_final_object_id_recheck {
                // Atomic non-clobbering create: `linkat` fails with `EEXIST` if target appeared concurrently.
                // SAFETY: both `parent_fd` and validated NUL-terminated names are valid.
                let link_rc = unsafe { linkat(parent_fd, ctmp.as_ptr(), parent_fd, cleaf.as_ptr(), 0) };
                let link_err = if link_rc != 0 {
                    Some(io::Error::last_os_error())
                } else {
                    None
                };
                unsafe {
                    unlinkat(parent_fd, ctmp.as_ptr(), 0);
                }
                if let Some(err) = link_err {
                    if err.kind() == io::ErrorKind::AlreadyExists {
                        return Err(FsGateError::TargetChangedBeforeReplace(
                            rel_path.to_string(),
                        ));
                    }
                    return Err(FsGateError::Io(err));
                }
            } else {
                // SAFETY: both parent_fd and names validated.
                let rc = unsafe { renameat(parent_fd, ctmp.as_ptr(), parent_fd, cleaf.as_ptr()) };
                if rc != 0 {
                    unsafe {
                        unlinkat(parent_fd, ctmp.as_ptr(), 0);
                    }
                    return Err(FsGateError::Io(io::Error::last_os_error()));
                }
            }
            let post_object_id = self
                .stat_object_impl(rel_path, bypass)?
                .ok_or_else(|| FsGateError::NotFound(rel_path.to_string()))?;
            if !bypass.skip_final_object_id_recheck
                && post_object_id.file_id != staged_object_id.file_id
            {
                return Err(FsGateError::TargetChangedBeforeReplace(
                    rel_path.to_string(),
                ));
            }
            Ok(FsGateWriteReceipt {
                preimage_object_id: initial_preimage,
                staged_object_id,
                post_object_id,
            })
        }

        pub fn write_in_place_checked(
            &self,
            rel_path: &str,
            bytes: &[u8],
        ) -> Result<FileObjectId, FsGateError> {
            self.write_in_place_checked_impl(rel_path, bytes, FsGateBypassFlags::default())
        }

        pub(crate) fn write_in_place_checked_impl(
            &self,
            rel_path: &str,
            bytes: &[u8],
            bypass: FsGateBypassFlags,
        ) -> Result<FileObjectId, FsGateError> {
            self.check_disk_reserve_impl(bytes.len() as u64, bypass)?;
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let guards = self.walk_parents(&parents, false, bypass)?;
            let parent_fd = guards
                .last()
                .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd);
            let cname = cstr(&leaf)?;
            let trunc = if bypass.truncate_before_validate {
                O_TRUNC
            } else {
                0
            };
            let nofollow = if bypass.skip_reparse_check {
                0
            } else {
                O_NOFOLLOW
            };
            // SAFETY: valid descriptor and cname.
            let fd = unsafe {
                openat(
                    parent_fd,
                    cname.as_ptr(),
                    O_RDWR | O_CLOEXEC | nofollow | trunc,
                )
            };
            if fd < 0 {
                return Err(FsGateError::Io(io::Error::last_os_error()));
            }
            // SAFETY: owned fd.
            let owned = unsafe { OwnedFd::from_raw_fd(fd) };
            let (is_dir, id) = fd_stat(owned.as_raw_fd())?;
            if is_dir {
                return Err(FsGateError::NotAFile(rel_path.to_string()));
            }
            if !bypass.skip_hardlink_check && id.link_count > 1 {
                return Err(FsGateError::HardlinkRejected {
                    link_count: id.link_count,
                });
            }
            let mut file = File::from(owned);
            file.set_len(0)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            let (_, post_id) = fd_stat(file.as_raw_fd())?;
            Ok(post_id)
        }

        pub fn rename_within_root(
            &self,
            from_rel: &str,
            to_rel: &str,
            replace_existing: bool,
        ) -> Result<FileObjectId, FsGateError> {
            self.rename_within_root_impl(
                from_rel,
                to_rel,
                replace_existing,
                FsGateBypassFlags::default(),
            )
        }

        pub(crate) fn rename_within_root_impl(
            &self,
            from_rel: &str,
            to_rel: &str,
            replace_existing: bool,
            bypass: FsGateBypassFlags,
        ) -> Result<FileObjectId, FsGateError> {
            let (from_parents, from_leaf) =
                parse_relative_components(from_rel, bypass.skip_name_check)?;
            let (to_parents, to_leaf) = parse_relative_components(to_rel, bypass.skip_name_check)?;
            let from_guards = self.walk_parents(&from_parents, false, bypass)?;
            let to_guards = self.walk_parents(&to_parents, true, bypass)?;
            let from_fd = from_guards
                .last()
                .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd);
            let to_fd = to_guards
                .last()
                .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd);
            if !replace_existing && self.stat_object_impl(to_rel, bypass)?.is_some() {
                return Err(FsGateError::AlreadyExists(to_rel.to_string()));
            }
            let cf = cstr(&from_leaf)?;
            let ct = cstr(&to_leaf)?;
            // SAFETY: parent directory fds are open and validated.
            let rc = unsafe { renameat(from_fd, cf.as_ptr(), to_fd, ct.as_ptr()) };
            if rc != 0 {
                return Err(FsGateError::Io(io::Error::last_os_error()));
            }
            self.stat_object_impl(to_rel, bypass)?
                .ok_or_else(|| FsGateError::NotFound(to_rel.to_string()))
        }

        pub fn delete_file(
            &self,
            rel_path: &str,
            expected_preimage: Option<FileObjectId>,
        ) -> Result<(), FsGateError> {
            self.delete_file_impl(rel_path, expected_preimage, FsGateBypassFlags::default())
        }

        pub(crate) fn delete_file_impl(
            &self,
            rel_path: &str,
            expected_preimage: Option<FileObjectId>,
            bypass: FsGateBypassFlags,
        ) -> Result<(), FsGateError> {
            let (parents, leaf) = parse_relative_components(rel_path, bypass.skip_name_check)?;
            let guards = self.walk_parents(&parents, false, bypass)?;
            let parent_fd = guards
                .last()
                .map_or(self.root_fd.as_raw_fd(), AsRawFd::as_raw_fd);
            if let Some(expected) = expected_preimage
                && !bypass.skip_final_object_id_recheck
            {
                let current = self.stat_object_impl(rel_path, bypass)?;
                if current != Some(expected) {
                    return Err(FsGateError::TargetChangedBeforeReplace(
                        rel_path.to_string(),
                    ));
                }
            }
            let cleaf = cstr(&leaf)?;
            // SAFETY: parent_fd is open and validated.
            let rc = unsafe { unlinkat(parent_fd, cleaf.as_ptr(), 0) };
            if rc != 0 {
                return Err(FsGateError::Io(io::Error::last_os_error()));
            }
            Ok(())
        }
    }
}

pub use platform::{FsGateRoot, check_path_disk_reserve};

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    const HEALTHY_TEST_QUOTA: Option<DiskQuotaOverride> = Some(DiskQuotaOverride {
        available_bytes: 50_000_000_000,
        total_bytes: 200_000_000_000,
    });

    static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_workspace(label: &str) -> PathBuf {
        let id = DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let base =
            std::env::temp_dir().join(format!("zain-fsg-unit-{label}-{}-{id}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("root")).expect("create root");
        std::fs::create_dir_all(base.join("outside")).expect("create outside");
        base
    }

    #[cfg(windows)]
    fn create_junction(link: &Path, target: &Path) {
        let status = std::process::Command::new("cmd.exe")
            .args([
                "/c",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .status()
            .expect("invoke mklink /J");
        assert!(status.success(), "mklink /J must succeed on Windows");
    }

    #[test]
    fn fsg01_to_04_and_mutation_control_reparse_rejection() {
        let base = temp_workspace("reparse");
        let root_dir = base.join("root");
        let outside_dir = base.join("outside");
        std::fs::write(outside_dir.join("secret.txt"), b"outside").expect("seed outside");
        #[cfg(windows)]
        create_junction(&root_dir.join("escape"), &outside_dir);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside_dir, root_dir.join("escape")).expect("symlink");

        let gate =
            FsGateRoot::open_with_options(&root_dir, false, HEALTHY_TEST_QUOTA).expect("open root");
        let blocked = gate
            .write_atomic("escape/pwn.txt", b"hijack", None)
            .expect_err("junction write must be refused");
        assert!(matches!(blocked, FsGateError::ReparsePointRejected(_)));
        assert!(!outside_dir.join("pwn.txt").exists());

        let bypass = FsGateBypassFlags {
            skip_reparse_check: true,
            ..Default::default()
        };
        let escaped = gate.write_atomic_impl("escape/pwn.txt", b"hijack", None, bypass, || {});
        assert!(
            escaped.is_ok(),
            "mutation control: skipping reparse check allows writing through junction"
        );
        assert!(outside_dir.join("pwn.txt").exists());

        drop(gate);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn fsg05_fsg06_fsg07_fsg08_fsg09_mutation_controls() {
        let base = temp_workspace("guards");
        let root_dir = base.join("root");
        let outside_dir = base.join("outside");
        let outside_file = outside_dir.join("linked_secret.txt");
        std::fs::write(&outside_file, b"original-secret").expect("seed outside");
        std::fs::hard_link(&outside_file, root_dir.join("hard.txt")).expect("create hardlink");
        std::fs::create_dir_all(root_dir.join("anc/deep")).expect("create nested");
        std::fs::write(root_dir.join("anc/deep/target.txt"), b"precious").expect("seed target");

        let gate =
            FsGateRoot::open_with_options(&root_dir, false, HEALTHY_TEST_QUOTA).expect("open gate");

        // FSG-05: hardlinked confidential read + in-place write reject; fresh replace leaves outside intact.
        assert!(matches!(
            gate.read_bytes("hard.txt", true),
            Err(FsGateError::HardlinkRejected { link_count: 2 })
        ));
        assert!(matches!(
            gate.write_in_place_checked("hard.txt", b"corrupted"),
            Err(FsGateError::HardlinkRejected { link_count: 2 })
        ));
        assert_eq!(
            std::fs::read(&outside_file).expect("read outside"),
            b"original-secret"
        );
        let skip_hl = FsGateBypassFlags {
            skip_hardlink_check: true,
            ..Default::default()
        };
        let (read_bypassed, _) = gate
            .read_bytes_impl("hard.txt", true, skip_hl)
            .expect("mutation control: skipping hardlink check exposes outside content");
        assert_eq!(read_bypassed, b"original-secret");

        gate.write_atomic("hard.txt", b"fresh-only", None)
            .expect("atomic replacement replaces only root link");
        assert_eq!(
            std::fs::read(&outside_file).expect("outside hardlink preserved"),
            b"original-secret"
        );

        // FSG-06: held ancestors without FILE_SHARE_DELETE block relocation (and mutation control proves why).
        #[cfg(windows)]
        {
            // Direct ancestor handle test: `!FILE_SHARE_DELETE` blocks rename with sharing violation;
            // allowing `FILE_SHARE_DELETE` permits the rename cleanly.
            {
                let _held_default = gate
                    .walk_parents(&["anc".to_string()], false, FsGateBypassFlags::default())
                    .expect("hold anc without FILE_SHARE_DELETE");
                let rename_err = std::fs::rename(root_dir.join("anc"), root_dir.join("anc_moved"))
                    .expect_err("FSG-06: held ancestor without FILE_SHARE_DELETE blocks rename");
                assert!(
                    rename_err.raw_os_error() == Some(32)
                        || rename_err.kind() == io::ErrorKind::PermissionDenied,
                    "expected sharing violation / permission denied, got {rename_err:?}"
                );
            }
            {
                let share_bypass = FsGateBypassFlags {
                    allow_ancestor_delete_share: true,
                    ..Default::default()
                };
                let _held_shared = gate
                    .walk_parents(&["anc".to_string()], false, share_bypass)
                    .expect("hold anc with FILE_SHARE_DELETE");
                std::fs::rename(root_dir.join("anc"), root_dir.join("anc_moved"))
                    .expect("mutation control: allowing FILE_SHARE_DELETE permits ancestor rename");
            }
            std::fs::rename(root_dir.join("anc_moved"), root_dir.join("anc")).expect("restore anc");

            // Full write_atomic guard: neither grandparent `anc` nor parent `anc/deep` can move mid-op.
            let res = gate.write_atomic_impl(
                "anc/deep/target.txt",
                b"v2",
                None,
                FsGateBypassFlags::default(),
                || {
                    assert!(
                        std::fs::rename(root_dir.join("anc"), root_dir.join("anc_moved")).is_err()
                    );
                    assert!(
                        std::fs::rename(root_dir.join("anc/deep"), root_dir.join("anc/deep_moved"))
                            .is_err()
                    );
                },
            );
            assert!(res.is_ok());
        }

        // FSG-07: ADS, CON, trailing dot/space rejected cleanly; bypassing check passes parser.
        for bad in ["anc/file.txt:ads", "CON", "anc/bad. ", "anc/bad."] {
            assert!(
                matches!(
                    gate.write_atomic(bad, b"x", None),
                    Err(FsGateError::InvalidName(_))
                ),
                "FSG-07 must reject `{bad}`"
            );
        }
        assert!(parse_relative_components("anc/bad. ", true).is_ok());

        // FSG-08: swapping target between pre-check and replace aborts replace; skipping recheck overwrites swapper!
        let target_id = gate
            .stat_object("anc/deep/target.txt")
            .expect("stat")
            .expect("exists");
        let swap_err = gate
            .write_atomic_impl(
                "anc/deep/target.txt",
                b"stale-writer",
                Some(target_id),
                FsGateBypassFlags::default(),
                || {
                    let p = root_dir.join("anc/deep/target.txt");
                    let _ = std::fs::remove_file(&p);
                    std::fs::write(&p, b"concurrent-swapper").expect("swap target");
                },
            )
            .expect_err("FSG-08 must detect concurrent target replacement");
        assert!(matches!(
            swap_err,
            FsGateError::TargetChangedBeforeReplace(_)
        ));
        assert_eq!(
            std::fs::read(root_dir.join("anc/deep/target.txt")).expect("read swapped"),
            b"concurrent-swapper"
        );

        let skip_fsg08 = FsGateBypassFlags {
            skip_final_object_id_recheck: true,
            ..Default::default()
        };
        gate.write_atomic_impl(
            "anc/deep/target.txt",
            b"clobbered",
            None,
            skip_fsg08,
            || {
                let p = root_dir.join("anc/deep/target.txt");
                let _ = std::fs::remove_file(&p);
                std::fs::write(&p, b"concurrent-swapper-2").expect("swap target 2");
            },
        )
        .expect("mutation control: skipping FSG-08 recheck clobbers swapped target");
        assert_eq!(
            std::fs::read(root_dir.join("anc/deep/target.txt")).expect("read clobbered"),
            b"clobbered"
        );

        // FSG-09: failed validation never truncates existing target, whereas truncate_before_validate destroys it.
        std::fs::hard_link(&outside_file, root_dir.join("anc/deep/hard_trunc.txt"))
            .expect("hardlink trunc");
        assert!(matches!(
            gate.write_in_place_checked("anc/deep/hard_trunc.txt", b"new"),
            Err(FsGateError::HardlinkRejected { .. })
        ));
        assert_eq!(
            std::fs::read(&outside_file).expect("untruncated"),
            b"original-secret"
        );
        let skip_fsg09 = FsGateBypassFlags {
            truncate_before_validate: true,
            ..Default::default()
        };
        assert!(matches!(
            gate.write_in_place_checked_impl("anc/deep/hard_trunc.txt", b"new", skip_fsg09),
            Err(FsGateError::HardlinkRejected { .. })
        ));
        assert!(
            std::fs::read(&outside_file)
                .expect("truncated by mutant")
                .is_empty(),
            "mutation control: truncate_before_validate destroys target before validation fails"
        );

        // P1 #3: new file creation (`initial_preimage = None`) fails closed if created concurrently.
        let race_new_err = gate
            .write_atomic_impl(
                "anc/deep/race_new.txt",
                b"loser",
                None,
                FsGateBypassFlags::default(),
                || {
                    std::fs::write(root_dir.join("anc/deep/race_new.txt"), b"winner")
                        .expect("concurrent create");
                },
            )
            .expect_err("P1 #3: concurrent create before replace must fail closed");
        assert!(matches!(
            race_new_err,
            FsGateError::TargetChangedBeforeReplace(_) | FsGateError::AlreadyExists(_)
        ));
        assert_eq!(
            std::fs::read(root_dir.join("anc/deep/race_new.txt")).expect("winner intact"),
            b"winner"
        );
        // Even with skip_final_object_id_recheck, ReplaceIfExists=0 in NTFS refuses to clobber!
        let atomic_noclobber = gate
            .write_atomic_impl(
                "anc/deep/race_new2.txt",
                b"loser",
                None,
                FsGateBypassFlags {
                    skip_final_object_id_recheck: true,
                    ..Default::default()
                },
                || {
                    std::fs::write(root_dir.join("anc/deep/race_new2.txt"), b"winner2")
                        .expect("concurrent create 2");
                },
            )
            .expect_err("P1 #3: NTFS ReplaceIfExists=0 backstop must block overwrite");
        assert!(matches!(atomic_noclobber, FsGateError::AlreadyExists(_)));
        assert_eq!(
            std::fs::read(root_dir.join("anc/deep/race_new2.txt")).expect("winner2 intact"),
            b"winner2"
        );

        // FSG-07 (8.3 alias + per-dir case sensitivity): prove guard + mutation control.
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle as _;
            std::fs::write(
                root_dir.join("anc/deep/long_alias_target_name.txt"),
                b"alias-data",
            )
            .expect("seed long filename");
            let guard_dir = gate
                .walk_parents(
                    &["anc".into(), "deep".into()],
                    false,
                    FsGateBypassFlags::default(),
                )
                .expect("walk anc/deep");
            let h_file = platform::nt_open_relative(
                guard_dir.parent(&gate.root_handle),
                "long_alias_target_name.txt",
                0x0080 | 0x0010_0000, // FILE_READ_ATTRIBUTES | SYNCHRONIZE
                0x0007,
                1,
                0x0020_0020,
            )
            .expect("open long filename");
            let sfn_err = platform::validate_opened_handle(
                &gate,
                h_file.as_raw_handle(),
                Some("LONGAL~1.TXT"),
                FsGateBypassFlags::default(),
            )
            .expect_err("FSG-07: 8.3 short alias mismatch must reject");
            assert!(matches!(sfn_err, FsGateError::InvalidName(_)));
            platform::validate_opened_handle(
                &gate,
                h_file.as_raw_handle(),
                Some("LONGAL~1.TXT"),
                FsGateBypassFlags {
                    skip_name_check: true,
                    ..Default::default()
                },
            )
            .expect("mutation control: skipping name check allows aliased lookup");

            assert!(matches!(
                platform::interpret_case_sensitive_query(0, 1, "csdir"),
                Err(FsGateError::CaseSensitiveDirectoryNotAllowed(_))
            ));
            platform::interpret_case_sensitive_query(0xC000_00BB_u32 as i32, 0, "fat32")
                .expect("unsupported filesystem query is tolerated");
            assert!(
                platform::interpret_case_sensitive_query(0xC000_0022_u32 as i32, 0, "denied")
                    .is_err()
            );
        }

        drop(gate);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn disk_reserve_stop_small_quota_and_10pct_with_mutation_control() {
        assert_eq!(
            compute_disk_reserve_bytes(20_000_000_000),
            MIN_DISK_RESERVE_BYTES
        );
        assert_eq!(compute_disk_reserve_bytes(100_000_000_000), 10_000_000_000);

        let base = temp_workspace("quota");
        let root_dir = base.join("root");

        // Case 1: 20 GB volume -> reserve 5 GB; 4 GB available must stop write_atomic.
        let low_gate = FsGateRoot::open_with_options(
            &root_dir,
            false,
            Some(DiskQuotaOverride {
                available_bytes: 4_000_000_000,
                total_bytes: 20_000_000_000,
            }),
        )
        .expect("open low-quota gate");
        let err_5gb = low_gate
            .write_atomic("blocked.txt", b"should-not-write", None)
            .expect_err("Z-19 R1: free space < 5 GB floor must stop write_atomic");
        assert!(matches!(
            err_5gb,
            FsGateError::DiskReserveExhausted {
                available_bytes: 4_000_000_000,
                required_reserve_bytes: 5_000_000_000,
                ..
            }
        ));
        assert!(!root_dir.join("blocked.txt").exists());

        // Case 2: 100 GB volume -> reserve 10% (10 GB); 9 GB available stops write_atomic & write_in_place.
        let pct_gate = FsGateRoot::open_with_options(
            &root_dir,
            false,
            Some(DiskQuotaOverride {
                available_bytes: 9_000_000_000,
                total_bytes: 100_000_000_000,
            }),
        )
        .expect("open 10pct-quota gate");
        let err_10pct = pct_gate
            .write_atomic("blocked_pct.txt", b"should-not-write", None)
            .expect_err("Z-19 R1: free space < 10% reserve must stop write_atomic");
        assert!(matches!(
            err_10pct,
            FsGateError::DiskReserveExhausted {
                required_reserve_bytes: 10_000_000_000,
                ..
            }
        ));

        // Mutation control: skip_disk_reserve_check exposes write under exhausted quota.
        let bypass = FsGateBypassFlags {
            skip_disk_reserve_check: true,
            ..Default::default()
        };
        pct_gate
            .write_atomic_impl("bypassed.txt", b"mutant-wrote", None, bypass, || {})
            .expect("mutation control: skipping disk reserve guard allows write below reserve");
        assert!(root_dir.join("bypassed.txt").exists());

        assert!(matches!(
            pct_gate.write_in_place_checked("bypassed.txt", b"inplace-blocked"),
            Err(FsGateError::DiskReserveExhausted { .. })
        ));
        assert_eq!(
            std::fs::read(root_dir.join("bypassed.txt")).expect("read bypassed"),
            b"mutant-wrote"
        );

        drop(pct_gate);
        drop(low_gate);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(windows)]
    #[test]
    fn cloud_reparse_tag_classification_and_rejection_with_mutation_control() {
        assert!(is_cloud_reparse_tag(0x9000_001A));
        assert!(is_cloud_reparse_tag(0x9000_301A));
        assert!(is_cloud_reparse_tag(0x9000_F01A));
        assert!(!is_cloud_reparse_tag(0xA000_0003)); // mount point / junction
        assert!(!is_cloud_reparse_tag(0xA000_000C)); // symlink

        // Cloud Files reparse tag rejected in R1 by default.
        let denied = platform::check_reparse_policy(
            Some(0x9000_301A),
            "placeholder.txt",
            false,
            FsGateBypassFlags::default(),
        )
        .expect_err("Z-19 R3: cloud reparse point must be rejected by default");
        assert!(matches!(
            denied,
            FsGateError::CloudSyncedPlaceholderRejected {
                reparse_tag: 0x9000_301A,
                ..
            }
        ));

        // Explicit founder cloud reparse allowlist permits cloud placeholder tag...
        platform::check_reparse_policy(
            Some(0x9000_301A),
            "placeholder.txt",
            true,
            FsGateBypassFlags::default(),
        )
        .expect("founder allowlisted cloud reparse permitted");

        // ...while still refusing non-cloud reparse tags (junctions / symlinks) even when allow_cloud_reparse=true!
        assert!(matches!(
            platform::check_reparse_policy(
                Some(0xA000_0003),
                "junc",
                true,
                FsGateBypassFlags::default(),
            ),
            Err(FsGateError::ReparsePointRejected(_))
        ));
        assert!(matches!(
            platform::check_reparse_policy(
                Some(0xA000_000C),
                "sym",
                true,
                FsGateBypassFlags::default(),
            ),
            Err(FsGateError::ReparsePointRejected(_))
        ));

        // Explicit founder allowlist also permits IO_REPARSE_TAG_CLOUD_ROOT (0x9000_001B)...
        assert!(super::is_cloud_reparse_tag(0x9000_001A));
        assert!(super::is_cloud_reparse_tag(0x9000_001B));
        assert!(!super::is_cloud_reparse_tag(0xA000_0003));
        assert!(!super::is_cloud_reparse_tag(0xA000_000C));
        platform::check_reparse_policy(
            Some(0x9000_001B),
            "cloud-root",
            false,
            FsGateBypassFlags::default(),
        )
        .expect_err("Z-19 R3: cloud root reparse tag must be rejected by default");
        platform::check_reparse_policy(
            Some(0x9000_001B),
            "cloud-root",
            true,
            FsGateBypassFlags::default(),
        )
        .expect("founder allowlisted cloud root reparse permitted");

        // Mutation control: skipping cloud reparse check permits placeholder even when allow_cloud_reparse=false.
        platform::check_reparse_policy(
            Some(0x9000_001A),
            "placeholder.txt",
            false,
            FsGateBypassFlags {
                skip_cloud_reparse_check: true,
                ..Default::default()
            },
        )
        .expect("Z-19 mutation control: skip_cloud_reparse_check bypasses cloud reparse rejection");
    }

    #[test]
    fn deskgate_dir_list_stat_metadata_and_dgn15_parent_swap() {
        let base = std::env::temp_dir().join(format!(
            "zain-fsgate-dir-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos())
        ));
        let root_dir = base.join("root");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root_dir).expect("create root");
        std::fs::create_dir_all(&outside).expect("create outside");

        let gate = FsGateRoot::open_with_options(
            &root_dir,
            false,
            Some(DiskQuotaOverride {
                available_bytes: 50_000_000_000,
                total_bytes: 100_000_000_000,
            }),
        )
        .expect("open gate");

        let dir_id = gate
            .create_directory("nested/sub/leafdir")
            .expect("create nested dirs");
        assert!(dir_id.link_count >= 1);

        let dir_meta = gate
            .stat_metadata("nested/sub/leafdir")
            .expect("stat dir")
            .expect("dir exists");
        assert!(dir_meta.is_dir);
        assert!(!dir_meta.is_file);

        let write_rec = gate
            .write_atomic("nested/sub/hello.txt", b"hello-deskgate", None)
            .expect("write nested file");
        let file_meta = gate
            .stat_metadata("nested/sub/hello.txt")
            .expect("stat file")
            .expect("file exists");
        assert!(file_meta.is_file);
        assert!(!file_meta.is_dir);
        assert_eq!(file_meta.size_bytes, 14);
        assert_eq!(file_meta.object_id, write_rec.post_object_id);
        assert!(file_meta.modified_epoch_ms.is_some());

        let entries = gate.list_directory("nested/sub").expect("list nested/sub");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "hello.txt");
        assert!(entries[0].is_file);
        assert_eq!(entries[0].size_bytes, 14);
        assert_eq!(entries[1].name, "leafdir");
        assert!(entries[1].is_dir);

        // DG-N15: ancestor swap during create_directory/rename must reject held delete or reparse.
        #[cfg(windows)]
        {
            let junction_path = root_dir.join("nested").join("junc");
            let status = std::process::Command::new("cmd")
                .args([
                    "/c",
                    "mklink",
                    "/J",
                    &junction_path.to_string_lossy(),
                    &outside.to_string_lossy(),
                ])
                .status()
                .expect("mklink /J");
            assert!(status.success(), "mklink /J failed");

            assert!(matches!(
                gate.create_directory("nested/junc/escape"),
                Err(FsGateError::ReparsePointRejected(_) | FsGateError::EscapedRoot(_))
            ));
            assert!(!outside.join("escape").exists());
            assert!(matches!(
                gate.list_directory("nested/junc"),
                Err(FsGateError::ReparsePointRejected(_) | FsGateError::EscapedRoot(_))
            ));

            // Mutation control: skipping reparse check permits traversing junction outside root.
            let mutant_err = gate.create_directory_impl(
                "nested/junc/mutant-escape",
                FsGateBypassFlags {
                    skip_reparse_check: true,
                    ..Default::default()
                },
            );
            assert!(
                mutant_err.is_ok(),
                "DG-N15 mutation control: skipping reparse check allows traversal out of root"
            );
            assert!(outside.join("mutant-escape").exists());
            // Concurrent parent-swap DG-N15 test during create_directory and rename_within_root.
            let stop_swap = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let swap_flag = std::sync::Arc::clone(&stop_swap);
            let race_dir = root_dir.join("race_parent");
            let swap_junction = race_dir.join("target");
            std::fs::create_dir_all(&race_dir).expect("race_dir");
            let outside_swap = outside.clone();
            let swap_handle = std::thread::spawn(move || {
                while !swap_flag.load(std::sync::atomic::Ordering::Relaxed) {
                    let _ = std::fs::remove_dir(&swap_junction);
                    let _ = std::fs::create_dir(&swap_junction);
                    let _ = std::fs::remove_dir(&swap_junction);
                    let _ = std::process::Command::new("cmd")
                        .args([
                            "/c",
                            "mklink",
                            "/J",
                            &swap_junction.to_string_lossy(),
                            &outside_swap.to_string_lossy(),
                        ])
                        .status();
                }
            });
            for idx in 0..40 {
                let _ = gate.create_directory(&format!("race_parent/target/child_{idx}"));
                let _ = std::fs::write(root_dir.join("race_src.txt"), b"race");
                let _ = gate.rename_within_root(
                    "race_src.txt",
                    &format!("race_parent/target/moved_{idx}.txt"),
                    true,
                );
            }
            stop_swap.store(true, std::sync::atomic::Ordering::Relaxed);
            let _ = swap_handle.join();
            for idx in 0..40 {
                assert!(
                    !outside.join(format!("child_{idx}")).exists(),
                    "DG-N15 concurrent swap escaped create_directory"
                );
                assert!(
                    !outside.join(format!("moved_{idx}.txt")).exists(),
                    "DG-N15 concurrent swap escaped rename_within_root"
                );
            }
        }

        drop(gate);
        let _ = std::fs::remove_dir_all(&base);
    }
}
