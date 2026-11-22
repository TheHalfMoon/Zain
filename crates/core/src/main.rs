#![forbid(unsafe_code)]

use ::std::io::Write as _;
use ::std::path::PathBuf;

enum CoreProcessError {
    Frame(::zain_contracts::FrameError),
    State(::zain_core::StateError),
    DataRoot(::zain_core::data_root_lock::DataRootLockError),
    FencingEpoch(::zain_core::FencingEpochStoreError),
    Ledger(::zain_core::LedgerStoreError),
    Chunk(::zain_contracts::ChunkReassemblyError),
    UnexpectedInboundKind,
}

impl ::std::fmt::Debug for CoreProcessError {
    fn fmt(&self, formatter: &mut ::std::fmt::Formatter<'_>) -> ::std::fmt::Result {
        match self {
            Self::Frame(error) => formatter.debug_tuple("Frame").field(error).finish(),
            Self::State(error) => formatter.debug_tuple("State").field(error).finish(),
            Self::DataRoot(error) => formatter.debug_tuple("DataRoot").field(error).finish(),
            Self::FencingEpoch(error) => {
                formatter.debug_tuple("FencingEpoch").field(error).finish()
            }
            Self::Ledger(error) => formatter.debug_tuple("Ledger").field(error).finish(),
            Self::Chunk(error) => formatter.debug_tuple("Chunk").field(error).finish(),
            Self::UnexpectedInboundKind => formatter.debug_tuple("UnexpectedInboundKind").finish(),
        }
    }
}

impl From<::zain_contracts::FrameError> for CoreProcessError {
    fn from(error: ::zain_contracts::FrameError) -> Self {
        Self::Frame(error)
    }
}

impl From<::zain_core::StateError> for CoreProcessError {
    fn from(error: ::zain_core::StateError) -> Self {
        Self::State(error)
    }
}

fn write_protocol_frame(
    stdout: &mut ::std::io::StdoutLock<'_>,
    envelope: &::zain_contracts::ProtocolEnvelope,
) -> Result<(), ::zain_contracts::FrameError> {
    let wire = ::zain_contracts::encode_frame(envelope)?;
    ::std::io::Write::write_all(stdout, &wire)
        .map_err(|error| ::zain_contracts::FrameError::Io { kind: error.kind() })?;
    ::std::io::Write::flush(stdout)
        .map_err(|error| ::zain_contracts::FrameError::Io { kind: error.kind() })
}

fn core_state(
    launch_id: u64,
    fencing_epoch: ::zain_contracts::FencingEpoch,
) -> ::zain_core::HandshakeState {
    let capabilities = ::zain_contracts::CapabilityList::try_from(vec![
        ::zain_contracts::Capability::Health,
        ::zain_contracts::Capability::Version,
        ::zain_contracts::Capability::Capabilities,
        ::zain_contracts::Capability::HealthObservation,
        ::zain_contracts::Capability::Cancellation,
    ])
    .expect("S1 capability set must remain within the frozen protocol budget");
    let profile = ::zain_core::CoreProfile::new("0.0.0", "s1-008-core-process", capabilities);
    ::zain_core::HandshakeState::with_fencing_epoch(
        launch_id,
        profile,
        ::zain_contracts::HealthStatus::Healthy,
        fencing_epoch,
    )
}

fn request_launch_id(request: &::zain_contracts::RequestEnvelope) -> u64 {
    match request {
        ::zain_contracts::RequestEnvelope::Health(fields) => fields.launch_id,
        ::zain_contracts::RequestEnvelope::Version(fields) => fields.launch_id,
        ::zain_contracts::RequestEnvelope::Capabilities(fields) => fields.launch_id,
        ::zain_contracts::RequestEnvelope::ObserveHealth(fields) => fields.launch_id,
    }
}

fn state_for_launch(
    state: &mut Option<::zain_core::HandshakeState>,
    launch_id: u64,
    fencing_epoch: ::zain_contracts::FencingEpoch,
) -> &mut ::zain_core::HandshakeState {
    if state.is_none() {
        *state = Some(core_state(launch_id, fencing_epoch));
    }
    state
        .as_mut()
        .expect("state must exist after launch initialization")
}

