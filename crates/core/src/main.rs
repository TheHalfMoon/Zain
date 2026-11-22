#![forbid(unsafe_code)]

use ::std::io::Write as _;

enum CoreProcessError {
    Frame(::zain_contracts::FrameError),
    State(::zain_core::StateError),
    UnexpectedInboundKind,
}

impl ::std::fmt::Debug for CoreProcessError {
    fn fmt(&self, formatter: &mut ::std::fmt::Formatter<'_>) -> ::std::fmt::Result {
        match self {
            Self::Frame(error) => formatter.debug_tuple("Frame").field(error).finish(),
            Self::State(error) => formatter.debug_tuple("State").field(error).finish(),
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

fn core_state(launch_id: u64) -> ::zain_core::HandshakeState {
    let capabilities = ::zain_contracts::CapabilityList::try_from(vec![
        ::zain_contracts::Capability::Health,
        ::zain_contracts::Capability::Version,
        ::zain_contracts::Capability::Capabilities,
        ::zain_contracts::Capability::HealthObservation,
        ::zain_contracts::Capability::Cancellation,
    ])
    .expect("S1 capability set must remain within the frozen protocol budget");
    let profile = ::zain_core::CoreProfile::new("0.0.0", "s1-008-core-process", capabilities);
    ::zain_core::HandshakeState::new(launch_id, profile, ::zain_contracts::HealthStatus::Healthy)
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
) -> &mut ::zain_core::HandshakeState {
    if state.is_none() {
        *state = Some(core_state(launch_id));
    }
    state
        .as_mut()
        .expect("state must exist after launch initialization")
}

fn handle_inbound(
    state: &mut Option<::zain_core::HandshakeState>,
    envelope: ::zain_contracts::ProtocolEnvelope,
) -> Result<::zain_contracts::ProtocolEnvelope, CoreProcessError> {
    match envelope {
        ::zain_contracts::ProtocolEnvelope::Request(request) => {
            let launch_id = request_launch_id(&request);
            let state = state_for_launch(state, launch_id);
            let pending = state.accept_request(request)?;
            let response = state.dispatch_request(pending)?;
            Ok(::zain_contracts::ProtocolEnvelope::Response(response))
        }
        ::zain_contracts::ProtocolEnvelope::Cancel(cancel) => {
            let state = state_for_launch(state, cancel.launch_id);
            let response = state.cancel(cancel)?;
            Ok(::zain_contracts::ProtocolEnvelope::Response(response))
        }
        ::zain_contracts::ProtocolEnvelope::Response(_)
        | ::zain_contracts::ProtocolEnvelope::Event(_)
        | ::zain_contracts::ProtocolEnvelope::Chunk(_)
        | ::zain_contracts::ProtocolEnvelope::ProtocolError(_) => {
            Err(CoreProcessError::UnexpectedInboundKind)
        }
    }
}

fn run() -> Result<(), CoreProcessError> {
    let stdin = ::std::io::stdin();
    let mut input = stdin.lock();
    let stdout = ::std::io::stdout();
    let mut output = stdout.lock();
    let mut state = None;

    loop {
        let inbound =
            ::zain_contracts::read_frame::<_, ::zain_contracts::ProtocolEnvelope>(&mut input)?;
        let outbound = handle_inbound(&mut state, inbound)?;
        write_protocol_frame(&mut output, &outbound)?;
    }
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
            ::zain_core::effect_spike_rpc::run_effect_spike_rpc(::std::path::PathBuf::from(root))
        }
        Some(other) => {
            let _ = ::std::writeln!(
                ::std::io::stderr(),
                "unknown argument `{other}`; use framed stdin protocol or --effect-spike <root>"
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
