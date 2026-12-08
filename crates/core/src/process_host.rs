#![allow(unsafe_code)]

//! C-25 (`17 §3` / `PH-01..PH-06`) ProcessHost OS-enforced process containment & quiescence.
//!
//! Windows launches use `CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT` with
//! `PROC_THREAD_ATTRIBUTE_JOB_LIST` (atomic job assignment at creation, `KILL_ON_JOB_CLOSE`,
//! no breakaway limits) and `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` (strict handle whitelist).

use std::collections::BTreeMap;
use std::fmt;
use std::io;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessIdentity {
    pub pid: u32,
    pub creation_time_100ns: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuiescenceStatus {
    Terminated,
    Running,
    UnknownEscape { reason: String },
    UnsupportedPlatform,
}

#[derive(Debug, Clone, Default)]
pub struct SpawnContainedOptions {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub clear_env: bool,
    pub conpty: bool,
    pub conpty_cols: u16,
    pub conpty_rows: u16,
}

#[derive(Debug)]
pub enum ProcessHostError {
    InvalidArgument(String),
    NotInJob,
    UnsupportedPlatform,
    ProcessCreationFailed(io::Error),
    Io(io::Error),
}

impl fmt::Display for ProcessHostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidArgument(msg) => write!(f, "process-host invalid argument: {msg}"),
            Self::NotInJob => write!(f, "process-host spawned child not inside job object"),
            Self::UnsupportedPlatform => {
                write!(f, "process-host containment unsupported on platform")
            }
            Self::ProcessCreationFailed(err) => write!(f, "process-host spawn failed: {err}"),
            Self::Io(err) => write!(f, "process-host io error: {err}"),
        }
    }
}

impl std::error::Error for ProcessHostError {}

impl From<io::Error> for ProcessHostError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ProcessHostBypassFlags {
    pub(crate) disable_kill_on_job_close: bool,
    pub(crate) allow_breakaway: bool,
    pub(crate) skip_handle_list: bool,
    pub(crate) skip_quiescence_check: bool,
    pub(crate) ignore_escape_flag: bool,
    pub(crate) check_pid_only: bool,
}

fn tokenize_command_words(input: &str) -> Vec<String> {
    input
        .to_ascii_lowercase()
        .split(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    '"' | '\'' | ';' | '&' | '|' | '(' | ')' | '/' | '\\' | '=' | ','
                )
        })
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

/// Flag out-of-job escape channels documented in `17 §3` / `PH-05` (`WMI`, `schtasks`, services, COM),
/// including shell-wrapped invocations (`cmd.exe /c ...`, `powershell -Command ...`).
pub fn classify_escape_risk(program: &str, args: &[String]) -> Option<&'static str> {
    let mut tokens = tokenize_command_words(program);
    for arg in args {
        tokens.extend(tokenize_command_words(arg));
    }
    let args_lower = args.join(" ").to_ascii_lowercase();
    if tokens
        .iter()
        .any(|t| matches!(t.as_str(), "wmic" | "wmic.exe"))
        || args_lower.contains("win32_process")
        || args_lower.contains("root\\cimv2")
        || args_lower.contains("root/cimv2")
    {
        return Some("wmi_win32_process_escape");
    }
    if tokens.iter().any(|t| {
        matches!(
            t.as_str(),
            "schtasks" | "schtasks.exe" | "register-scheduledtask" | "at.exe"
        )
    }) || args_lower.contains("win32_scheduledjob")
    {
        return Some("task_scheduler_escape");
    }
    let has_sc = tokens.iter().any(|t| matches!(t.as_str(), "sc" | "sc.exe"));
    let has_sc_verb = tokens
        .iter()
        .any(|t| matches!(t.as_str(), "create" | "start" | "config"));
    if (has_sc && has_sc_verb)
        || tokens
            .iter()
            .any(|t| matches!(t.as_str(), "new-service" | "start-service" | "set-service"))
    {
        return Some("windows_service_escape");
    }
    if args_lower.contains("wscript.shell")
        || args_lower.contains("shell.application")
        || args_lower.contains("invoke-wmimethod")
        || args_lower.contains("invoke-cimmethod")
    {
        return Some("com_or_dde_escape");
    }
    None
}

#[cfg(windows)]
mod platform {
    use super::{
        Arc, ProcessHostBypassFlags, ProcessHostError, ProcessIdentity, QuiescenceStatus,
        SpawnContainedOptions,
    };
    use std::collections::BTreeMap;
    use std::ffi::c_void;
    use std::fs::File;
    use std::io;
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt as _;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::path::Path;

    const CREATE_SUSPENDED: u32 = 0x0000_0004;
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
    const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const JOB_OBJECT_LIMIT_BREAKAWAY_OK: u32 = 0x0000_0800;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
    const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000D;
    const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
    const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
    const HANDLE_FLAG_INHERIT: u32 = 0x0000_0001;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const STILL_ACTIVE: u32 = 259;
    const WAIT_OBJECT_0: u32 = 0;

    #[repr(C)]
    struct Coord {
        x: i16,
        y: i16,
    }

    #[repr(C)]
    struct SecurityAttributes {
        n_length: u32,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: i32,
    }

