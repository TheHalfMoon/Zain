use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use zain_contracts::{
    CancelEnvelope, CancelResponsePayload, CancellationOutcome, CapabilitiesResponsePayload,
    CapabilityList, EffectDispatchRequestPayload, EffectProposeRequestPayload,
    EffectReportRequestPayload, EventEnvelope, EventFields, FencingEpoch,
    HealthObservationEventPayload, HealthResponsePayload, HealthStatus, IdReplayError,
    IdReplayGuard, ObserveHealthResponsePayload, Principal, ProtocolVersion, RequestEnvelope,
    ResponseEnvelope, ResponseFields, VersionResponsePayload,
};

pub const MAX_IN_FLIGHT_REQUESTS: usize = 32;
pub const MAX_HEALTH_WATCHES: usize = 8;
pub const MAX_TERMINAL_RESULTS: usize = MAX_IN_FLIGHT_REQUESTS;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreProfile {
    core_version: String,
    build_id: String,
    capabilities: CapabilityList,
}

impl CoreProfile {
    pub fn new(
        core_version: impl Into<String>,
        build_id: impl Into<String>,
        capabilities: CapabilityList,
    ) -> Self {
        Self {
            core_version: core_version.into(),
            build_id: build_id.into(),
            capabilities,
        }
    }

    pub fn core_version(&self) -> &str {
        &self.core_version
    }

    pub fn build_id(&self) -> &str {
        &self.build_id
    }

