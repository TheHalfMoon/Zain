use sha2::{Digest, Sha256};
use std::io;
use std::path::{Component, Path};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};

#[allow(unsafe_code)]
mod owner_dacl {
    use std::ffi::c_void;
    use std::io;
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

    #[repr(C)]
    struct SecurityAttributes {
        n_length: u32,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: i32,
    }

    #[repr(C)]
    struct SidAndAttributes {
        sid: *mut c_void,
        attributes: u32,
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn GetTokenInformation(
            token_handle: *mut c_void,
            token_information_class: u32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
        fn ConvertSidToStringSidW(sid: *mut c_void, string_sid: *mut *mut u16) -> i32;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string_security_descriptor: *const u16,
            string_sd_revision: u32,
            security_descriptor: *mut *mut c_void,
            security_descriptor_size: *mut u32,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(hmem: *mut c_void) -> *mut c_void;
    }

    struct LocalAllocGuard(*mut c_void);

    impl Drop for LocalAllocGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was allocated by `LocalAlloc` via Win32 security conversion APIs.
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    fn current_user_sid_string() -> io::Result<String> {
        const TOKEN_USER_CLASS: u32 = 1;
        // Win32 `GetCurrentProcessToken()` pseudo-handle (`(HANDLE)-4`) requires no `CloseHandle`.
        let pseudo_token = (-4isize) as *mut c_void;
        let mut needed: u32 = 0;
        // SAFETY: Querying required byte size for `TokenUser` passes null buffer with length 0.
        unsafe {
            GetTokenInformation(
                pseudo_token,
                TOKEN_USER_CLASS,
                std::ptr::null_mut(),
                0,
                &mut needed,
            );
        }
        if needed == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut buf = vec![0u64; (needed as usize).div_ceil(8).max(4)];
        // SAFETY: `buf` is at least `needed` bytes and aligned for `SidAndAttributes`.
        let ok = unsafe {
            GetTokenInformation(
                pseudo_token,
                TOKEN_USER_CLASS,
                buf.as_mut_ptr().cast::<c_void>(),
                (buf.len() * 8) as u32,
                &mut needed,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `GetTokenInformation(TokenUser)` initializes `SID_AND_ATTRIBUTES` at `buf` start.
        let sid = unsafe { (*(buf.as_ptr().cast::<SidAndAttributes>())).sid };
        let mut raw_sid: *mut u16 = std::ptr::null_mut();
        // SAFETY: `sid` is valid inside `buf` and `raw_sid` receives a `LocalFree`-managed UTF-16 string.
        let conv = unsafe { ConvertSidToStringSidW(sid, &mut raw_sid) };
        if conv == 0 || raw_sid.is_null() {
            return Err(io::Error::last_os_error());
        }
        let _sid_guard = LocalAllocGuard(raw_sid.cast::<c_void>());
        let mut len = 0usize;
        // SAFETY: `ConvertSidToStringSidW` guarantees a NUL-terminated UTF-16 buffer.
        unsafe {
            while *raw_sid.add(len) != 0 {
                len += 1;
            }
            Ok(String::from_utf16_lossy(std::slice::from_raw_parts(
                raw_sid, len,
            )))
        }
    }

    pub(super) fn create_owner_only_pipe(
        options: &mut ServerOptions,
        pipe_name: &str,
    ) -> io::Result<NamedPipeServer> {
        const SDDL_REVISION_1: u32 = 1;
        let user_sid = current_user_sid_string()?;
        // Protected DACL granting GENERIC_ALL strictly to the current token user SID and LocalSystem.
        let sddl = format!("D:P(A;;GA;;;{user_sid})(A;;GA;;;SY)");
        let sddl_utf16: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
        let mut sd: *mut c_void = std::ptr::null_mut();
        // SAFETY: `sddl_utf16` is NUL-terminated UTF-16 and `sd` receives the allocated security descriptor.
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_utf16.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(io::Error::last_os_error());
        }
        let _sd_guard = LocalAllocGuard(sd);
        let mut attrs = SecurityAttributes {
            n_length: std::mem::size_of::<SecurityAttributes>() as u32,
            lp_security_descriptor: sd,
            b_inherit_handle: 0,
        };
        // SAFETY: `attrs` and `_sd_guard` remain live and valid for `create_with_security_attributes_raw`.
        unsafe {
            options.create_with_security_attributes_raw(
                pipe_name,
                (&raw mut attrs).cast::<c_void>(),
            )
        }
    }
}

/// Reject empty socket paths, NUL bytes, and parent directory (`..`) traversal
/// before deriving a deterministic Windows named-pipe endpoint.
pub fn validate_socket_path(path: &Path) -> io::Result<()> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "socket path must not be empty",
        ));
    }
    if raw.contains('\0') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "socket path must not contain NUL bytes",
        ));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "socket path must not contain '..' traversal segments",
        ));
    }
    Ok(())
}