    #[repr(C)]
    struct StartupInfoW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: RawHandle,
        h_std_output: RawHandle,
        h_std_error: RawHandle,
    }

    #[repr(C)]
    struct StartupInfoExW {
        startup_info: StartupInfoW,
        lp_attribute_list: *mut c_void,
    }

    #[repr(C)]
    struct ProcessInformation {
        h_process: RawHandle,
        h_thread: RawHandle,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[repr(C)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> RawHandle;
        fn SetInformationJobObject(
            h_job: RawHandle,
            job_object_information_class: i32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn TerminateJobObject(h_job: RawHandle, u_exit_code: u32) -> i32;
        fn IsProcessInJob(
            process_handle: RawHandle,
            job_handle: RawHandle,
            result: *mut i32,
        ) -> i32;
        fn CreatePipe(
            h_read_pipe: *mut RawHandle,
            h_write_pipe: *mut RawHandle,
            lp_pipe_attributes: *const SecurityAttributes,
            n_size: u32,
        ) -> i32;
        fn SetHandleInformation(h_object: RawHandle, dw_mask: u32, dw_flags: u32) -> i32;
        fn InitializeProcThreadAttributeList(
            lp_attribute_list: *mut c_void,
            dw_attribute_count: u32,
            dw_flags: u32,
            lp_size: *mut usize,
        ) -> i32;
        fn UpdateProcThreadAttribute(
            lp_attribute_list: *mut c_void,
            dw_flags: u32,
            attribute: usize,
            lp_value: *const c_void,
            cb_size: usize,
            lp_previous_value: *mut c_void,
            lp_return_size: *mut usize,
        ) -> i32;
        fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
        fn CreateProcessW(
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            lp_process_attributes: *mut c_void,
            lp_thread_attributes: *mut c_void,
            b_inherit_handles: i32,
            dw_creation_flags: u32,
            lp_environment: *const u16,
            lp_current_directory: *const u16,
            lp_startup_info: *const StartupInfoExW,
            lp_process_information: *mut ProcessInformation,
        ) -> i32;
        fn ResumeThread(h_thread: RawHandle) -> u32;
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> RawHandle;
        fn GetProcessTimes(
            h_process: RawHandle,
            lp_creation_time: *mut FileTime,
            lp_exit_time: *mut FileTime,
            lp_kernel_time: *mut FileTime,
            lp_user_time: *mut FileTime,
        ) -> i32;
        fn GetExitCodeProcess(h_process: RawHandle, lp_exit_code: *mut u32) -> i32;
        fn WaitForSingleObject(h_handle: RawHandle, dw_milliseconds: u32) -> u32;
        #[cfg(test)]
        fn TerminateProcess(h_process: RawHandle, u_exit_code: u32) -> i32;
        fn CreatePseudoConsole(
            size: Coord,
            h_input: RawHandle,
            h_output: RawHandle,
            dw_flags: u32,
            ph_pc: *mut RawHandle,
        ) -> i32;
        fn ResizePseudoConsole(h_pc: RawHandle, size: Coord) -> i32;
        fn ClosePseudoConsole(h_pc: RawHandle);
    }

    struct AttrListGuard {
        buf: Vec<u64>,
        initialized: bool,
    }

    impl AttrListGuard {
        fn new(count: u32) -> Result<Self, ProcessHostError> {
            let mut size = 0usize;
            // SAFETY: query required byte count cleanly; `ERROR_INSUFFICIENT_BUFFER` is expected.
            unsafe {
                InitializeProcThreadAttributeList(std::ptr::null_mut(), count, 0, &mut size);
            }
            if size == 0 {
                return Err(ProcessHostError::Io(io::Error::last_os_error()));
            }
            let mut buf = vec![0u64; size.div_ceil(8)];
            // SAFETY: `buf` is 8-byte aligned and holds at least `size` bytes.
            let ok = unsafe {
                InitializeProcThreadAttributeList(buf.as_mut_ptr().cast(), count, 0, &mut size)
            };
            if ok == 0 {
                return Err(ProcessHostError::Io(io::Error::last_os_error()));
            }
            Ok(Self {
                buf,
                initialized: true,
            })
        }

        fn as_mut_ptr(&mut self) -> *mut c_void {
            self.buf.as_mut_ptr().cast()
        }
    }

    impl Drop for AttrListGuard {
        fn drop(&mut self) {
            if self.initialized {
                // SAFETY: attribute list was initialized successfully.
                unsafe {
                    DeleteProcThreadAttributeList(self.buf.as_mut_ptr().cast());
                }
            }
        }
    }

    struct PseudoConsoleGuard {
        h_pc: RawHandle,
    }

    impl Drop for PseudoConsoleGuard {
        fn drop(&mut self) {
            if !self.h_pc.is_null() {
                // SAFETY: `h_pc` was created by `CreatePseudoConsole`.
                unsafe {
                    ClosePseudoConsole(self.h_pc);
                }
            }
        }
    }

    // SAFETY: `PseudoConsoleGuard` uniquely owns the Win32 `HPCON` handle and only closes it
    // via `&mut self` / `Drop`; moving unique ownership across threads is sound.
    unsafe impl Send for PseudoConsoleGuard {}

    pub struct JobContainedChild {
        job: Option<OwnedHandle>,
        process: Arc<OwnedHandle>,
        identity: ProcessIdentity,
        pub stdin_writer: Option<File>,
        pub stdout_reader: Option<File>,
        pub stderr_reader: Option<File>,
        pseudo_console: Option<PseudoConsoleGuard>,
        terminate_on_drop: bool,
    }

    #[derive(Clone)]
    pub struct ProcessWaitHandle {
        process: Arc<OwnedHandle>,
    }

    impl ProcessWaitHandle {
        pub fn wait_timeout(&self, timeout_ms: u32) -> Result<Option<u32>, ProcessHostError> {
            // SAFETY: `self.process` is a valid shared Win32 process handle.
            unsafe {
                let waited = WaitForSingleObject(self.process.as_raw_handle(), timeout_ms);
                if waited != WAIT_OBJECT_0 {
                    return Ok(None);
                }
                let mut code: u32 = 0;
                if GetExitCodeProcess(self.process.as_raw_handle(), &mut code) == 0 {
                    return Err(ProcessHostError::Io(io::Error::last_os_error()));
                }
                Ok(Some(code))
            }
        }
    }

    fn create_pipe_pair() -> Result<(OwnedHandle, OwnedHandle), ProcessHostError> {
        let mut r: RawHandle = std::ptr::null_mut();
        let mut w: RawHandle = std::ptr::null_mut();
        let sa = SecurityAttributes {
            n_length: size_of::<SecurityAttributes>() as u32,
            lp_security_descriptor: std::ptr::null_mut(),
            b_inherit_handle: 0,
        };
        // SAFETY: pointers `r`, `w`, and `sa` are valid stack allocations.
        let ok = unsafe { CreatePipe(&mut r, &mut w, &sa, 0) };
        if ok == 0 {
            return Err(ProcessHostError::Io(io::Error::last_os_error()));
        }
        // SAFETY: `CreatePipe` returned owned handles.
        unsafe {
            Ok((
                OwnedHandle::from_raw_handle(r),
                OwnedHandle::from_raw_handle(w),
            ))
        }
    }

    fn set_inheritable(handle: &OwnedHandle) -> Result<(), ProcessHostError> {
        // SAFETY: `handle` is an open handle owned by caller.
        let ok = unsafe {
            SetHandleInformation(
                handle.as_raw_handle(),
                HANDLE_FLAG_INHERIT,
                HANDLE_FLAG_INHERIT,
            )
        };
        if ok == 0 {
            return Err(ProcessHostError::Io(io::Error::last_os_error()));
        }
        Ok(())
    }

    fn query_creation_time(handle: RawHandle) -> Result<u64, ProcessHostError> {
        // SAFETY: `handle` is an open process handle and `FileTime` structs are stack POD.
        unsafe {
            let mut created: FileTime = zeroed();
            let mut exited: FileTime = zeroed();
            let mut kernel: FileTime = zeroed();
            let mut user: FileTime = zeroed();
            if GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) == 0 {
                return Err(ProcessHostError::Io(io::Error::last_os_error()));
            }
            Ok((u64::from(created.dw_high_date_time) << 32) | u64::from(created.dw_low_date_time))
        }
    }

    fn quote_win32_arg(arg: &str) -> String {
        if !arg.is_empty() && !arg.chars().any(|c| matches!(c, ' ' | '\t' | '"')) {
            return arg.to_string();
        }
        let mut out = String::from("\"");
        let mut backslashes = 0usize;
        for ch in arg.chars() {
            if ch == '\\' {
                backslashes += 1;
            } else if ch == '"' {
                out.push_str(&"\\".repeat(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            } else {
                out.push_str(&"\\".repeat(backslashes));
                backslashes = 0;
                out.push(ch);
            }
        }
        out.push_str(&"\\".repeat(backslashes * 2));
        out.push('"');
        out
    }

    fn build_command_line(program: &str, args: &[String]) -> Vec<u16> {
        let mut line = quote_win32_arg(program);
        for arg in args {
            line.push(' ');
            line.push_str(&quote_win32_arg(arg));
        }
        line.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn build_env_block(opts: &SpawnContainedOptions) -> Option<Vec<u16>> {
        if !opts.clear_env && opts.env.is_empty() {
            return None;
        }
        // Win32 env blocks are case-insensitive; deduplicate by uppercase key so overrides replace cleanly.
        let mut merged: BTreeMap<String, (String, String)> = BTreeMap::new();
        if !opts.clear_env {
            for (k, v) in std::env::vars() {
                merged.insert(k.to_ascii_uppercase(), (k, v));
            }
        }
        for (k, v) in &opts.env {
            merged.insert(k.to_ascii_uppercase(), (k.clone(), v.clone()));
        }
        let mut wide = Vec::new();
        for (_, (k, v)) in merged {
            wide.extend(std::ffi::OsStr::new(&k).encode_wide());
            wide.push('=' as u16);
            wide.extend(std::ffi::OsStr::new(&v).encode_wide());
            wide.push(0);
        }
        if wide.is_empty() {
            wide.push(0);
        }
        wide.push(0);
        Some(wide)
    }

    fn build_job_object(bypass: ProcessHostBypassFlags) -> Result<OwnedHandle, ProcessHostError> {
        // SAFETY: `CreateJobObjectW` returns an owned handle on success.
        let job = unsafe {
            let raw = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if raw.is_null() {
                return Err(ProcessHostError::Io(io::Error::last_os_error()));
            }
            OwnedHandle::from_raw_handle(raw)
        };
        let mut flags = 0u32;
        if !bypass.disable_kill_on_job_close {
            flags |= JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        }
        if bypass.allow_breakaway {
            flags |= JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        }
        // SAFETY: `info` is stack-allocated POD with initialized `limit_flags`.
        unsafe {
            let mut info: JobObjectExtendedLimitInformation = zeroed();
            info.basic_limit_information.limit_flags = flags;
            let ok = SetInformationJobObject(
                job.as_raw_handle(),
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
            if ok == 0 {
                return Err(ProcessHostError::Io(io::Error::last_os_error()));
            }
        }
        Ok(job)
    }

    impl JobContainedChild {
        pub fn spawn(opts: &SpawnContainedOptions) -> Result<Self, ProcessHostError> {
            Self::spawn_impl(opts, ProcessHostBypassFlags::default())
        }

        pub(crate) fn spawn_impl(
            opts: &SpawnContainedOptions,
            bypass: ProcessHostBypassFlags,
        ) -> Result<Self, ProcessHostError> {
            if opts.program.trim().is_empty() {
                return Err(ProcessHostError::InvalidArgument(
                    "program must be non-empty".to_string(),
                ));
            }
            let job = build_job_object(bypass)?;
            let job_list: [RawHandle; 1] = [job.as_raw_handle()];

            let (in_r, in_w) = create_pipe_pair()?;
            let (out_r, out_w) = create_pipe_pair()?;
            let mut err_handles = if opts.conpty {
                None
            } else {
                Some(create_pipe_pair()?)
            };

            let mut attr_count = 1u32; // JOB_LIST always present
            let mut h_pc: RawHandle = std::ptr::null_mut();
            let mut pseudo_guard: Option<PseudoConsoleGuard> = None;

            if opts.conpty {
                let cols = if opts.conpty_cols == 0 {
                    80
                } else {
                    opts.conpty_cols
                };
                let rows = if opts.conpty_rows == 0 {
                    25
                } else {
                    opts.conpty_rows
                };
                let coord = Coord {
                    x: cols as i16,
                    y: rows as i16,
                };
                // SAFETY: `in_r` and `out_w` are valid pipe handles for ConPTY.
                let hr = unsafe {
                    CreatePseudoConsole(
                        coord,
                        in_r.as_raw_handle(),
                        out_w.as_raw_handle(),
                        0,
                        &mut h_pc,
                    )
                };
                if hr != 0 || h_pc.is_null() {
                    return Err(ProcessHostError::ProcessCreationFailed(
                        io::Error::from_raw_os_error(hr),
                    ));
                }
                pseudo_guard = Some(PseudoConsoleGuard { h_pc });
                attr_count += 1;
            } else if !bypass.skip_handle_list {
                attr_count += 1;
            }

            let mut attr_list = AttrListGuard::new(attr_count)?;
            // SAFETY: `job_list` outlives `CreateProcessW` and `attr_list`.
            let ok_job = unsafe {
                UpdateProcThreadAttribute(
                    attr_list.as_mut_ptr(),
                    0,
                    PROC_THREAD_ATTRIBUTE_JOB_LIST,
                    job_list.as_ptr().cast::<c_void>(),
                    size_of::<[RawHandle; 1]>(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            if ok_job == 0 {
                return Err(ProcessHostError::Io(io::Error::last_os_error()));
            }

            let mut handle_whitelist: Vec<RawHandle> = Vec::new();
            if opts.conpty {
                // SAFETY: MSDN requires passing `h_pc` directly as `lpValue` for `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`.
                let ok_pc = unsafe {
                    UpdateProcThreadAttribute(
                        attr_list.as_mut_ptr(),
                        0,
                        PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                        h_pc.cast::<c_void>(),
                        size_of::<RawHandle>(),
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                    )
                };
                if ok_pc == 0 {
                    return Err(ProcessHostError::Io(io::Error::last_os_error()));
                }
            } else {
                let (err_r, err_w) = err_handles.take().expect("stderr pipe created");
                set_inheritable(&in_r)?;
                set_inheritable(&out_w)?;
                set_inheritable(&err_w)?;
                handle_whitelist.push(in_r.as_raw_handle());
                handle_whitelist.push(out_w.as_raw_handle());
                handle_whitelist.push(err_w.as_raw_handle());
                err_handles = Some((err_r, err_w));

                if !bypass.skip_handle_list {
                    // SAFETY: `handle_whitelist` outlives `CreateProcessW` and `attr_list`.
                    let ok_hl = unsafe {
                        UpdateProcThreadAttribute(
                            attr_list.as_mut_ptr(),
                            0,
                            PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                            handle_whitelist.as_ptr().cast::<c_void>(),
                            handle_whitelist.len() * size_of::<RawHandle>(),
                            std::ptr::null_mut(),
                            std::ptr::null_mut(),
                        )
                    };
                    if ok_hl == 0 {
                        return Err(ProcessHostError::Io(io::Error::last_os_error()));
                    }
                }
            }

            let mut cmdline = build_command_line(&opts.program, &opts.args);
            let env_block = build_env_block(opts);
            let cwd_wide: Option<Vec<u16>> = opts.cwd.as_ref().map(|p: &PathBuf| {
                Path::new(p)
                    .as_os_str()
                    .encode_wide()
                    .chain(std::iter::once(0))
                    .collect()
            });

            // SAFETY: `si` is zero-initialized and populated with live attribute list & stdio handles.
            let mut si: StartupInfoExW = unsafe { zeroed() };
            si.startup_info.cb = size_of::<StartupInfoExW>() as u32;
            si.lp_attribute_list = attr_list.as_mut_ptr();
            let b_inherit = if opts.conpty {
                // ConPTY parent may itself run under redirected pipes (RPC); `STARTF_USESTDHANDLES`
                // with zero handles stops child inheriting parent pipes instead of attaching ConPTY.
                si.startup_info.dw_flags = STARTF_USESTDHANDLES;
                0
            } else {
                let (_, err_w) = err_handles.as_ref().expect("err handles present");
                si.startup_info.dw_flags = STARTF_USESTDHANDLES;
                si.startup_info.h_std_input = in_r.as_raw_handle();
                si.startup_info.h_std_output = out_w.as_raw_handle();
                si.startup_info.h_std_error = err_w.as_raw_handle();
                1
            };

            let mut creation_flags = CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT;
            if !opts.conpty {
                creation_flags |= CREATE_NO_WINDOW;
            }
            if env_block.is_some() {
                creation_flags |= CREATE_UNICODE_ENVIRONMENT;
            }

            // SAFETY: all pointers remain valid across synchronous `CreateProcessW`.
            let pi = unsafe {
                let mut pi: ProcessInformation = zeroed();
                let ok = CreateProcessW(
                    std::ptr::null(),
                    cmdline.as_mut_ptr(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    b_inherit,
                    creation_flags,
                    env_block.as_ref().map_or(std::ptr::null(), Vec::as_ptr),
                    cwd_wide.as_ref().map_or(std::ptr::null(), Vec::as_ptr),
                    &si,
                    &mut pi,
                );
                if ok == 0 {
                    return Err(ProcessHostError::ProcessCreationFailed(
                        io::Error::last_os_error(),
                    ));
                }
                pi
            };

            // SAFETY: `pi.h_process` and `pi.h_thread` are owned handles returned by `CreateProcessW`.
            let proc_handle = unsafe { OwnedHandle::from_raw_handle(pi.h_process) };
            let thread_handle = unsafe { OwnedHandle::from_raw_handle(pi.h_thread) };

            let mut in_job: i32 = 0;
            // SAFETY: verify `IsProcessInJob` before resuming suspended child thread.
            let ok_in_job = unsafe {
                IsProcessInJob(
                    proc_handle.as_raw_handle(),
                    job.as_raw_handle(),
                    &mut in_job,
                )
            };
            if ok_in_job == 0 || in_job == 0 {
                // SAFETY: clean up child & job on failed verification.
                unsafe {
                    TerminateJobObject(job.as_raw_handle(), 1);
                }
                return Err(ProcessHostError::NotInJob);
            }

            let creation_time_100ns = query_creation_time(proc_handle.as_raw_handle())?;
            // SAFETY: thread is suspended in the verified job; resume it now.
            unsafe {
                if ResumeThread(thread_handle.as_raw_handle()) == u32::MAX {
                    TerminateJobObject(job.as_raw_handle(), 1);
                    return Err(ProcessHostError::Io(io::Error::last_os_error()));
                }
            }

            drop(in_r);
            drop(out_w);
            let err_reader = err_handles.map(|(err_r, err_w)| {
                drop(err_w);
                File::from(err_r)
            });

            Ok(Self {
                job: Some(job),
                process: Arc::new(proc_handle),
                identity: ProcessIdentity {
                    pid: pi.dw_process_id,
                    creation_time_100ns,
                },
                stdin_writer: Some(File::from(in_w)),
                stdout_reader: Some(File::from(out_r)),
                stderr_reader: err_reader,
                pseudo_console: pseudo_guard,
                terminate_on_drop: true,
            })
        }

        pub fn identity(&self) -> ProcessIdentity {
            self.identity
        }

        pub fn pid(&self) -> u32 {
            self.identity.pid
        }

        pub fn wait_handle(&self) -> ProcessWaitHandle {
            ProcessWaitHandle {
                process: Arc::clone(&self.process),
            }
        }

        pub fn terminate_tree(&self) -> Result<(), ProcessHostError> {
            let Some(job) = &self.job else {
                return Ok(());
            };
            // SAFETY: `job` is a valid job object owned by this struct.
            let ok = unsafe { TerminateJobObject(job.as_raw_handle(), 1) };
            if ok == 0 {
                return Err(ProcessHostError::Io(io::Error::last_os_error()));
            }
            Ok(())
        }

        pub fn release_pseudo_console(&mut self) {
            self.pseudo_console.take();
        }

        pub fn resize_pseudo_console(&self, cols: u16, rows: u16) -> Result<(), ProcessHostError> {
            let Some(pc) = &self.pseudo_console else {
                return Err(ProcessHostError::InvalidArgument(
                    "child does not have an active pseudo console".to_string(),
                ));
            };
            if cols == 0 || rows == 0 {
                return Err(ProcessHostError::InvalidArgument(
                    "pseudo console dimensions must be non-zero".to_string(),
                ));
            }
            let coord = Coord {
                x: cols.min(i16::MAX as u16) as i16,
                y: rows.min(i16::MAX as u16) as i16,
            };
            // SAFETY: `pc.h_pc` is a live `HPCON` owned by `self.pseudo_console`.
            let hr = unsafe { ResizePseudoConsole(pc.h_pc, coord) };
            if hr != 0 {
                return Err(ProcessHostError::Io(io::Error::from_raw_os_error(hr)));
            }
            Ok(())
        }

        pub fn wait_timeout(&self, timeout_ms: u32) -> Result<Option<u32>, ProcessHostError> {
            // SAFETY: `process` is a valid process handle.
            unsafe {
                let waited = WaitForSingleObject(self.process.as_raw_handle(), timeout_ms);
                if waited != WAIT_OBJECT_0 {
                    return Ok(None);
                }
                let mut code: u32 = 0;
                if GetExitCodeProcess(self.process.as_raw_handle(), &mut code) == 0 {
                    return Err(ProcessHostError::Io(io::Error::last_os_error()));
                }
                Ok(Some(code))
            }
        }

        /// Drop only the job handle (`KILL_ON_JOB_CLOSE`) without calling `TerminateJobObject`.
        #[cfg(test)]
        pub(crate) fn close_job_only_for_test(&mut self) {
            self.terminate_on_drop = false;
            self.stdin_writer.take();
            self.stdout_reader.take();
            self.stderr_reader.take();
            self.pseudo_console.take();
            self.job.take();
        }
    }

    #[cfg(test)]
    pub(super) fn try_breakaway_cmd_for_test() -> bool {
        let mut cmdline: Vec<u16> = "cmd.exe /c exit 0"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: `si` and `pi` are valid stack structs with `cb` matching `StartupInfoW`.
        unsafe {
            let mut si: StartupInfoExW = zeroed();
            si.startup_info.cb = size_of::<StartupInfoW>() as u32;
            let mut pi: ProcessInformation = zeroed();
            let ok = CreateProcessW(
                std::ptr::null(),
                cmdline.as_mut_ptr(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
                0x0100_0000, // CREATE_BREAKAWAY_FROM_JOB
                std::ptr::null(),
                std::ptr::null(),
                &si,
                &mut pi,
            );
            if ok == 0 {
                return false;
            }
            let p = OwnedHandle::from_raw_handle(pi.h_process);
            let _t = OwnedHandle::from_raw_handle(pi.h_thread);
            let _ = TerminateProcess(p.as_raw_handle(), 0);
            true
        }
    }

    impl Drop for JobContainedChild {
        fn drop(&mut self) {
            self.stdin_writer.take();
            self.stdout_reader.take();
            self.stderr_reader.take();
            if self.terminate_on_drop
                && let Some(job) = &self.job
            {
                // SAFETY: clean best-effort job tree kill when owner drops normally.
                unsafe {
                    let _ = TerminateJobObject(job.as_raw_handle(), 1);
                }
            }
            self.pseudo_console.take();
            self.job.take();
        }
    }

    pub fn attest_quiescence(
        identities: &[ProcessIdentity],
        escape_flagged: bool,
    ) -> QuiescenceStatus {
        attest_quiescence_impl(
            identities,
            escape_flagged,
            ProcessHostBypassFlags::default(),
        )
    }

    pub(crate) fn attest_quiescence_impl(
        identities: &[ProcessIdentity],
        escape_flagged: bool,
        bypass: ProcessHostBypassFlags,
    ) -> QuiescenceStatus {
        if bypass.skip_quiescence_check {
            return QuiescenceStatus::Terminated;
        }
        if escape_flagged && !bypass.ignore_escape_flag {
            return QuiescenceStatus::UnknownEscape {
                reason: "execution context invoked an out-of-job OS escape primitive".to_string(),
            };
        }
        for identity in identities {
            // SAFETY: querying existence & creation time of candidate `pid`.
            unsafe {
                let raw = OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
                    0,
                    identity.pid,
                );
                if raw.is_null() {
                    // Fail closed on `ERROR_ACCESS_DENIED` or unexpected OS errors; only
                    // `ERROR_INVALID_PARAMETER (87)` proves the PID no longer exists (`P1 #7`).
                    if io::Error::last_os_error().raw_os_error() == Some(87) {
                        continue;
                    }
                    return QuiescenceStatus::Running;
                }
                let handle = OwnedHandle::from_raw_handle(raw);
                if !bypass.check_pid_only {
                    let Ok(actual_ctime) = query_creation_time(handle.as_raw_handle()) else {
                        // Never assume quiescence if creation time cannot be verified (`P1 #7`).
                        return QuiescenceStatus::Running;
                    };
                    if actual_ctime != identity.creation_time_100ns {
                        // PID was reused by an unrelated process (`PH-04`).
                        continue;
                    }
                }
                let waited = WaitForSingleObject(handle.as_raw_handle(), 0);
                let mut code = 0u32;
                let got_code = GetExitCodeProcess(handle.as_raw_handle(), &mut code) != 0;
                if waited != WAIT_OBJECT_0
                    || (got_code && code == STILL_ACTIVE && waited != WAIT_OBJECT_0)
                {
                    return QuiescenceStatus::Running;
                }
            }
        }
        QuiescenceStatus::Terminated
    }

    pub fn spawn_parent_death_watchdog(
        parent_pid: u32,
        on_parent_dead: Box<dyn FnOnce() + Send + 'static>,
    ) -> Result<(), ProcessHostError> {
        // SAFETY: `OpenProcess(SYNCHRONIZE, ...)` returns a waitable handle for `parent_pid`.
        let raw = unsafe { OpenProcess(SYNCHRONIZE, 0, parent_pid) };
        if raw.is_null() {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(87) {
                on_parent_dead();
                std::process::exit(0);
            }
            return Err(ProcessHostError::Io(err));
        }
        // SAFETY: `raw` is a newly opened handle owned by the watchdog thread.
        let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        std::thread::spawn(move || {
            // SAFETY: blocking indefinitely on valid `parent_pid` process handle until exit.
            unsafe {
                let _ = WaitForSingleObject(handle.as_raw_handle(), u32::MAX);
            }
            on_parent_dead();
            std::process::exit(0);
        });
        Ok(())
    }

    use std::path::PathBuf;
}

#[cfg(unix)]
mod platform {
    use super::{
        Arc, ProcessHostBypassFlags, ProcessHostError, ProcessIdentity, QuiescenceStatus,
        SpawnContainedOptions, io,
    };
    use std::fs::File;
    use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
    use std::os::unix::process::{CommandExt as _, ExitStatusExt as _};
    use std::process::{Child, Command, ExitStatus, Stdio};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    static PTSNAME_LOCK: Mutex<()> = Mutex::new(());

    const O_RDWR: core::ffi::c_int = 2;
    const F_SETFD: core::ffi::c_int = 2;
    const FD_CLOEXEC: core::ffi::c_int = 1;
    const SIGKILL: core::ffi::c_int = 9;
    const EPERM: core::ffi::c_int = 1;
    const ESRCH: core::ffi::c_int = 3;

    #[cfg(target_os = "macos")]
    const O_NOCTTY: core::ffi::c_int = 0x20000;
    #[cfg(target_os = "linux")]
    const O_NOCTTY: core::ffi::c_int = 0x100;

    #[cfg(target_os = "macos")]
    const TIOCSWINSZ: core::ffi::c_ulong = 0x8008_7467;
    #[cfg(target_os = "linux")]
    const TIOCSWINSZ: core::ffi::c_ulong = 0x5414;

    #[cfg(target_os = "macos")]
    const TIOCSCTTY: core::ffi::c_ulong = 0x2000_7461;
    #[cfg(target_os = "linux")]
    const TIOCSCTTY: core::ffi::c_ulong = 0x540E;

    #[cfg(target_os = "linux")]
    const PR_SET_PDEATHSIG: core::ffi::c_int = 1;

    #[repr(C)]
    struct Winsize {
        ws_row: u16,
        ws_col: u16,
        ws_xpixel: u16,
        ws_ypixel: u16,
    }

    unsafe extern "C" {
        fn getpid() -> core::ffi::c_int;
        fn getppid() -> core::ffi::c_int;
        fn setpgid(pid: core::ffi::c_int, pgid: core::ffi::c_int) -> core::ffi::c_int;
        fn setsid() -> core::ffi::c_int;
        fn kill(pid: core::ffi::c_int, sig: core::ffi::c_int) -> core::ffi::c_int;
        fn _exit(status: core::ffi::c_int) -> !;
        fn posix_openpt(oflag: core::ffi::c_int) -> core::ffi::c_int;
        fn grantpt(fildes: core::ffi::c_int) -> core::ffi::c_int;
        fn unlockpt(fildes: core::ffi::c_int) -> core::ffi::c_int;
        fn ptsname(fildes: core::ffi::c_int) -> *const core::ffi::c_char;
        fn open(pathname: *const core::ffi::c_char, flags: core::ffi::c_int, ...)
        -> core::ffi::c_int;
        fn dup2(oldfd: core::ffi::c_int, newfd: core::ffi::c_int) -> core::ffi::c_int;
        fn close(fd: core::ffi::c_int) -> core::ffi::c_int;
        fn fcntl(fd: core::ffi::c_int, cmd: core::ffi::c_int, ...) -> core::ffi::c_int;
        fn ioctl(fd: core::ffi::c_int, request: core::ffi::c_ulong, ...) -> core::ffi::c_int;
        #[cfg(target_os = "linux")]
        fn prctl(
            option: core::ffi::c_int,
            arg2: core::ffi::c_ulong,
            arg3: core::ffi::c_ulong,
            arg4: core::ffi::c_ulong,
            arg5: core::ffi::c_ulong,
        ) -> core::ffi::c_int;
    }

    struct UnixChildState {
        child: Child,
        cached_exit_code: Option<u32>,
        terminated: bool,
    }

    pub struct JobContainedChild {
        state: Arc<Mutex<UnixChildState>>,
        identity: ProcessIdentity,
        pty_master: Mutex<Option<OwnedFd>>,
        pub stdin_writer: Option<File>,
        pub stdout_reader: Option<File>,
        pub stderr_reader: Option<File>,
    }

    #[derive(Clone)]
    pub struct ProcessWaitHandle {
        state: Arc<Mutex<UnixChildState>>,
    }

    fn status_to_exit_code(status: ExitStatus) -> u32 {
        status.code().map(|code| code as u32).unwrap_or_else(|| {
            status
                .signal()
                .map(|sig| 128_u32.saturating_add(sig as u32))
                .unwrap_or(1)
        })
    }

    fn set_cloexec(fd: core::ffi::c_int) -> io::Result<()> {
        // SAFETY: fcntl(F_SETFD, FD_CLOEXEC) operates strictly on an open descriptor owned here.
        if unsafe { fcntl(fd, F_SETFD, FD_CLOEXEC) } == -1 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn set_pty_window_size(fd: core::ffi::c_int, cols: u16, rows: u16) -> Result<(), ProcessHostError> {
        let ws = Winsize {
            ws_row: rows.max(1),
            ws_col: cols.max(1),
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: `ws` is a valid C `winsize` passed to `TIOCSWINSZ` on a PTY master FD.
        if unsafe { ioctl(fd, TIOCSWINSZ, &ws) } == -1 {
            return Err(ProcessHostError::Io(io::Error::last_os_error()));
        }
        Ok(())
    }

    fn open_unix_pty_pair(cols: u16, rows: u16) -> Result<(OwnedFd, OwnedFd), ProcessHostError> {
        let _guard = PTSNAME_LOCK
            .lock()
            .map_err(|_| ProcessHostError::Io(io::Error::other("ptsname mutex poisoned")))?;
        // SAFETY: posix_openpt allocates a fresh PTY master FD.
        let master_raw = unsafe { posix_openpt(O_RDWR | O_NOCTTY) };
        if master_raw < 0 {
            return Err(ProcessHostError::Io(io::Error::last_os_error()));
        }
        // SAFETY: `master_raw` is a newly opened owned FD.
        let master_fd = unsafe { OwnedFd::from_raw_fd(master_raw) };
        set_cloexec(master_fd.as_raw_fd()).map_err(ProcessHostError::Io)?;

        // SAFETY: grantpt/unlockpt/ptsname called on owned master FD under `PTSNAME_LOCK`.
        if unsafe { grantpt(master_fd.as_raw_fd()) } != 0 {
            return Err(ProcessHostError::Io(io::Error::last_os_error()));
        }
        if unsafe { unlockpt(master_fd.as_raw_fd()) } != 0 {
            return Err(ProcessHostError::Io(io::Error::last_os_error()));
        }
        let name_ptr = unsafe { ptsname(master_fd.as_raw_fd()) };
        if name_ptr.is_null() {
            return Err(ProcessHostError::Io(io::Error::last_os_error()));
        }
        // SAFETY: ptsname returns a NUL-terminated static buffer protected by `PTSNAME_LOCK`.
        let slave_name = unsafe { std::ffi::CStr::from_ptr(name_ptr) }.to_owned();

        // SAFETY: open slave PTY device path with O_RDWR | O_NOCTTY.
        let slave_raw = unsafe { open(slave_name.as_ptr(), O_RDWR | O_NOCTTY) };
        if slave_raw < 0 {
            return Err(ProcessHostError::Io(io::Error::last_os_error()));
        }
        // SAFETY: `slave_raw` is a newly opened owned FD.
        let slave_fd = unsafe { OwnedFd::from_raw_fd(slave_raw) };
        set_cloexec(slave_fd.as_raw_fd()).map_err(ProcessHostError::Io)?;
        set_pty_window_size(master_fd.as_raw_fd(), cols, rows)?;
        Ok((master_fd, slave_fd))
    }

    impl ProcessWaitHandle {
        pub fn wait_timeout(&self, timeout_ms: u32) -> Result<Option<u32>, ProcessHostError> {
            let deadline = Instant::now() + Duration::from_millis(u64::from(timeout_ms));
            loop {
                {
                    let mut guard = self
                        .state
                        .lock()
                        .map_err(|_| ProcessHostError::Io(io::Error::other("child mutex poisoned")))?;
                    if let Some(code) = guard.cached_exit_code {
                        return Ok(Some(code));
                    }
                    if let Some(status) = guard.child.try_wait()? {
                        let code = status_to_exit_code(status);
                        guard.cached_exit_code = Some(code);
                        return Ok(Some(code));
                    }
                }
                let now = Instant::now();
                if timeout_ms == 0 || now >= deadline {
                    return Ok(None);
                }
                let remaining = deadline.saturating_duration_since(now);
                std::thread::sleep(remaining.min(Duration::from_millis(5)));
            }
        }
    }

    impl JobContainedChild {
        /// Spawn a contained child process (process group + parent-death signal on Linux).
        /// On Linux, `PR_SET_PDEATHSIG` tracks the spawning thread; callers should spawn from
        /// a persistent thread rather than an ephemeral worker thread.
        pub fn spawn(opts: &SpawnContainedOptions) -> Result<Self, ProcessHostError> {
            Self::spawn_impl(opts, ProcessHostBypassFlags::default())
        }

        pub(crate) fn spawn_impl(
            opts: &SpawnContainedOptions,
            _bypass: ProcessHostBypassFlags,
        ) -> Result<Self, ProcessHostError> {
            let mut cmd = Command::new(&opts.program);
            cmd.args(&opts.args);
            if let Some(cwd) = &opts.cwd {
                cmd.current_dir(cwd);
            }
            if opts.clear_env {
                cmd.env_clear();
            }
            cmd.envs(&opts.env);

            // SAFETY: getpid() is always safe.
            let expected_ppid = unsafe { getpid() };

            if opts.conpty {
                let (master_fd, slave_fd) =
                    open_unix_pty_pair(opts.conpty_cols, opts.conpty_rows)?;
                let slave_raw = slave_fd.as_raw_fd();
                cmd.stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                // SAFETY: pre_exec executes strictly async-signal-safe syscalls before exec.
                unsafe {
                    cmd.pre_exec(move || {
                        if setsid() == -1 {
                            return Err(io::Error::last_os_error());
                        }
                        if ioctl(slave_raw, TIOCSCTTY, 0 as core::ffi::c_int) == -1 {
                            return Err(io::Error::last_os_error());
                        }
                        for target_fd in 0..=2 {
                            if dup2(slave_raw, target_fd) == -1 {
                                return Err(io::Error::last_os_error());
                            }
                            if slave_raw == target_fd && fcntl(target_fd, F_SETFD, 0) == -1 {
                                return Err(io::Error::last_os_error());
                            }
                        }
                        if slave_raw > 2 {
                            let _ = close(slave_raw);
                        }
                        #[cfg(target_os = "linux")]
                        {
                            let _ = prctl(
                                PR_SET_PDEATHSIG,
                                SIGKILL as core::ffi::c_ulong,
                                0,
                                0,
                                0,
                            );
                            if getppid() != expected_ppid {
                                _exit(1);
                            }
                        }
                        let _ = expected_ppid;
                        Ok(())
                    });
                }

                let child = cmd
                    .spawn()
                    .map_err(ProcessHostError::ProcessCreationFailed)?;
                drop(slave_fd);

                let stdin_dup = master_fd.try_clone().map_err(ProcessHostError::Io)?;
                let stdout_dup = master_fd.try_clone().map_err(ProcessHostError::Io)?;
                let pid = child.id();
                Ok(Self {
                    state: Arc::new(Mutex::new(UnixChildState {
                        child,
                        cached_exit_code: None,
                        terminated: false,
                    })),
                    identity: ProcessIdentity {
                        pid,
                        creation_time_100ns: 0,
                    },
                    pty_master: Mutex::new(Some(master_fd)),
                    stdin_writer: Some(File::from(stdin_dup)),
                    stdout_reader: Some(File::from(stdout_dup)),
                    stderr_reader: None,
                })
            } else {
                cmd.stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                // SAFETY: pre_exec calls strictly async-signal-safe syscalls before exec.
                unsafe {
                    cmd.pre_exec(move || {
                        if setpgid(0, 0) != 0 {
                            return Err(io::Error::last_os_error());
                        }
                        #[cfg(target_os = "linux")]
                        {
                            let _ = prctl(
                                PR_SET_PDEATHSIG,
                                SIGKILL as core::ffi::c_ulong,
                                0,
                                0,
                                0,
                            );
                            if getppid() != expected_ppid {
                                _exit(1);
                            }
                        }
                        let _ = expected_ppid;
                        Ok(())
                    });
                }

                let mut child = cmd
                    .spawn()
                    .map_err(ProcessHostError::ProcessCreationFailed)?;
                let stdin_writer = child.stdin.take().map(|s| File::from(OwnedFd::from(s)));
                let stdout_reader = child.stdout.take().map(|s| File::from(OwnedFd::from(s)));
                let stderr_reader = child.stderr.take().map(|s| File::from(OwnedFd::from(s)));
                let pid = child.id();
                Ok(Self {
                    state: Arc::new(Mutex::new(UnixChildState {
                        child,
                        cached_exit_code: None,
                        terminated: false,
                    })),
                    identity: ProcessIdentity {
                        pid,
                        creation_time_100ns: 0,
                    },
                    pty_master: Mutex::new(None),
                    stdin_writer,
                    stdout_reader,
                    stderr_reader,
                })
            }
        }

        pub fn identity(&self) -> ProcessIdentity {
            self.identity
        }

        pub fn pid(&self) -> u32 {
            self.identity.pid
        }

        pub fn wait_handle(&self) -> ProcessWaitHandle {
            ProcessWaitHandle {
                state: Arc::clone(&self.state),
            }
        }

        pub fn terminate_tree(&self) -> Result<(), ProcessHostError> {
            let pid = self.identity.pid;
            if pid == 0 || pid > i32::MAX as u32 {
                return Err(ProcessHostError::InvalidArgument(format!(
                    "unsafe Unix PID `{pid}`"
                )));
            }
            {
                let mut guard = self
                    .state
                    .lock()
                    .map_err(|_| ProcessHostError::Io(io::Error::other("child mutex poisoned")))?;
                if guard.cached_exit_code.is_some() || guard.terminated {
                    return Ok(());
                }
                if let Ok(Some(status)) = guard.child.try_wait() {
                    guard.cached_exit_code = Some(status_to_exit_code(status));
                    guard.terminated = true;
                    return Ok(());
                }
                guard.terminated = true;
            }
            let pid_i32 = pid as i32;
            // SAFETY: kill(-pgid, SIGKILL) and kill(pid, SIGKILL) terminate the live contained process group.
            unsafe {
                let _ = kill(-pid_i32, SIGKILL);
                let _ = kill(pid_i32, SIGKILL);
            }
            // Reap the zombie cleanly so `attest_quiescence` does not observe `<defunct>`.
            let reap_deadline = Instant::now() + Duration::from_millis(250);
            loop {
                {
                    let mut guard = self
                        .state
                        .lock()
                        .map_err(|_| ProcessHostError::Io(io::Error::other("child mutex poisoned")))?;
                    if guard.cached_exit_code.is_some() {
                        break;
                    }
                    match guard.child.try_wait() {
                        Ok(Some(status)) => {
                            guard.cached_exit_code = Some(status_to_exit_code(status));
                            break;
                        }
                        Ok(None) => {}
                        Err(_) => break,
                    }
                }
                if Instant::now() >= reap_deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Ok(())
        }

        pub fn wait_timeout(&mut self, timeout_ms: u32) -> Result<Option<u32>, ProcessHostError> {
            self.wait_handle().wait_timeout(timeout_ms)
        }

        pub fn release_pseudo_console(&mut self) {
            if let Ok(mut guard) = self.pty_master.lock() {
                guard.take();
            }
        }

        pub fn resize_pseudo_console(
            &self,
            cols: u16,
            rows: u16,
        ) -> Result<(), ProcessHostError> {
            if cols == 0 || rows == 0 {
                return Err(ProcessHostError::InvalidArgument(
                    "PTY cols and rows must both be > 0".to_string(),
                ));
            }
            let guard = self
                .pty_master
                .lock()
                .map_err(|_| ProcessHostError::Io(io::Error::other("pty mutex poisoned")))?;
            let Some(fd) = guard.as_ref() else {
                return Err(ProcessHostError::InvalidArgument(
                    "child was not spawned with a PTY".to_string(),
                ));
            };
            set_pty_window_size(fd.as_raw_fd(), cols, rows)
        }
    }

    impl Drop for JobContainedChild {
        fn drop(&mut self) {
            let _ = self.terminate_tree();
            self.release_pseudo_console();
        }
    }

    pub fn spawn_parent_death_watchdog(
        parent_pid: u32,
        on_parent_dead: Box<dyn FnOnce() + Send + 'static>,
    ) -> Result<(), ProcessHostError> {
        if parent_pid == 0 || parent_pid > i32::MAX as u32 {
            return Err(ProcessHostError::InvalidArgument(format!(
                "invalid parent_pid `{parent_pid}`"
            )));
        }
        let parent_i32 = parent_pid as i32;
        // SAFETY: getppid() is always safe.
        let is_direct_parent = unsafe { getppid() } == parent_i32;
        std::thread::Builder::new()
            .name("zain-parent-watchdog".to_string())
            .spawn(move || {
                loop {
                    let parent_changed = is_direct_parent && unsafe { getppid() } != parent_i32;
                    // SAFETY: kill(pid, 0) probes liveness without sending a signal.
                    let missing = unsafe { kill(parent_i32, 0) } != 0
                        && io::Error::last_os_error().raw_os_error() == Some(ESRCH);
                    if parent_changed || missing {
                        on_parent_dead();
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            })
            .map(|_| ())
            .map_err(ProcessHostError::Io)
    }

    pub fn attest_quiescence(
        identities: &[ProcessIdentity],
        escape_flagged: bool,
    ) -> QuiescenceStatus {
        attest_quiescence_impl(
            identities,
            escape_flagged,
            ProcessHostBypassFlags::default(),
        )
    }

    pub(crate) fn attest_quiescence_impl(
        identities: &[ProcessIdentity],
        escape_flagged: bool,
        bypass: ProcessHostBypassFlags,
    ) -> QuiescenceStatus {
        if bypass.skip_quiescence_check {
            return QuiescenceStatus::Terminated;
        }
        if escape_flagged && !bypass.ignore_escape_flag {
            return QuiescenceStatus::UnknownEscape {
                reason: "escape primitive flagged".to_string(),
            };
        }
        for id in identities {
            if id.pid == 0 || id.pid > i32::MAX as u32 {
                return QuiescenceStatus::UnknownEscape {
                    reason: format!("invalid Unix PID `{}`", id.pid),
                };
            }
            // Note: Unix `attest_quiescence` checks PID liveness via `kill(pid, 0)`; `creation_time_100ns` is 0 on Unix.
            // SAFETY: signal 0 checks PID liveness without signalling.
            let alive = unsafe { kill(id.pid as i32, 0) } == 0
                || io::Error::last_os_error().raw_os_error() == Some(EPERM);
            if alive {
                return QuiescenceStatus::Running;
            }
        }
        QuiescenceStatus::Terminated
    }
}

pub use platform::{
    JobContainedChild, ProcessWaitHandle, attest_quiescence, spawn_parent_death_watchdog,
};

#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;
    use std::io::Read as _;

    #[test]
    fn unix_piped_spawn_exit_code_terminate_and_quiescence() {
        let opts = SpawnContainedOptions {
            program: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), "printf 'ZAIN_UNIX_OK\\n'; exit 7".to_string()],
            ..Default::default()
        };
        let mut child = JobContainedChild::spawn(&opts).expect("spawn /bin/sh");
        let code = child
            .wait_timeout(5_000)
            .expect("wait_timeout")
            .expect("child exited");
        assert_eq!(code, 7);
        assert_eq!(child.wait_timeout(0).expect("cached code"), Some(7));

        let mut out = String::new();
        if let Some(mut stdout) = child.stdout_reader.take() {
            stdout.read_to_string(&mut out).expect("read stdout");
        }
        assert!(out.contains("ZAIN_UNIX_OK"), "got `{out}`");
        assert_eq!(attest_quiescence(&[child.identity()], false), QuiescenceStatus::Terminated);
    }

    #[test]
    fn unix_pty_spawn_resize_and_terminate_reclaims_group() {
        let opts = SpawnContainedOptions {
            program: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), "sleep 30".to_string()],
            conpty: true,
            conpty_cols: 90,
            conpty_rows: 30,
            ..Default::default()
        };
        let mut child = JobContainedChild::spawn(&opts).expect("spawn unix pty");
        let id = child.identity();
        assert_eq!(attest_quiescence(&[id], false), QuiescenceStatus::Running);
        child.resize_pseudo_console(132, 40).expect("resize pty");
        child.terminate_tree().expect("terminate tree");
        assert_eq!(attest_quiescence(&[id], false), QuiescenceStatus::Terminated);
        child.release_pseudo_console();
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::ffi::c_void;
    use std::fs::File;
    use std::io::Write as _;
    use std::mem::size_of;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::time::{Duration, Instant};

    #[repr(C)]
    struct SecurityAttributes {
        n_length: u32,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: i32,
    }

    unsafe extern "system" {
        fn TerminateProcess(h_process: RawHandle, u_exit_code: u32) -> i32;
        fn CreatePipe(
            h_read_pipe: *mut RawHandle,
            h_write_pipe: *mut RawHandle,
            lp_pipe_attributes: *const SecurityAttributes,
            n_size: u32,
        ) -> i32;
        fn ReadFile(
            h_file: RawHandle,
            lp_buffer: *mut u8,
            n_number_of_bytes_to_read: u32,
            lp_number_of_bytes_read: *mut u32,
            lp_overlapped: *mut c_void,
        ) -> i32;
    }

    #[test]
    fn ph01_and_ph02_kill_on_job_close_and_quiescence_with_mutation_controls() {
        let mut opts = SpawnContainedOptions {
            program: "cmd.exe".to_string(),
            args: vec!["/c".into(), "ping -n 30 127.0.0.1 >nul".into()],
            ..Default::default()
        };
        let mut child = JobContainedChild::spawn(&opts).expect("spawn contained child");
        let id = child.identity();
        assert_eq!(attest_quiescence(&[id], false), QuiescenceStatus::Running);
        // PH-02 mutation control: skipping quiescence check lies that running child is terminated.
        assert_eq!(
            platform::attest_quiescence_impl(
                &[id],
                false,
                ProcessHostBypassFlags {
                    skip_quiescence_check: true,
                    ..Default::default()
                }
            ),
            QuiescenceStatus::Terminated
        );

        // Close ONLY the job handle (`KILL_ON_JOB_CLOSE` kills without `TerminateJobObject`).
        child.close_job_only_for_test();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline
            && attest_quiescence(&[id], false) == QuiescenceStatus::Running
        {
            std::thread::sleep(Duration::from_millis(25));
        }
        assert_eq!(
            attest_quiescence(&[id], false),
            QuiescenceStatus::Terminated
        );

        // PH-01 mutation control: disabling KILL_ON_JOB_CLOSE leaves child alive after job handle closes!
        let mut mutant_child = JobContainedChild::spawn_impl(
            &opts,
            ProcessHostBypassFlags {
                disable_kill_on_job_close: true,
                ..Default::default()
            },
        )
        .expect("spawn mutant");
        let mutant_id = mutant_child.identity();
        mutant_child.close_job_only_for_test();
        std::thread::sleep(Duration::from_millis(120));
        assert_eq!(
            attest_quiescence(&[mutant_id], false),
            QuiescenceStatus::Running,
            "mutation control: disabling KILL_ON_JOB_CLOSE leaves process running after job closes"
        );
        // Clean up mutant process directly.
        unsafe extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> RawHandle;
        }
        unsafe {
            let h = OpenProcess(0x0001 /* PROCESS_TERMINATE */, 0, mutant_id.pid);
            if !h.is_null() {
                let owned = OwnedHandle::from_raw_handle(h);
                let _ = TerminateProcess(owned.as_raw_handle(), 1);
            }
        }
        opts.conpty = true;
        let conpty_child = JobContainedChild::spawn(&opts).expect("ConPTY + Job spawn succeeds");
        let conpty_id = conpty_child.identity();
        conpty_child
            .terminate_tree()
            .expect("terminate ConPTY tree");
        drop(conpty_child);
        let conpty_deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < conpty_deadline
            && attest_quiescence(&[conpty_id], false) == QuiescenceStatus::Running
        {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            attest_quiescence(&[conpty_id], false),
            QuiescenceStatus::Terminated
        );
    }

    #[test]
    fn ph03_ph04_ph05_ph06_guards_and_mutation_controls() {
        // Check if running inside child probe mode for PH-03 or PH-06:
        if std::env::var_os("ZAIN_PH03_PROBE").is_some() {
            if platform::try_breakaway_cmd_for_test() {
                std::process::exit(0);
            }
            std::process::exit(5); // Access denied / breakaway refused!
        }
        if let Some(raw_str) = std::env::var_os("ZAIN_PH06_SECRET_H") {
            let hval: usize = raw_str.to_string_lossy().parse().expect("handle usize");
            let mut buf = [0u8; 32];
            let mut read = 0u32;
            let ok = unsafe {
                ReadFile(
                    hval as RawHandle,
                    buf.as_mut_ptr(),
                    32,
                    &mut read,
                    std::ptr::null_mut(),
                )
            };
            if ok != 0 && read > 0 {
                std::process::exit(42); // Inherited secret pipe read succeeded!
            }
            std::process::exit(0); // Secret pipe stripped by HANDLE_LIST!
        }

        // PH-03: Child tries CREATE_BREAKAWAY_FROM_JOB. Fails under default Job, succeeds under BREAKAWAY_OK mutant!
        let exe = std::env::current_exe().expect("current test exe");
        let mut ph03_opts = SpawnContainedOptions {
            program: exe.to_string_lossy().to_string(),
            args: vec![
                "--exact".into(),
                "process_host::tests::ph03_ph04_ph05_ph06_guards_and_mutation_controls".into(),
            ],
            ..Default::default()
        };
        ph03_opts.env.insert("ZAIN_PH03_PROBE".into(), "1".into());
        let child_safe = JobContainedChild::spawn(&ph03_opts).expect("spawn ph03 safe");
        let code_safe = child_safe
            .wait_timeout(5000)
            .expect("wait")
            .expect("exited");
        assert_eq!(
            code_safe, 5,
            "PH-03 must refuse CREATE_BREAKAWAY_FROM_JOB with exit=5"
        );

        let child_mutant = JobContainedChild::spawn_impl(
            &ph03_opts,
            ProcessHostBypassFlags {
                allow_breakaway: true,
                ..Default::default()
            },
        )
        .expect("spawn ph03 mutant");
        let code_mutant = child_mutant
            .wait_timeout(5000)
            .expect("wait")
            .expect("exited");
        assert_eq!(
            code_mutant, 0,
            "mutation control: JOB_OBJECT_LIMIT_BREAKAWAY_OK allows child breakaway"
        );

        // PH-04: Mismatched creation_time_100ns treats reused PID as terminated, whereas PID-only lies Running.
        let fake_reused = ProcessIdentity {
            pid: std::process::id(),
            creation_time_100ns: 1,
        };
        assert_eq!(
            attest_quiescence(&[fake_reused], false),
            QuiescenceStatus::Terminated
        );
        assert_eq!(
            platform::attest_quiescence_impl(
                &[fake_reused],
                false,
                ProcessHostBypassFlags {
                    check_pid_only: true,
                    ..Default::default()
                }
            ),
            QuiescenceStatus::Running
        );

        // PH-05: Escape primitive classified (incl. shell-wrapped) & quiescence returns UnknownEscape.
        assert!(
            classify_escape_risk(
                "wmic.exe",
                &["process".into(), "call".into(), "create".into()]
            )
            .is_some()
        );
        assert!(classify_escape_risk("schtasks", &["/run".into()]).is_some());
        assert!(
            classify_escape_risk(
                "cmd.exe",
                &["/c".into(), "wmic process call create calc".into()]
            )
            .is_some()
        );
        assert!(
            classify_escape_risk("cmd.exe", &["/c".into(), "schtasks /run /tn x".into()]).is_some()
        );
        assert!(
            classify_escape_risk(
                "cmd.exe",
                &["/c".into(), "sc create evil binPath= cmd".into()]
            )
            .is_some()
        );
        assert!(
            classify_escape_risk("cmd.exe", &["/c".into(), "echo src/create.ts".into()]).is_none()
        );
        assert!(matches!(
            attest_quiescence(&[], true),
            QuiescenceStatus::UnknownEscape { .. }
        ));
        assert_eq!(
            platform::attest_quiescence_impl(
                &[],
                true,
                ProcessHostBypassFlags {
                    ignore_escape_flag: true,
                    ..Default::default()
                }
            ),
            QuiescenceStatus::Terminated
        );

        // PH-06: Extra inheritable pipe blocked by PROC_THREAD_ATTRIBUTE_HANDLE_LIST, leaked when skipped!
        let (sec_r, sec_w) = unsafe {
            let mut r = std::ptr::null_mut();
            let mut w = std::ptr::null_mut();
            let sa = SecurityAttributes {
                n_length: size_of::<SecurityAttributes>() as u32,
                lp_security_descriptor: std::ptr::null_mut(),
                b_inherit_handle: 1,
            };
            assert_ne!(CreatePipe(&mut r, &mut w, &sa, 0), 0);
            (
                OwnedHandle::from_raw_handle(r),
                OwnedHandle::from_raw_handle(w),
            )
        };
        let mut wf = File::from(sec_w);
        wf.write_all(b"TOPSECRET").expect("write pipe");
        wf.flush().expect("flush");
        let mut ph06_opts = SpawnContainedOptions {
            program: exe.to_string_lossy().to_string(),
            args: vec![
                "--exact".into(),
                "process_host::tests::ph03_ph04_ph05_ph06_guards_and_mutation_controls".into(),
            ],
            ..Default::default()
        };
        ph06_opts.env.insert(
            "ZAIN_PH06_SECRET_H".into(),
            (sec_r.as_raw_handle() as usize).to_string(),
        );

        let hl_safe = JobContainedChild::spawn(&ph06_opts).expect("spawn hl safe");
        let hl_safe_code = hl_safe.wait_timeout(5000).expect("wait").expect("exited");
        assert_eq!(
            hl_safe_code, 0,
            "PH-06 HANDLE_LIST must hide unrelated inheritable handle"
        );

        let hl_mutant = JobContainedChild::spawn_impl(
            &ph06_opts,
            ProcessHostBypassFlags {
                skip_handle_list: true,
                ..Default::default()
            },
        )
        .expect("spawn hl mutant");
        let hl_mutant_code = hl_mutant.wait_timeout(5000).expect("wait").expect("exited");
        assert_eq!(
            hl_mutant_code, 42,
            "mutation control: omitting HANDLE_LIST leaks inheritable handle to child"
        );
        drop(wf);
    }
}
