use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use zain_contracts::{
    ApprovalRequestPayload, CancelEnvelope, CancelResponsePayload, CancellationOutcome,
    CapabilitiesResponsePayload, CapabilityList, CoreInboxSnapshotRequestPayload,
    CoreModeRequestPayload, CoreReqId, CoverageEvaluateRequestPayload,
    CoverageRecordContextRequestPayload, EffectDispatchRequestPayload, EffectProposeRequestPayload,
    EffectReconcileRequestPayload, EffectReportRequestPayload, EventEnvelope, EventFields,
    FencingEpoch, GrantListRequestPayload, GrantRevokeRequestPayload, HealthObservationEventPayload,
    HealthResponsePayload, HealthStatus,
    IdReplayError, IdReplayGuard, LedgerAnchorRequestPayload, LedgerExportRequestPayload,
    LedgerVerifyRequestPayload, ObserveHealthResponsePayload, OpenDispatchesRequestPayload,
    PlanSessionCloseRequestPayload, PlanSessionGetRequestPayload,
    PlanSessionInvalidateRequestPayload, PlanSessionOpenRequestPayload, PolicySetRequestPayload,
    Principal, ProtocolVersion, RequestEnvelope, ResponseEnvelope,
    ResponseFields, RolePinListRequestPayload, RolePinSetRequestPayload,
    RolePinVerifyIndependenceRequestPayload, VersionResponsePayload,
};