/// Convert a validated filesystem path to a Windows named pipe path:
/// `\\.\pipe\<stem>-<sha256_lower_norm_16>`.
pub fn pipe_name_for_path(path: &Path) -> io::Result<String> {
    validate_socket_path(path)?;
    let stem: String = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("zain")
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
        .take(32)
        .collect();
    let stem = if stem.is_empty() { "zain" } else { &stem };
    let normalized = path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    let digest = Sha256::digest(normalized.as_bytes());
    let hash = hex::encode(digest);
    Ok(format!(r"\\.\pipe\{}-{}", stem, &hash[..16]))
}

/// Listener wraps a Windows named pipe server, providing an accept loop
/// that matches the UnixListener interface.
pub struct Listener {
    pipe_name: String,
    current_server: NamedPipeServer,
}

impl Listener {
    pub fn bind(path: &Path) -> io::Result<Self> {
        let pipe_name = pipe_name_for_path(path)?;
        let mut options = ServerOptions::new();
        options
            .first_pipe_instance(true)
            .reject_remote_clients(true);
        match owner_dacl::create_owner_only_pipe(&mut options, &pipe_name) {
            Ok(server) => Ok(Self {
                pipe_name,
                current_server: server,
            }),
            Err(e)
                if e.raw_os_error()
                    == Some(windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED as i32) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(200));
                let mut retry_options = ServerOptions::new();
                retry_options
                    .first_pipe_instance(true)
                    .reject_remote_clients(true);
                let server = owner_dacl::create_owner_only_pipe(&mut retry_options, &pipe_name)?;
                Ok(Self {
                    pipe_name,
                    current_server: server,
                })
            }
            Err(e) => Err(e),
        }
    }

    pub async fn accept(&mut self) -> io::Result<(Stream, PipeAddr)> {
        self.current_server.connect().await?;

        let mut next_options = ServerOptions::new();
        next_options.reject_remote_clients(true);
        let connected = std::mem::replace(
            &mut self.current_server,
            owner_dacl::create_owner_only_pipe(&mut next_options, &self.pipe_name)?,
        );

        Ok((Stream::Server(connected), PipeAddr))
    }
}

/// Placeholder for the "address" of a named pipe connection.
pub struct PipeAddr;

/// Stream wraps either a NamedPipeServer (accepted connection) or
/// NamedPipeClient (outgoing connection).
pub enum Stream {
    Server(NamedPipeServer),
    Client(NamedPipeClient),
}

impl Stream {
    pub async fn connect(path: impl AsRef<Path>) -> io::Result<Self> {
        let pipe_name = pipe_name_for_path(path.as_ref())?;
        loop {
            match ClientOptions::new().open(&pipe_name) {
                Ok(client) => return Ok(Stream::Client(client)),
                Err(e)
                    if e.raw_os_error()
                        == Some(windows_sys::Win32::Foundation::ERROR_PIPE_BUSY as i32) =>
                {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                Err(e) => return Err(e),
            }
        }
    }

    pub fn into_split(self) -> (ReadHalf, WriteHalf) {
        let (read, write) = tokio::io::split(self);
        (ReadHalf { inner: read }, WriteHalf { inner: write })
    }

    pub fn split(&mut self) -> (SplitReadRef<'_>, SplitWriteRef<'_>) {
        let (read, write) = tokio::io::split(self);
        (SplitReadRef { inner: read }, SplitWriteRef { inner: write })
    }

    pub fn pair() -> io::Result<(Self, Self)> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static PAIR_COUNTER: AtomicU64 = AtomicU64::new(0);
        let counter = PAIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let pipe_name = format!(r"\\.\pipe\zain-pair-{}-{}", std::process::id(), counter);
        let mut pair_options = ServerOptions::new();
        pair_options
            .first_pipe_instance(true)
            .reject_remote_clients(true);
        let server = owner_dacl::create_owner_only_pipe(&mut pair_options, &pipe_name)?;
        let client = ClientOptions::new().open(&pipe_name)?;

        use std::future::Future;
        use std::task::{Context, Poll, Waker};
        let mut cx = Context::from_waker(Waker::noop());
        let poll = std::pin::pin!(server.connect()).poll(&mut cx);
        match poll {
            Poll::Ready(Ok(())) => {}
            Poll::Ready(Err(e)) => return Err(e),
            Poll::Pending => {}
        }

        Ok((Stream::Server(server), Stream::Client(client)))
    }
}