fn handle_inbound(
    state: &mut Option<::zain_core::HandshakeState>,
    chunks: &mut ::zain_contracts::ChunkReassembler,
    fencing_epoch: ::zain_contracts::FencingEpoch,
    envelope: ::zain_contracts::ProtocolEnvelope,
) -> Result<Option<::zain_contracts::ProtocolEnvelope>, CoreProcessError> {
    match envelope {
        ::zain_contracts::ProtocolEnvelope::Request(request) => {
            let launch_id = request_launch_id(&request);
            let state = state_for_launch(state, launch_id, fencing_epoch);
            let pending = state.accept_request(request)?;
            let response = state.dispatch_request(pending)?;
            Ok(Some(::zain_contracts::ProtocolEnvelope::Response(response)))
        }
        ::zain_contracts::ProtocolEnvelope::Cancel(cancel) => {
            let state = state_for_launch(state, cancel.launch_id, fencing_epoch);
            let response = state.cancel(cancel)?;
            Ok(Some(::zain_contracts::ProtocolEnvelope::Response(response)))
        }
        ::zain_contracts::ProtocolEnvelope::Chunk(chunk) => {
            let handshake = state_for_launch(state, chunk.launch_id, fencing_epoch);
            if let Some(frame_epoch) = chunk.fencing_epoch {
                handshake.validate_frame_epoch(frame_epoch)?;
            }
            let bytes = ::zain_contracts::decode_chunk_base64(&chunk.bytes)
                .map_err(CoreProcessError::Chunk)?;
            let finished = chunks
                .push(chunk.stream_id, chunk.seq, chunk.last, &bytes)
                .map_err(CoreProcessError::Chunk)?;
            match finished {
                None => Ok(None),
                Some(payload) => {
                    // Reassembly path is live; product payload dispatch waits on framed effect kinds.
                    let _ = payload;
                    let message = ::zain_contracts::ProtocolErrorText::try_from(
                        "chunk stream reassembled; no framed payload handler yet",
                    )
                    .expect("static protocol error text fits budget");
                    Ok(Some(::zain_contracts::ProtocolEnvelope::ProtocolError(
                        ::zain_contracts::ProtocolErrorEnvelope {
                            protocol_version: ::zain_contracts::ProtocolVersion::V1,
                            principal: ::zain_contracts::Principal::DesktopHost,
                            launch_id: chunk.launch_id,
                            request_id: None,
                            payload: ::zain_contracts::ProtocolErrorPayload {
                                code: ::zain_contracts::ProtocolErrorCode::UnsupportedOperation,
                                message,
                            },
                        },
                    )))
                }
            }
        }
        ::zain_contracts::ProtocolEnvelope::Response(_)
        | ::zain_contracts::ProtocolEnvelope::Event(_)
        | ::zain_contracts::ProtocolEnvelope::ProtocolError(_) => {
            Err(CoreProcessError::UnexpectedInboundKind)
        }
    }
}

fn run_loop(fencing_epoch: ::zain_contracts::FencingEpoch) -> Result<(), CoreProcessError> {
    let stdin = ::std::io::stdin();
    let mut input = stdin.lock();
    let stdout = ::std::io::stdout();
    let mut output = stdout.lock();
    let mut state = None;
    let mut chunks = ::zain_contracts::ChunkReassembler::new();

    loop {
        let inbound =
            ::zain_contracts::read_frame::<_, ::zain_contracts::ProtocolEnvelope>(&mut input)?;
        if let Some(outbound) = handle_inbound(&mut state, &mut chunks, fencing_epoch, inbound)? {
            write_protocol_frame(&mut output, &outbound)?;
        }
    }
}

fn run() -> Result<(), CoreProcessError> {
    // Dev/legacy framed path: in-memory epoch only (no data-root lock). Prefer `--data-root`.
    run_loop(::zain_contracts::FencingEpoch::INITIAL.bump())
}

fn run_with_data_root(root: PathBuf) -> Result<(), CoreProcessError> {
    let _lock = ::zain_core::data_root_lock::DataRootLock::acquire(&root)
        .map_err(CoreProcessError::DataRoot)?;
    let fencing_epoch =
        ::zain_core::mint_fencing_epoch(&root).map_err(CoreProcessError::FencingEpoch)?;
    // C-03: open (or create) the product ledger under the locked data root.
    let _ledger = ::zain_core::LedgerStore::open(&root).map_err(CoreProcessError::Ledger)?;
    run_loop(fencing_epoch)
}

fn main() -> ::std::process::ExitCode {
    let mut args = ::std::env::args().skip(1);
    match args.next().as_deref() {
        Some("--effect-spike") => {
            let Some(root) = args.next() else {
                let _ = ::std::writeln!(
                    ::std::io::stderr(),
                    "usage: zain-core --effect-spike <receipts-root>"
                );
                return ::std::process::ExitCode::from(2);
            };
            ::zain_core::effect_spike_rpc::run_effect_spike_rpc(PathBuf::from(root))
        }
        Some("--data-root") => {
            let Some(root) = args.next() else {
                let _ = ::std::writeln!(
                    ::std::io::stderr(),
                    "usage: zain-core --data-root <path>"
                );
                return ::std::process::ExitCode::from(2);
            };
            match run_with_data_root(PathBuf::from(root)) {
                Ok(()) => ::std::process::ExitCode::SUCCESS,
                Err(error) => {
                    let _ = ::std::writeln!(::std::io::stderr(), "zain-core exited: {error:?}");
                    ::std::process::ExitCode::from(1)
                }
            }
        }
        Some(other) => {
            let _ = ::std::writeln!(
                ::std::io::stderr(),
                "unknown argument `{other}`; use framed stdin protocol, --data-root <path>, or --effect-spike <root>"
            );
            ::std::process::ExitCode::from(2)
        }
        None => match run() {
            Ok(()) => ::std::process::ExitCode::SUCCESS,
            Err(error) => {
                let _ = ::std::writeln!(::std::io::stderr(), "zain-core exited: {error:?}");
                ::std::process::ExitCode::from(1)
            }
        },
    }
}