pub const MAX_IN_FLIGHT_REQUESTS: usize = 32;
pub const MAX_HEALTH_WATCHES: usize = 8;
pub const MAX_TERMINAL_RESULTS: usize = MAX_IN_FLIGHT_REQUESTS;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreProfile {
    core_version: String,
    build_id: String,
    capabilities: CapabilityList,
    v2_capabilities: Option<CapabilityList>,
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
            v2_capabilities: None,
        }
    }

    pub fn with_v2_capabilities(
        core_version: impl Into<String>,
        build_id: impl Into<String>,
        capabilities: CapabilityList,
        v2_capabilities: CapabilityList,
    ) -> Self {
        Self {
            core_version: core_version.into(),
            build_id: build_id.into(),
            capabilities,
            v2_capabilities: Some(v2_capabilities),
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

    pub fn capabilities_for(&self, version: ProtocolVersion) -> &CapabilityList {
        if version == ProtocolVersion::V2 {
            self.v2_capabilities.as_ref().unwrap_or(&self.capabilities)
        } else {
            &self.capabilities
        }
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
    EffectReconcile,
    CoreOpenDispatches,
    PolicySet,
    LedgerVerify,
    LedgerExport,
    LedgerAnchor,
    CoreInboxSnapshot,
    CoverageRecordContext,
    CoverageEvaluate,
    ApprovalOp,
    CoreModeOp,
    GrantList,
    GrantRevoke,
    RolePinSet,
    RolePinList,
    RolePinVerifyIndependence,
    PlanSessionOpen,
    PlanSessionGet,
    PlanSessionInvalidate,
    PlanSessionClose,
}

impl OperationKind {
    const fn requires_v2(self) -> bool {
        matches!(
            self,
            Self::EffectReconcile
                | Self::CoreOpenDispatches
                | Self::PolicySet
                | Self::LedgerVerify
                | Self::LedgerExport
                | Self::LedgerAnchor
                | Self::CoreInboxSnapshot
                | Self::CoverageRecordContext
                | Self::CoverageEvaluate
                | Self::ApprovalOp
                | Self::CoreModeOp
                | Self::GrantList
                | Self::GrantRevoke
                | Self::RolePinSet
                | Self::RolePinList
                | Self::RolePinVerifyIndependence
                | Self::PlanSessionOpen
                | Self::PlanSessionGet
                | Self::PlanSessionInvalidate
                | Self::PlanSessionClose
        )
    }

    const fn requires_fencing_epoch_in_v2(self) -> bool {
        !matches!(self, Self::Health | Self::Version | Self::Capabilities)
    }

    const fn is_external_handler(self) -> bool {
        matches!(
            self,
            Self::EffectPropose
                | Self::EffectDispatch
                | Self::EffectReport
                | Self::EffectReconcile
                | Self::CoreOpenDispatches
                | Self::PolicySet
                | Self::LedgerVerify
                | Self::LedgerExport
                | Self::LedgerAnchor
                | Self::CoreInboxSnapshot
                | Self::CoverageRecordContext
                | Self::CoverageEvaluate
                | Self::ApprovalOp
                | Self::CoreModeOp
                | Self::GrantList
                | Self::GrantRevoke
                | Self::RolePinSet
                | Self::RolePinList
                | Self::RolePinVerifyIndependence
                | Self::PlanSessionOpen
                | Self::PlanSessionGet
                | Self::PlanSessionInvalidate
                | Self::PlanSessionClose
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PendingPayload {
    None,
    EffectPropose(EffectProposeRequestPayload),
    EffectDispatch(EffectDispatchRequestPayload),
    EffectReport(EffectReportRequestPayload),
    EffectReconcile(EffectReconcileRequestPayload),
    CoreOpenDispatches(OpenDispatchesRequestPayload),
    PolicySet(PolicySetRequestPayload),
    LedgerVerify(LedgerVerifyRequestPayload),
    LedgerExport(LedgerExportRequestPayload),
    LedgerAnchor(LedgerAnchorRequestPayload),
    CoreInboxSnapshot(CoreInboxSnapshotRequestPayload),
    CoverageRecordContext(CoverageRecordContextRequestPayload),
    CoverageEvaluate(CoverageEvaluateRequestPayload),
    ApprovalOp(ApprovalRequestPayload),
    CoreModeOp(CoreModeRequestPayload),
    GrantList(GrantListRequestPayload),
    GrantRevoke(GrantRevokeRequestPayload),
    RolePinSet(RolePinSetRequestPayload),
    RolePinList(RolePinListRequestPayload),
    RolePinVerifyIndependence(RolePinVerifyIndependenceRequestPayload),
    PlanSessionOpen(PlanSessionOpenRequestPayload),
    PlanSessionGet(PlanSessionGetRequestPayload),
    PlanSessionInvalidate(PlanSessionInvalidateRequestPayload),
    PlanSessionClose(PlanSessionCloseRequestPayload),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InFlightStatus {
    Pending,
    ActiveWatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct InFlightEntry {
    protocol_version: ProtocolVersion,
    operation: OperationKind,
    status: InFlightStatus,
    event_sequence: u64,
}

#[derive(Debug, PartialEq, Eq)]
#[must_use]
pub struct PendingRequest {
    protocol_version: ProtocolVersion,
    launch_id: u64,
    request_id: u64,
    operation: OperationKind,
    payload: PendingPayload,
}

impl PendingRequest {
    pub fn protocol_version(&self) -> ProtocolVersion {
        self.protocol_version
    }

    pub fn launch_id(&self) -> u64 {
        self.launch_id
    }

    pub fn request_id(&self) -> u64 {
        self.request_id
    }

    pub fn is_external_handler(&self) -> bool {
        self.operation.is_external_handler()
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

    pub fn payload(&self) -> &PendingPayload {
        &self.payload
    }

    pub fn effect_propose(&self) -> Option<&EffectProposeRequestPayload> {
        match &self.payload {
            PendingPayload::EffectPropose(payload) => Some(payload),
            _ => None,
        }
    }

    pub fn effect_dispatch(&self) -> Option<&EffectDispatchRequestPayload> {
        match &self.payload {
            PendingPayload::EffectDispatch(payload) => Some(payload),
            _ => None,
        }
    }

    pub fn effect_report(&self) -> Option<&EffectReportRequestPayload> {
        match &self.payload {
            PendingPayload::EffectReport(payload) => Some(payload),
            _ => None,
        }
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
    MissingEpoch,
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
    UnsupportedOperationForVersion {
        protocol_version: u8,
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
            Self::MissingEpoch => {
                write!(formatter, "missing required fencing epoch for v2 request")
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
            Self::UnsupportedOperationForVersion { protocol_version } => {
                write!(
                    formatter,
                    "operation requires protocol v2 (received v{protocol_version})"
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
    core_req_seq: u64,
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
            core_req_seq: 0,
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

    pub fn next_core_req_id(&mut self) -> CoreReqId {
        self.core_req_seq = self.core_req_seq.saturating_add(1);
        CoreReqId::new(self.core_req_seq)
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

    /// Bump the connection fencing epoch and reset both Server→Core and Core→Server id spaces (07 §3).
    pub fn bump_fencing_epoch(&mut self) -> FencingEpoch {
        let next = self.fencing_epoch.bump();
        self.cmd_replay = IdReplayGuard::new();
        self.in_flight.clear();
        self.terminal_results.clear();
        self.apply_bumped_fencing_epoch(next)
    }

    /// Update the connection fencing epoch after a persisted bump (e.g. `approval.recover`), keeping monotonic Server command ids.
    pub fn apply_bumped_fencing_epoch(&mut self, next: FencingEpoch) -> FencingEpoch {
        self.fencing_epoch = next;
        self.core_req_seq = 0;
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
        self.accept_request_impl(request, false, false)
    }

    fn accept_request_impl(
        &mut self,
        request: RequestEnvelope,
        skip_epoch_guard: bool,
        skip_replay_guard: bool,
    ) -> Result<PendingRequest, StateError> {
        let (protocol_version, launch_id, fencing_epoch, request_id, operation, payload) =
            extract_request_parts(request);
        self.validate_launch(launch_id)?;
        if protocol_version == ProtocolVersion::V1 && operation.requires_v2() {
            return Err(StateError::UnsupportedOperationForVersion {
                protocol_version: 1,
            });
        }
        if !skip_epoch_guard {
            if let Some(frame_epoch) = fencing_epoch {
                self.validate_frame_epoch(frame_epoch)?;
            } else if protocol_version == ProtocolVersion::V2
                && operation.requires_fencing_epoch_in_v2()
            {
                return Err(StateError::MissingEpoch);
            }
        }
        // Preview before budgets so a rejected id does not advance the high-water mark.
        if !skip_replay_guard {
            map_replay(self.cmd_replay.check(request_id))?;
        }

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

        if !skip_replay_guard {
            self.accept_command_id(request_id)?;
        }
        self.in_flight.insert(
            request_id,
            InFlightEntry {
                protocol_version,
                operation,
                status: InFlightStatus::Pending,
                event_sequence: 0,
            },
        );

        Ok(PendingRequest {
            protocol_version,
            launch_id,
            request_id,
            operation,
            payload,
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
                    protocol_version: pending.protocol_version,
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
                    protocol_version: pending.protocol_version,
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
                let capabilities = self
                    .profile
                    .capabilities_for(pending.protocol_version)
                    .clone();
                self.finish_request(pending.request_id);
                Ok(ResponseEnvelope::Capabilities(ResponseFields {
                    protocol_version: pending.protocol_version,
                    principal: Principal::DesktopHost,
                    launch_id: self.launch_id,
                    request_id: pending.request_id,
                    payload: CapabilitiesResponsePayload { capabilities },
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
                    protocol_version: pending.protocol_version,
                    principal: Principal::DesktopHost,
                    launch_id: self.launch_id,
                    request_id: pending.request_id,
                    payload: ObserveHealthResponsePayload {},
                }))
            }
            op if op.is_external_handler() => Err(StateError::PendingRequestMismatch {
                request_id: pending.request_id,
            }),
            _ => Err(StateError::PendingRequestMismatch {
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
        if let Some(frame_epoch) = cancel.fencing_epoch {
            self.validate_frame_epoch(frame_epoch)?;
        } else if cancel.protocol_version == ProtocolVersion::V2 {
            return Err(StateError::MissingEpoch);
        }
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
            protocol_version: cancel.protocol_version,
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
        let active_v2_count = self
            .in_flight
            .values()
            .filter(|entry| {
                entry.status == InFlightStatus::ActiveWatch
                    && entry.protocol_version == ProtocolVersion::V2
            })
            .count();
        let mut next_core_req = self.core_req_seq;
        let _ = active_v2_count;
        let mut events = Vec::with_capacity(self.health_watch_count());
        for (&request_id, entry) in &mut self.in_flight {
            if entry.status != InFlightStatus::ActiveWatch {
                continue;
            }
            entry.event_sequence += 1;
            let event_id = if entry.protocol_version == ProtocolVersion::V2 {
                next_core_req = next_core_req.saturating_add(1);
                next_core_req
            } else {
                request_id
            };
            events.push(EventEnvelope::ObserveHealth(EventFields {
                protocol_version: entry.protocol_version,
                principal: Principal::DesktopHost,
                launch_id: self.launch_id,
                request_id: event_id,
                payload: HealthObservationEventPayload {
                    sequence: entry.event_sequence,
                    status,
                },
            }));
        }
        self.core_req_seq = next_core_req;
        Ok(events)
    }

    pub fn validate_launch(&self, received: u64) -> Result<(), StateError> {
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
        IdReplayError::Replay { id, last } | IdReplayError::NotStrictlyIncreasing { id, last } => {
            StateError::ReplayOrNonMonotonic {
                highest_accepted_command_id: last,
                received: id,
            }
        }
    })
}

fn extract_request_parts(
    request: RequestEnvelope,
) -> (
    ProtocolVersion,
    u64,
    Option<FencingEpoch>,
    u64,
    OperationKind,
    PendingPayload,
) {
    match request {
        RequestEnvelope::Health(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::Health,
            PendingPayload::None,
        ),
        RequestEnvelope::Version(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::Version,
            PendingPayload::None,
        ),
        RequestEnvelope::Capabilities(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::Capabilities,
            PendingPayload::None,
        ),
        RequestEnvelope::ObserveHealth(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::ObserveHealth,
            PendingPayload::None,
        ),
        RequestEnvelope::EffectPropose(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::EffectPropose,
            PendingPayload::EffectPropose(fields.payload),
        ),
        RequestEnvelope::EffectDispatch(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::EffectDispatch,
            PendingPayload::EffectDispatch(fields.payload),
        ),
        RequestEnvelope::EffectReport(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::EffectReport,
            PendingPayload::EffectReport(fields.payload),
        ),
        RequestEnvelope::EffectReconcile(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::EffectReconcile,
            PendingPayload::EffectReconcile(fields.payload),
        ),
        RequestEnvelope::CoreOpenDispatches(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::CoreOpenDispatches,
            PendingPayload::CoreOpenDispatches(fields.payload),
        ),
        RequestEnvelope::PolicySet(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::PolicySet,
            PendingPayload::PolicySet(fields.payload),
        ),
        RequestEnvelope::LedgerVerify(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::LedgerVerify,
            PendingPayload::LedgerVerify(fields.payload),
        ),
        RequestEnvelope::LedgerExport(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::LedgerExport,
            PendingPayload::LedgerExport(fields.payload),
        ),
        RequestEnvelope::LedgerAnchor(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::LedgerAnchor,
            PendingPayload::LedgerAnchor(fields.payload),
        ),
        RequestEnvelope::CoreInboxSnapshot(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::CoreInboxSnapshot,
            PendingPayload::CoreInboxSnapshot(fields.payload),
        ),
        RequestEnvelope::CoverageRecordContext(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::CoverageRecordContext,
            PendingPayload::CoverageRecordContext(fields.payload),
        ),
        RequestEnvelope::CoverageEvaluate(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::CoverageEvaluate,
            PendingPayload::CoverageEvaluate(fields.payload),
        ),
        RequestEnvelope::ApprovalOp(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::ApprovalOp,
            PendingPayload::ApprovalOp(fields.payload),
        ),
        RequestEnvelope::CoreModeOp(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::CoreModeOp,
            PendingPayload::CoreModeOp(fields.payload),
        ),
        RequestEnvelope::GrantList(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::GrantList,
            PendingPayload::GrantList(fields.payload),
        ),
        RequestEnvelope::GrantRevoke(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::GrantRevoke,
            PendingPayload::GrantRevoke(fields.payload),
        ),
        RequestEnvelope::RolePinSet(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::RolePinSet,
            PendingPayload::RolePinSet(fields.payload),
        ),
        RequestEnvelope::RolePinList(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::RolePinList,
            PendingPayload::RolePinList(fields.payload),
        ),
        RequestEnvelope::RolePinVerifyIndependence(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::RolePinVerifyIndependence,
            PendingPayload::RolePinVerifyIndependence(fields.payload),
        ),
        RequestEnvelope::PlanSessionOpen(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::PlanSessionOpen,
            PendingPayload::PlanSessionOpen(fields.payload),
        ),
        RequestEnvelope::PlanSessionGet(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::PlanSessionGet,
            PendingPayload::PlanSessionGet(fields.payload),
        ),
        RequestEnvelope::PlanSessionInvalidate(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::PlanSessionInvalidate,
            PendingPayload::PlanSessionInvalidate(fields.payload),
        ),
        RequestEnvelope::PlanSessionClose(fields) => (
            fields.protocol_version,
            fields.launch_id,
            fields.fencing_epoch,
            fields.request_id,
            OperationKind::PlanSessionClose,
            PendingPayload::PlanSessionClose(fields.payload),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zain_contracts::{
        Capability, HealthRequestPayload, LedgerVerifyRequestPayload, ObserveHealthRequestPayload,
        RequestFields,
    };

    fn test_state() -> HandshakeState {
        let caps =
            CapabilityList::try_from(vec![Capability::Health, Capability::HealthObservation])
                .expect("caps fit budget");
        let profile = CoreProfile::with_v2_capabilities("0.0.0", "test-build", caps.clone(), caps);
        HandshakeState::with_fencing_epoch(7, profile, HealthStatus::Healthy, FencingEpoch::new(3))
    }

    fn v2_observe_req(request_id: u64, epoch: Option<FencingEpoch>) -> RequestEnvelope {
        RequestEnvelope::ObserveHealth(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 7,
            fencing_epoch: epoch,
            request_id,
            payload: ObserveHealthRequestPayload {},
        })
    }

    fn v2_health_req(request_id: u64, epoch: Option<FencingEpoch>) -> RequestEnvelope {
        RequestEnvelope::Health(RequestFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 7,
            fencing_epoch: epoch,
            request_id,
            payload: HealthRequestPayload {},
        })
    }

    #[test]
    fn v1_rejects_v2_only_operations() {
        let mut state = test_state();
        let req = RequestEnvelope::LedgerVerify(RequestFields {
            protocol_version: ProtocolVersion::V1,
            principal: Principal::DesktopHost,
            launch_id: 7,
            fencing_epoch: None,
            request_id: 1,
            payload: LedgerVerifyRequestPayload::default(),
        });
        let err = state
            .accept_request(req)
            .expect_err("V1 must reject V2-only ledger.verify operation");
        assert!(matches!(
            err,
            StateError::UnsupportedOperationForVersion {
                protocol_version: 1
            }
        ));
    }

    #[test]
    fn t16_mutation_control_epoch_guard_can_reject_or_bypass() {
        let mut state = test_state();
        let stale = v2_observe_req(1, Some(FencingEpoch::new(2)));
        assert!(matches!(
            state.accept_request(stale.clone()),
            Err(StateError::StaleEpoch {
                current: 3,
                received: 2
            })
        ));
        let missing = v2_observe_req(2, None);
        assert!(matches!(
            state.accept_request(missing.clone()),
            Err(StateError::MissingEpoch)
        ));

        let bypassed_stale = state
            .accept_request_impl(stale, true, false)
            .expect("mutation control: skip_epoch_guard accepts stale epoch");
        state
            .dispatch_request(bypassed_stale)
            .expect("dispatch bypassed stale pending");
        let bypassed_missing = state
            .accept_request_impl(missing, true, false)
            .expect("mutation control: skip_epoch_guard accepts missing epoch");
        state
            .dispatch_request(bypassed_missing)
            .expect("dispatch bypassed missing pending");
    }

    #[test]
    fn proto01_mutation_control_replay_guard_can_reject_or_bypass() {
        let mut state = test_state();
        let epoch = Some(FencingEpoch::new(3));
        let first = state
            .accept_request(v2_health_req(5, epoch))
            .expect("initial cmd_id=5 accepted");
        state.dispatch_request(first).expect("dispatch cmd_id=5");

        let replayed = v2_health_req(5, epoch);
        assert!(matches!(
            state.accept_request(replayed.clone()),
            Err(StateError::ReplayOrNonMonotonic {
                highest_accepted_command_id: 5,
                received: 5
            })
        ));
        let lower = v2_health_req(4, epoch);
        assert!(matches!(
            state.accept_request(lower.clone()),
            Err(StateError::ReplayOrNonMonotonic {
                highest_accepted_command_id: 5,
                received: 4
            })
        ));

        let bypassed_replay = state
            .accept_request_impl(replayed, false, true)
            .expect("mutation control: skip_replay_guard accepts replayed id");
        state
            .dispatch_request(bypassed_replay)
            .expect("dispatch bypassed replay");
        let bypassed_lower = state
            .accept_request_impl(lower, false, true)
            .expect("mutation control: skip_replay_guard accepts lower id");
        state
            .dispatch_request(bypassed_lower)
            .expect("dispatch bypassed lower");
    }
}