impl AsyncRead for Stream {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        match self.get_mut() {
            Stream::Server(s) => std::pin::Pin::new(s).poll_read(cx, buf),
            Stream::Client(c) => std::pin::Pin::new(c).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for Stream {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<io::Result<usize>> {
        match self.get_mut() {
            Stream::Server(s) => std::pin::Pin::new(s).poll_write(cx, buf),
            Stream::Client(c) => std::pin::Pin::new(c).poll_write(cx, buf),
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        match self.get_mut() {
            Stream::Server(s) => std::pin::Pin::new(s).poll_flush(cx),
            Stream::Client(c) => std::pin::Pin::new(c).poll_flush(cx),
        }
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        match self.get_mut() {
            Stream::Server(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            Stream::Client(c) => std::pin::Pin::new(c).poll_shutdown(cx),
        }
    }
}

/// Owned read half of a Stream, created by `into_split()`.
pub struct ReadHalf {
    inner: tokio::io::ReadHalf<Stream>,
}

impl AsyncRead for ReadHalf {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_read(cx, buf)
    }
}

/// Owned write half of a Stream, created by `into_split()`.
pub struct WriteHalf {
    inner: tokio::io::WriteHalf<Stream>,
}

impl AsyncWrite for WriteHalf {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<io::Result<usize>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

/// Borrowed read reference for `stream.split()`.
pub struct SplitReadRef<'a> {
    inner: tokio::io::ReadHalf<&'a mut Stream>,
}

impl<'a> AsyncRead for SplitReadRef<'a> {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_read(cx, buf)
    }
}

/// Borrowed write reference for `stream.split()`.
pub struct SplitWriteRef<'a> {
    inner: tokio::io::WriteHalf<&'a mut Stream>,
}

impl<'a> AsyncWrite for SplitWriteRef<'a> {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<io::Result<usize>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

pub fn is_socket_path(path: &Path) -> bool {
    let Ok(pipe_name) = pipe_name_for_path(path) else {
        return false;
    };
    match probe_pipe(&pipe_name) {
        Ok(_) => true,
        Err(error)
            if error.raw_os_error()
                == Some(windows_sys::Win32::Foundation::ERROR_PIPE_BUSY as i32) =>
        {
            true
        }
        Err(_) => false,
    }
}

pub fn remove_socket(_path: &Path) {}

fn probe_pipe(pipe_name: &str) -> io::Result<()> {
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(pipe_name)
        .map(|_handle| ())
}

pub fn stream_pair() -> io::Result<(Stream, Stream)> {
    Stream::pair()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    static BUSY_PIPE_TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    #[tokio::test]
    async fn sync_pipe_probes_do_not_panic_without_a_tokio_reactor() {
        let path = std::env::temp_dir().join(format!(
            "zain-plain-thread-probe-{}-{}.sock",
            std::process::id(),
            BUSY_PIPE_TEST_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let _listener = Listener::bind(&path).expect("bind named pipe");

        let probe = path.clone();
        let joined = std::thread::spawn(move || is_socket_path(&probe)).join();

        assert!(joined.is_ok(), "probing pipe panicked: {:?}", joined.err());
        assert!(joined.expect("thread joined"), "bound pipe must be live");
    }

    #[test]
    fn pipe_name_rejects_traversal_and_nul_bytes() {
        for bad in ["", "../escape.sock", r"C:\dir\..\escape.sock", "bad\0path.sock"] {
            let err = pipe_name_for_path(Path::new(bad)).unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::InvalidInput, "bad path: {bad:?}");
        }
        assert!(Listener::bind(Path::new("../escape.sock")).is_err());
    }

    #[test]
    fn pipe_name_golden_vectors_are_pinned_for_ts_sdk() {
        // sha256("c:/users/zain/appdata/local/zain/run/zain-engine-api.sock")[..16]
        let p1 = Path::new(r"C:\Users\zain\AppData\Local\zain\run\zain-engine-api.sock");
        let n1 = pipe_name_for_path(p1).expect("valid pipe");
        let d1 = hex::encode(Sha256::digest(
            b"c:/users/zain/appdata/local/zain/run/zain-engine-api.sock",
        ));
        assert_eq!(n1, format!(r"\\.\pipe\zain-engine-api-{}", &d1[..16]));
        assert_eq!(n1, pipe_name_for_path(Path::new("c:/Users/Zain/AppData/Local/Zain/run/zain-engine-api.sock")).unwrap());
    }

    #[test]
    fn pipe_name_is_stable_and_normalizes_case_and_separators() {
        let a = pipe_name_for_path(Path::new(r"C:\Temp\Zain\server.sock")).unwrap();
        let b = pipe_name_for_path(Path::new("c:/temp/zain/server.sock")).unwrap();
        assert_eq!(a, b);
        assert!(a.starts_with(r"\\.\pipe\server-"), "unexpected: {a}");
    }

    #[test]
    fn pipe_name_falls_back_when_stem_is_empty() {
        let name = pipe_name_for_path(Path::new("...")).unwrap();
        assert!(name.starts_with(r"\\.\pipe\zain-"), "unexpected: {name}");
    }

    #[tokio::test]
    async fn stream_pair_round_trips_bytes() {
        let (mut a, mut b) = stream_pair().expect("create stream pair");
        a.write_all(b"ping").await.expect("write to pipe");
        a.flush().await.expect("flush pipe");

        let mut buf = [0u8; 4];
        b.read_exact(&mut buf).await.expect("read from pipe");
        assert_eq!(&buf, b"ping");
    }

    #[tokio::test]
    async fn split_stream_supports_concurrent_read_and_write() {
        let (a, mut b) = stream_pair().expect("create stream pair");
        let (mut read, mut write) = a.into_split();

        let peer = tokio::spawn(async move {
            let mut request = [0u8; 4];
            b.read_exact(&mut request).await.expect("read request");
            assert_eq!(&request, b"ping");
            b.write_all(b"pong").await.expect("write response");
            b.flush().await.expect("flush response");
        });

        let exchange = async {
            write.write_all(b"ping").await.expect("write request");
            write.flush().await.expect("flush request");
            let mut response = [0u8; 4];
            read.read_exact(&mut response).await.expect("read response");
            assert_eq!(&response, b"pong");
        };

        tokio::time::timeout(std::time::Duration::from_secs(5), exchange)
            .await
            .expect("split stream exchange should not stall");
        peer.await.expect("peer task");
    }

    #[tokio::test]
    async fn accept_and_connect_round_trip() {
        let path = std::env::temp_dir().join(format!(
            "zain-accept-rt-{}-{}.sock",
            std::process::id(),
            BUSY_PIPE_TEST_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let mut listener = Listener::bind(&path).expect("bind named pipe");
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let mut req = [0u8; 4];
            stream.read_exact(&mut req).await.expect("read");
            assert_eq!(&req, b"ping");
            stream.write_all(b"pong").await.expect("write");
            stream.flush().await.expect("flush");
        });
        let mut client = Stream::connect(&path).await.expect("connect");
        client.write_all(b"ping").await.expect("write");
        client.flush().await.expect("flush");
        let mut rep = [0u8; 4];
        client.read_exact(&mut rep).await.expect("read");
        assert_eq!(&rep, b"pong");
        server.await.expect("server");
    }

    #[tokio::test]
    async fn busy_pipe_is_reported_as_a_live_socket_path() {
        let path = std::env::temp_dir().join(format!(
            "zain-busy-pipe-probe-{}-{}.sock",
            std::process::id(),
            BUSY_PIPE_TEST_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let _listener = Listener::bind(&path).expect("bind named pipe");
        let _client = Stream::connect(&path).await.expect("occupy named pipe");

        assert!(is_socket_path(&path));
    }
}