    pub fn capabilities(&self) -> &CapabilityList {
        &self.capabilities
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OperationKind {
    Health,
    Version,
    Capabilities,
    ObserveHealth,
    EffectPropose,
    EffectDispatch,
    EffectReport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InFlightStatus {
    Pending,
    ActiveWatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct InFlightEntry {
    operation: OperationKind,
    status: InFlightStatus,
    event_sequence: u64,
}

#[derive(Debug, PartialEq, Eq)]
#[must_use]
pub struct PendingRequest {
    launch_id: u64,
    request_id: u64,
    operation: OperationKind,
    effect_propose: Option<EffectProposeRequestPayload>,
    effect_dispatch: Option<EffectDispatchRequestPayload>,
    effect_report: Option<EffectReportRequestPayload>,
}

impl PendingRequest {
    pub fn launch_id(&self) -> u64 {
        self.launch_id
    }

    pub fn request_id(&self) -> u64 {
        self.request_id
    }

    pub fn is_effect_propose(&self) -> bool {
        self.operation == OperationKind::EffectPropose
    }

    pub fn is_effect_dispatch(&self) -> bool {
        self.operation == OperationKind::EffectDispatch
    }

    pub fn is_effect_report(&self) -> bool {
        self.operation == OperationKind::EffectReport
    }

    pub fn effect_propose(&self) -> Option<&EffectProposeRequestPayload> {
        self.effect_propose.as_ref()
    }

    pub fn effect_dispatch(&self) -> Option<&EffectDispatchRequestPayload> {
        self.effect_dispatch.as_ref()
    }

    pub fn effect_report(&self) -> Option<&EffectReportRequestPayload> {
        self.effect_report.as_ref()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StateError {
    StaleLaunch {
        expected: u64,
        received: u64,
    },
    ReplayOrNonMonotonic {
        highest_accepted_command_id: u64,
        received: u64,
    },
    StaleEpoch {
        current: u64,
        received: u64,
    },
    InFlightBudgetExhausted {
        max: usize,
    },
    HealthWatchBudgetExhausted {
        max: usize,
    },
    PendingRequestNoLongerInFlight {
        request_id: u64,
    },
    PendingRequestMismatch {
        request_id: u64,
    },
    HealthSequenceExhausted {
        request_id: u64,
    },
}

impl fmt::Display for StateError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::StaleLaunch { expected, received } => {
                write!(formatter, "stale launch {received}; expected {expected}")
            }
            Self::ReplayOrNonMonotonic {
                highest_accepted_command_id,
                received,
            } => write!(
                formatter,
                "command id {received} is not greater than high-water {highest_accepted_command_id}"
            ),
            Self::StaleEpoch { current, received } => {
                write!(
                    formatter,
                    "stale fencing epoch {received}; current {current}"
                )
            }
            Self::InFlightBudgetExhausted { max } => {
                write!(formatter, "in-flight request budget exhausted at {max}")
            }
            Self::HealthWatchBudgetExhausted { max } => {
                write!(formatter, "health-watch budget exhausted at {max}")
            }
            Self::PendingRequestNoLongerInFlight { request_id } => {
                write!(
                    formatter,
                    "pending request {request_id} is no longer in flight"
                )
            }
            Self::PendingRequestMismatch { request_id } => {
                write!(
                    formatter,
                    "pending request {request_id} does not match reserved state"
                )
            }
            Self::HealthSequenceExhausted { request_id } => {
                write!(
                    formatter,
                    "health sequence exhausted for request {request_id}"
                )
            }
        }
    }
}

impl std::error::Error for StateError {}

#[derive(Debug, PartialEq, Eq)]
pub struct HandshakeState {
    launch_id: u64,
    fencing_epoch: FencingEpoch,
    cmd_replay: IdReplayGuard,
    health_status: HealthStatus,
    profile: CoreProfile,
    in_flight: BTreeMap<u64, InFlightEntry>,
    terminal_results: VecDeque<u64>,
}

impl HandshakeState {
    /// Mint a connection fencing epoch (`INITIAL.bump()`) and empty cmd-id space.
    pub fn new(launch_id: u64, profile: CoreProfile, health_status: HealthStatus) -> Self {
        Self::with_fencing_epoch(
            launch_id,
            profile,
            health_status,
            FencingEpoch::INITIAL.bump(),
        )
    }

    /// Construct with an already-minted/persisted fencing epoch (SEC-09 / 07 §3).
    pub fn with_fencing_epoch(
        launch_id: u64,
        profile: CoreProfile,
        health_status: HealthStatus,
        fencing_epoch: FencingEpoch,
    ) -> Self {
        Self {
            launch_id,
            fencing_epoch,
            cmd_replay: IdReplayGuard::new(),
            health_status,
            profile,
            in_flight: BTreeMap::new(),
            terminal_results: VecDeque::new(),
        }
    }

    pub fn launch_id(&self) -> u64 {
        self.launch_id
    }

    pub fn fencing_epoch(&self) -> FencingEpoch {
        self.fencing_epoch
    }

    pub fn highest_accepted_command_id(&self) -> Option<u64> {
        self.cmd_replay.last()
    }

    pub fn health_status(&self) -> HealthStatus {
        self.health_status
    }

    /// Refuse frames carrying a lower fencing epoch than the Core's current epoch.
    pub fn validate_frame_epoch(&self, frame: FencingEpoch) -> Result<(), StateError> {
        if !self.fencing_epoch.accepts(frame) {
            return Err(StateError::StaleEpoch {
                current: self.fencing_epoch.get(),
                received: frame.get(),
            });
        }
        Ok(())
    }

    /// Bump the connection fencing epoch and reset the Server→Core cmd-id space (07 §3).
    pub fn bump_fencing_epoch(&mut self) -> FencingEpoch {
        self.fencing_epoch = self.fencing_epoch.bump();
        self.cmd_replay = IdReplayGuard::new();
        self.in_flight.clear();
        self.terminal_results.clear();
        self.fencing_epoch
    }

    pub fn in_flight_count(&self) -> usize {
        self.in_flight.len()
    }

    pub fn health_watch_count(&self) -> usize {
        self.in_flight
            .values()
            .filter(|entry| entry.operation == OperationKind::ObserveHealth)
            .count()
    }

    pub fn terminal_result_count(&self) -> usize {
        self.terminal_results.len()
    }

    pub fn accept_request(
        &mut self,
        request: RequestEnvelope,
    ) -> Result<PendingRequest, StateError> {
        let (launch_id, request_id, operation) = request_identity(&request);
        let (effect_propose, effect_dispatch, effect_report) = match &request {
            RequestEnvelope::EffectPropose(fields) => (Some(fields.payload.clone()), None, None),
            RequestEnvelope::EffectDispatch(fields) => (None, Some(fields.payload.clone()), None),
            RequestEnvelope::EffectReport(fields) => (None, None, Some(fields.payload.clone())),
            _ => (None, None, None),
        };
        self.validate_launch(launch_id)?;
        // Preview before budgets so a rejected id does not advance the high-water mark.
        map_replay(self.cmd_replay.check(request_id))?;

        if self.in_flight.len() >= MAX_IN_FLIGHT_REQUESTS {
            return Err(StateError::InFlightBudgetExhausted {
                max: MAX_IN_FLIGHT_REQUESTS,
            });
        }
        if operation == OperationKind::ObserveHealth
            && self.health_watch_count() >= MAX_HEALTH_WATCHES
        {
            return Err(StateError::HealthWatchBudgetExhausted {
                max: MAX_HEALTH_WATCHES,
            });
        }

        self.accept_command_id(request_id)?;
        self.in_flight.insert(
            request_id,
            InFlightEntry {
                operation,
                status: InFlightStatus::Pending,
                event_sequence: 0,
            },
        );

        Ok(PendingRequest {
            launch_id,
            request_id,
            operation,
            effect_propose,
            effect_dispatch,
            effect_report,
        })
    }

    pub fn dispatch_request(
        &mut self,
        pending: PendingRequest,
    ) -> Result<ResponseEnvelope, StateError> {
        self.validate_launch(pending.launch_id)?;
        let entry = *self.in_flight.get(&pending.request_id).ok_or(
            StateError::PendingRequestNoLongerInFlight {
                request_id: pending.request_id,
            },
        )?;

        if entry.operation != pending.operation || entry.status != InFlightStatus::Pending {
            return Err(StateError::PendingRequestMismatch {
                request_id: pending.request_id,
            });
        }

        match pending.operation {
            OperationKind::Health => {
                self.finish_request(pending.request_id);
                Ok(ResponseEnvelope::Health(ResponseFields {
                    protocol_version: ProtocolVersion::V1,
                    principal: Principal::DesktopHost,
                    launch_id: self.launch_id,
                    request_id: pending.request_id,
                    payload: HealthResponsePayload {
                        status: self.health_status,
                    },
                }))
            }
            OperationKind::Version => {
                self.finish_request(pending.request_id);
                Ok(ResponseEnvelope::Version(ResponseFields {
                    protocol_version: ProtocolVersion::V1,
                    principal: Principal::DesktopHost,
                    launch_id: self.launch_id,
                    request_id: pending.request_id,
                    payload: VersionResponsePayload {
                        core_version: self.profile.core_version.clone(),
                        build_id: self.profile.build_id.clone(),
                        fencing_epoch: Some(self.fencing_epoch),
                    },
                }))
            }
            OperationKind::Capabilities => {
                self.finish_request(pending.request_id);
                Ok(ResponseEnvelope::Capabilities(ResponseFields {
                    protocol_version: ProtocolVersion::V1,
                    principal: Principal::DesktopHost,
                    launch_id: self.launch_id,
                    request_id: pending.request_id,
                    payload: CapabilitiesResponsePayload {
                        capabilities: self.profile.capabilities.clone(),
                    },
                }))
            }
            OperationKind::ObserveHealth => {
                let reserved = self.in_flight.get_mut(&pending.request_id).ok_or(
                    StateError::PendingRequestNoLongerInFlight {
                        request_id: pending.request_id,
                    },
                )?;
                reserved.status = InFlightStatus::ActiveWatch;
                Ok(ResponseEnvelope::ObserveHealth(ResponseFields {
                    protocol_version: ProtocolVersion::V1,
                    principal: Principal::DesktopHost,
                    launch_id: self.launch_id,
                    request_id: pending.request_id,
                    payload: ObserveHealthResponsePayload {},
                }))
            }
            OperationKind::EffectPropose
            | OperationKind::EffectDispatch
            | OperationKind::EffectReport => Err(StateError::PendingRequestMismatch {
                request_id: pending.request_id,
            }),
        }
    }

    /// Complete an in-flight request after an external handler (e.g. framed effect + ledger).
    pub fn complete_pending(&mut self, pending: PendingRequest) -> Result<(), StateError> {
        self.validate_launch(pending.launch_id)?;
        let entry = *self.in_flight.get(&pending.request_id).ok_or(
            StateError::PendingRequestNoLongerInFlight {
                request_id: pending.request_id,
            },
        )?;
        if entry.operation != pending.operation || entry.status != InFlightStatus::Pending {
            return Err(StateError::PendingRequestMismatch {
                request_id: pending.request_id,
            });
        }
        self.finish_request(pending.request_id);
        Ok(())
    }

    pub fn cancel(&mut self, cancel: CancelEnvelope) -> Result<ResponseEnvelope, StateError> {
        self.validate_launch(cancel.launch_id)?;
        self.accept_command_id(cancel.request_id)?;

        let outcome = if self.in_flight.remove(&cancel.target_request_id).is_some() {
            self.remember_terminal(cancel.target_request_id);
            CancellationOutcome::Cancelled
        } else if self.terminal_results.contains(&cancel.target_request_id) {
            CancellationOutcome::AlreadyTerminal
        } else {
            CancellationOutcome::UnknownTarget
        };

        Ok(ResponseEnvelope::Cancel(ResponseFields {
            protocol_version: ProtocolVersion::V1,
            principal: Principal::DesktopHost,
            launch_id: self.launch_id,
            request_id: cancel.request_id,
            payload: CancelResponsePayload { outcome },
        }))
    }

    pub fn update_health(
        &mut self,
        status: HealthStatus,
    ) -> Result<Vec<EventEnvelope>, StateError> {
        if status == self.health_status {
            return Ok(Vec::new());
        }

        for (&request_id, entry) in &self.in_flight {
            if entry.status == InFlightStatus::ActiveWatch && entry.event_sequence == u64::MAX {
                return Err(StateError::HealthSequenceExhausted { request_id });
            }
        }

        self.health_status = status;
        let mut events = Vec::with_capacity(self.health_watch_count());
        for (&request_id, entry) in &mut self.in_flight {
            if entry.status != InFlightStatus::ActiveWatch {
                continue;
            }
            entry.event_sequence += 1;
            events.push(EventEnvelope::ObserveHealth(EventFields {
                protocol_version: ProtocolVersion::V1,
                principal: Principal::DesktopHost,
                launch_id: self.launch_id,
                request_id,
                payload: HealthObservationEventPayload {
                    sequence: entry.event_sequence,
                    status,
                },
            }));
        }
        Ok(events)
    }

    fn validate_launch(&self, received: u64) -> Result<(), StateError> {
        if received != self.launch_id {
            return Err(StateError::StaleLaunch {
                expected: self.launch_id,
                received,
            });
        }
        Ok(())
    }

    /// PROTO-01: observe Server→Core cmd ids through [`IdReplayGuard`].
    fn accept_command_id(&mut self, received: u64) -> Result<(), StateError> {
        map_replay(self.cmd_replay.observe(received))
    }

    fn finish_request(&mut self, request_id: u64) {
        self.in_flight.remove(&request_id);
        self.remember_terminal(request_id);
    }

    fn remember_terminal(&mut self, request_id: u64) {
        if self.terminal_results.len() == MAX_TERMINAL_RESULTS {
            self.terminal_results.pop_front();
        }
        self.terminal_results.push_back(request_id);
    }
}

fn map_replay(result: Result<(), IdReplayError>) -> Result<(), StateError> {
    result.map_err(|error| match error {
        IdReplayError::Replay { id, last }
        | IdReplayError::NotStrictlyIncreasing { id, last } => StateError::ReplayOrNonMonotonic {
            highest_accepted_command_id: last,
            received: id,
        },
    })
}

fn request_identity(request: &RequestEnvelope) -> (u64, u64, OperationKind) {
    match request {
        RequestEnvelope::Health(fields) => {
            (fields.launch_id, fields.request_id, OperationKind::Health)
        }
        RequestEnvelope::Version(fields) => {
            (fields.launch_id, fields.request_id, OperationKind::Version)
        }
        RequestEnvelope::Capabilities(fields) => (
            fields.launch_id,
            fields.request_id,
            OperationKind::Capabilities,
        ),
        RequestEnvelope::ObserveHealth(fields) => (
            fields.launch_id,
            fields.request_id,
            OperationKind::ObserveHealth,
        ),
        RequestEnvelope::EffectPropose(fields) => (
            fields.launch_id,
            fields.request_id,
            OperationKind::EffectPropose,
        ),
        RequestEnvelope::EffectDispatch(fields) => (
            fields.launch_id,
            fields.request_id,
            OperationKind::EffectDispatch,
        ),
        RequestEnvelope::EffectReport(fields) => (
            fields.launch_id,
            fields.request_id,
            OperationKind::EffectReport,
        ),
    }
}
