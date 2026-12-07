#![forbid(unsafe_code)]

use ::std::io::Write as _;
use ::std::path::{Path, PathBuf};

enum CoreProcessError {
    Frame(::zain_contracts::FrameError),
    State(::zain_core::StateError),
    DataRoot(::zain_core::data_root_lock::DataRootLockError),
    FencingEpoch(::zain_core::FencingEpochStoreError),
    Ledger(::zain_core::LedgerStoreError),
    Serialization(::serde_json::Error),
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
            Self::Serialization(error) => {
                formatter.debug_tuple("Serialization").field(error).finish()
            }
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

const RAW_OUTBOUND_CHUNK_BYTES: usize = 36 * 1024;

fn outbound_envelope_meta(
    envelope: &::zain_contracts::ProtocolEnvelope,
) -> Option<(
    ::zain_contracts::ProtocolVersion,
    ::zain_contracts::Principal,
    u64,
)> {
    match envelope {
        ::zain_contracts::ProtocolEnvelope::Response(resp) => match resp {
            ::zain_contracts::ResponseEnvelope::Health(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::Version(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::Capabilities(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::ObserveHealth(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::Cancel(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::EffectPropose(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::EffectDispatch(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::EffectReport(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::EffectReconcile(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::CoreOpenDispatches(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::PolicySet(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::LedgerVerify(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::LedgerExport(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::LedgerAnchor(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::CoreInboxSnapshot(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::CoverageRecordContext(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::CoverageEvaluate(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::ApprovalOp(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::CoreModeOp(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::GrantList(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::GrantRevoke(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::RolePinSet(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::RolePinList(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::RolePinVerifyIndependence(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::PlanSessionOpen(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::PlanSessionGet(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::PlanSessionInvalidate(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
            ::zain_contracts::ResponseEnvelope::PlanSessionClose(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
        },
        ::zain_contracts::ProtocolEnvelope::Event(event) => match event {
            ::zain_contracts::EventEnvelope::ObserveHealth(f) => {
                Some((f.protocol_version, f.principal, f.launch_id))
            }
        },
        ::zain_contracts::ProtocolEnvelope::ProtocolError(err) => {
            Some((err.protocol_version, err.principal, err.launch_id))
        }
        _ => None,
    }
}

fn write_outbound_envelope(
    stdout: &mut ::std::io::StdoutLock<'_>,
    fencing_epoch: ::zain_contracts::FencingEpoch,
    next_outbound_stream_id: &mut u64,
    envelope: &::zain_contracts::ProtocolEnvelope,
) -> Result<(), CoreProcessError> {
    let encoded_json = ::serde_json::to_vec(envelope).map_err(CoreProcessError::Serialization)?;
    if encoded_json.len() <= ::zain_contracts::CHUNK_SOFT_LIMIT_BYTES {
        write_protocol_frame(stdout, envelope)?;
        return Ok(());
    }
    if let Some((protocol_version, principal, launch_id)) = outbound_envelope_meta(envelope)
        && protocol_version == ::zain_contracts::ProtocolVersion::V2
    {
        let stream_id = *next_outbound_stream_id;
        *next_outbound_stream_id = next_outbound_stream_id.saturating_add(1);
        let chunks: Vec<&[u8]> = encoded_json.chunks(RAW_OUTBOUND_CHUNK_BYTES).collect();
        let total = chunks.len();
        for (idx, slice) in chunks.into_iter().enumerate() {
            let chunk =
                ::zain_contracts::ProtocolEnvelope::Chunk(::zain_contracts::ChunkEnvelope {
                    protocol_version: ::zain_contracts::ProtocolVersion::V2,
                    principal,
                    launch_id,
                    fencing_epoch: Some(fencing_epoch),
                    stream_id,
                    seq: u32::try_from(idx).unwrap_or(u32::MAX),
                    last: idx + 1 == total,
                    bytes: ::zain_contracts::encode_chunk_base64(slice),
                });
            write_protocol_frame(stdout, &chunk)?;
        }
        return Ok(());
    }
    write_protocol_frame(stdout, envelope)?;
    Ok(())
}

fn core_state(
    launch_id: u64,
    fencing_epoch: ::zain_contracts::FencingEpoch,
) -> ::zain_core::HandshakeState {
    let v1_capabilities = ::zain_contracts::CapabilityList::try_from(vec![
        ::zain_contracts::Capability::Health,
        ::zain_contracts::Capability::Version,
        ::zain_contracts::Capability::Capabilities,
        ::zain_contracts::Capability::HealthObservation,
        ::zain_contracts::Capability::Cancellation,
        ::zain_contracts::Capability::EffectPropose,
        ::zain_contracts::Capability::EffectDispatch,
        ::zain_contracts::Capability::EffectReport,
    ])
    .expect("V1 capability set must remain within the frozen protocol budget");
    let v2_capabilities = ::zain_contracts::CapabilityList::try_from(vec![
        ::zain_contracts::Capability::Health,
        ::zain_contracts::Capability::Version,
        ::zain_contracts::Capability::Capabilities,
        ::zain_contracts::Capability::HealthObservation,
        ::zain_contracts::Capability::Cancellation,
        ::zain_contracts::Capability::EffectPropose,
        ::zain_contracts::Capability::EffectDispatch,
        ::zain_contracts::Capability::EffectReport,
        ::zain_contracts::Capability::EffectReconcile,
        ::zain_contracts::Capability::CoreOpenDispatches,
        ::zain_contracts::Capability::PolicyManage,
        ::zain_contracts::Capability::LedgerVerify,
        ::zain_contracts::Capability::LedgerExport,
        ::zain_contracts::Capability::CoverageRecordContext,
        ::zain_contracts::Capability::CoverageEvaluate,
        ::zain_contracts::Capability::ApprovalManage,
        ::zain_contracts::Capability::CoreModeManage,
        ::zain_contracts::Capability::LedgerAnchor,
        ::zain_contracts::Capability::InboxQuery,
        ::zain_contracts::Capability::GrantManage,
        ::zain_contracts::Capability::RolePinManage,
        ::zain_contracts::Capability::PlanModeManage,
    ])
    .expect("V2 capability set must remain within the frozen protocol budget");
    let profile = ::zain_core::CoreProfile::with_v2_capabilities(
        "0.0.0",
        "s1-008-core-process",
        v1_capabilities,
        v2_capabilities,
    );
    ::zain_core::HandshakeState::with_fencing_epoch(
        launch_id,
        profile,
        ::zain_contracts::HealthStatus::Healthy,
        fencing_epoch,
    )
}

fn request_header(
    request: &::zain_contracts::RequestEnvelope,
) -> (
    ::zain_contracts::ProtocolVersion,
    ::zain_contracts::Principal,
    u64,
    u64,
) {
    match request {
        ::zain_contracts::RequestEnvelope::Health(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::Version(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::Capabilities(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::ObserveHealth(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::EffectPropose(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::EffectDispatch(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::EffectReport(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::EffectReconcile(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::CoreOpenDispatches(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::PolicySet(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::LedgerVerify(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::LedgerExport(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::LedgerAnchor(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::CoreInboxSnapshot(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::CoverageRecordContext(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::CoverageEvaluate(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::ApprovalOp(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::CoreModeOp(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::GrantList(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::GrantRevoke(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::RolePinSet(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::RolePinList(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::RolePinVerifyIndependence(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::PlanSessionOpen(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::PlanSessionGet(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::PlanSessionInvalidate(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
        ::zain_contracts::RequestEnvelope::PlanSessionClose(f) => {
            (f.protocol_version, f.principal, f.launch_id, f.request_id)
        }
    }
}

fn bounded_protocol_error_text(raw: &str) -> ::zain_contracts::ProtocolErrorText {
    let limit = ::zain_contracts::MAX_PROTOCOL_ERROR_TEXT_BYTES;
    let slice = if raw.len() <= limit {
        raw
    } else {
        let mut end = limit;
        while end > 0 && !raw.is_char_boundary(end) {
            end -= 1;
        }
        &raw[..end]
    };
    let text = if slice.is_empty() { "error" } else { slice };
    ::zain_contracts::ProtocolErrorText::try_from(text)
        .expect("bounded UTF-8 slice fits MAX_PROTOCOL_ERROR_TEXT_BYTES")
}

fn protocol_error_envelope(
    protocol_version: ::zain_contracts::ProtocolVersion,
    principal: ::zain_contracts::Principal,
    launch_id: u64,
    request_id: Option<u64>,
    code: ::zain_contracts::ProtocolErrorCode,
    message: &str,
) -> ::zain_contracts::ProtocolEnvelope {
    ::zain_contracts::ProtocolEnvelope::ProtocolError(::zain_contracts::ProtocolErrorEnvelope {
        protocol_version,
        principal,
        launch_id,
        request_id,
        payload: ::zain_contracts::ProtocolErrorPayload {
            code,
            message: bounded_protocol_error_text(message),
        },
    })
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

fn principal_wire_name(principal: ::zain_contracts::Principal) -> &'static str {
    match principal {
        ::zain_contracts::Principal::DesktopHost => "desktop_host",
    }
}

fn handle_external_request(
    pending: &::zain_core::PendingRequest,
    principal: ::zain_contracts::Principal,
    ledger: &mut Option<::zain_core::LedgerStore>,
    data_root: Option<&Path>,
    fencing_epoch: ::zain_contracts::FencingEpoch,
) -> Result<
    (
        ::zain_contracts::ResponseEnvelope,
        Option<::zain_contracts::FencingEpoch>,
    ),
    (::zain_contracts::ProtocolErrorCode, String),
> {
    let Some(store) = ledger.as_mut() else {
        return Err((
            ::zain_contracts::ProtocolErrorCode::LedgerError,
            "framed effects require --data-root ledger".to_string(),
        ));
    };
    let pv = pending.protocol_version();
    let launch_id = pending.launch_id();
    let request_id = pending.request_id();
    let principal_wire = principal_wire_name(principal);
    let map_effect_err = |err: ::zain_core::EffectError| (err.protocol_code(), err.to_string());

    match pending.payload() {
        ::zain_core::PendingPayload::EffectPropose(payload) => {
            let resp = ::zain_core::propose_effect(
                store,
                pv,
                fencing_epoch,
                payload,
                principal_wire,
                data_root,
            )
            .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::EffectPropose(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::EffectDispatch(payload) => {
            let resp = ::zain_core::dispatch_effect(
                store,
                pv,
                fencing_epoch,
                payload,
                principal_wire,
                data_root,
            )
            .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::EffectDispatch(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::EffectReport(payload) => {
            let resp = ::zain_core::report_effect(store, pv, payload, principal_wire)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::EffectReport(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::EffectReconcile(payload) => {
            let resp = ::zain_core::reconcile_effects(store, payload, principal_wire)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::EffectReconcile(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::CoreOpenDispatches(payload) => {
            let resp = ::zain_core::list_open_dispatches(store, payload).map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::CoreOpenDispatches(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::PolicySet(payload) => {
            let resp = ::zain_core::set_project_policy(store, payload, principal_wire)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::PolicySet(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::LedgerVerify(payload) => {
            let resp = ::zain_core::verify_ledger_with_anchors(store, payload, data_root)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::LedgerVerify(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::LedgerExport(payload) => {
            let bundle = store
                .export_jsonl(payload.project_id.as_deref())
                .map_err(|err| {
                    (
                        ::zain_contracts::ProtocolErrorCode::LedgerError,
                        err.to_string(),
                    )
                })?;
            Ok((
                ::zain_contracts::ResponseEnvelope::LedgerExport(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: ::zain_contracts::LedgerExportResponsePayload {
                            jsonl: bundle.jsonl,
                            first_seq: bundle.first_seq,
                            last_seq: bundle.last_seq,
                            head_hash: bundle.head_hash,
                        },
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::LedgerAnchor(payload) => {
            let resp =
                ::zain_core::anchor_ledger(store, payload, data_root).map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::LedgerAnchor(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::CoreInboxSnapshot(payload) => {
            let resp = ::zain_core::build_core_inbox_snapshot(
                store,
                pv,
                fencing_epoch,
                payload,
                principal_wire,
                data_root,
            )
            .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::CoreInboxSnapshot(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::CoverageRecordContext(payload) => {
            let resp = ::zain_core::record_execution_context(store, payload, principal_wire)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::CoverageRecordContext(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::CoverageEvaluate(payload) => {
            let resp =
                ::zain_core::evaluate_coverage_and_ace(store, payload).map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::CoverageEvaluate(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::ApprovalOp(payload) => {
            let resp = ::zain_core::approval_op(
                store,
                pv,
                fencing_epoch,
                payload,
                principal_wire,
                data_root,
            )
            .map_err(map_effect_err)?;
            let next_epoch = resp
                .new_fencing_epoch
                .map(::zain_contracts::FencingEpoch::new);
            Ok((
                ::zain_contracts::ResponseEnvelope::ApprovalOp(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                next_epoch,
            ))
        }
        ::zain_core::PendingPayload::CoreModeOp(payload) => {
            let resp = ::zain_core::core_mode_op(
                store,
                pv,
                fencing_epoch,
                payload,
                principal_wire,
                data_root,
            )
            .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::CoreModeOp(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::GrantList(payload) => {
            let resp = ::zain_core::list_grants(store, fencing_epoch, payload)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::GrantList(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::GrantRevoke(payload) => {
            let resp = ::zain_core::revoke_grants(store, fencing_epoch, payload, principal_wire)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::GrantRevoke(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::RolePinSet(payload) => {
            let resp = ::zain_core::set_role_pin(store, fencing_epoch, payload, principal_wire)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::RolePinSet(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::RolePinList(payload) => {
            let resp = ::zain_core::list_role_pins(store, fencing_epoch, payload)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::RolePinList(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::RolePinVerifyIndependence(payload) => {
            let resp = ::zain_core::verify_role_independence(store, fencing_epoch, payload)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::RolePinVerifyIndependence(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::PlanSessionOpen(payload) => {
            let resp = ::zain_core::open_plan_session(store, fencing_epoch, payload, principal_wire)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::PlanSessionOpen(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::PlanSessionGet(payload) => {
            let resp = ::zain_core::get_plan_session(store, payload).map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::PlanSessionGet(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::PlanSessionInvalidate(payload) => {
            let resp =
                ::zain_core::invalidate_plan_session(store, payload, principal_wire)
                    .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::PlanSessionInvalidate(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::PlanSessionClose(payload) => {
            let resp = ::zain_core::close_plan_session(store, payload, principal_wire)
                .map_err(map_effect_err)?;
            Ok((
                ::zain_contracts::ResponseEnvelope::PlanSessionClose(
                    ::zain_contracts::ResponseFields {
                        protocol_version: pv,
                        principal,
                        launch_id,
                        request_id,
                        payload: resp,
                    },
                ),
                None,
            ))
        }
        ::zain_core::PendingPayload::None => Err((
            ::zain_contracts::ProtocolErrorCode::UnsupportedOperation,
            "pending request has no external payload".to_string(),
        )),
    }
}

fn map_v2_epoch_state_error(
    protocol_version: ::zain_contracts::ProtocolVersion,
    principal: ::zain_contracts::Principal,
    launch_id: u64,
    request_id: Option<u64>,
    err: ::zain_core::StateError,
) -> Result<::zain_contracts::ProtocolEnvelope, CoreProcessError> {
    if protocol_version == ::zain_contracts::ProtocolVersion::V2 {
        match err {
            ::zain_core::StateError::StaleEpoch { .. } => Ok(protocol_error_envelope(
                protocol_version,
                principal,
                launch_id,
                request_id,
                ::zain_contracts::ProtocolErrorCode::StaleFencingEpoch,
                &err.to_string(),
            )),
            ::zain_core::StateError::MissingEpoch => Ok(protocol_error_envelope(
                protocol_version,
                principal,
                launch_id,
                request_id,
                ::zain_contracts::ProtocolErrorCode::MissingFencingEpoch,
                &err.to_string(),
            )),
            other => Err(CoreProcessError::State(other)),
        }
    } else {
        Err(CoreProcessError::State(err))
    }
}

fn handle_inbound(
    state: &mut Option<::zain_core::HandshakeState>,
    ledger: &mut Option<::zain_core::LedgerStore>,
    chunks: &mut ::zain_contracts::ChunkReassembler,
    data_root: Option<&Path>,
    fencing_epoch: &mut ::zain_contracts::FencingEpoch,
    envelope: ::zain_contracts::ProtocolEnvelope,
    depth: u8,
) -> Result<Option<::zain_contracts::ProtocolEnvelope>, CoreProcessError> {
    match envelope {
        ::zain_contracts::ProtocolEnvelope::Request(request) => {
            let (protocol_version, principal, launch_id, request_id) = request_header(&request);
            let state = state_for_launch(state, launch_id, *fencing_epoch);
            let pending = match state.accept_request(request) {
                Ok(pending) => pending,
                Err(err) => {
                    let err_env = map_v2_epoch_state_error(
                        protocol_version,
                        principal,
                        launch_id,
                        Some(request_id),
                        err,
                    )?;
                    return Ok(Some(err_env));
                }
            };
            if pending.is_external_handler() {
                let outcome = handle_external_request(
                    &pending,
                    principal,
                    ledger,
                    data_root,
                    *fencing_epoch,
                );
                state.complete_pending(pending)?;
                return match outcome {
                    Ok((resp, maybe_next_epoch)) => {
                        if let Some(next_epoch) = maybe_next_epoch {
                            *fencing_epoch = state.apply_bumped_fencing_epoch(next_epoch);
                        }
                        Ok(Some(::zain_contracts::ProtocolEnvelope::Response(resp)))
                    }
                    Err((code, message)) => Ok(Some(protocol_error_envelope(
                        protocol_version,
                        principal,
                        launch_id,
                        Some(request_id),
                        code,
                        &message,
                    ))),
                };
            }
            let response = state.dispatch_request(pending)?;
            Ok(Some(::zain_contracts::ProtocolEnvelope::Response(response)))
        }
        ::zain_contracts::ProtocolEnvelope::Cancel(cancel) => {
            let protocol_version = cancel.protocol_version;
            let principal = cancel.principal;
            let launch_id = cancel.launch_id;
            let request_id = cancel.request_id;
            let state = state_for_launch(state, launch_id, *fencing_epoch);
            match state.cancel(cancel) {
                Ok(response) => Ok(Some(::zain_contracts::ProtocolEnvelope::Response(response))),
                Err(err) => Ok(Some(map_v2_epoch_state_error(
                    protocol_version,
                    principal,
                    launch_id,
                    Some(request_id),
                    err,
                )?)),
            }
        }
        ::zain_contracts::ProtocolEnvelope::Chunk(chunk) => {
            if depth > 0 {
                return Ok(Some(protocol_error_envelope(
                    chunk.protocol_version,
                    chunk.principal,
                    chunk.launch_id,
                    None,
                    ::zain_contracts::ProtocolErrorCode::ChunkError,
                    "nested chunk frames are not allowed",
                )));
            }
            let handshake = state_for_launch(state, chunk.launch_id, *fencing_epoch);
            handshake.validate_launch(chunk.launch_id)?;
            if let Some(frame_epoch) = chunk.fencing_epoch {
                if let Err(err) = handshake.validate_frame_epoch(frame_epoch) {
                    return Ok(Some(map_v2_epoch_state_error(
                        chunk.protocol_version,
                        chunk.principal,
                        chunk.launch_id,
                        None,
                        err,
                    )?));
                }
            } else if chunk.protocol_version == ::zain_contracts::ProtocolVersion::V2 {
                return Ok(Some(protocol_error_envelope(
                    chunk.protocol_version,
                    chunk.principal,
                    chunk.launch_id,
                    None,
                    ::zain_contracts::ProtocolErrorCode::MissingFencingEpoch,
                    "missing required fencing epoch for v2 chunk",
                )));
            }
            let bytes = match ::zain_contracts::decode_chunk_base64(&chunk.bytes) {
                Ok(bytes) => bytes,
                Err(err) => {
                    return Ok(Some(protocol_error_envelope(
                        chunk.protocol_version,
                        chunk.principal,
                        chunk.launch_id,
                        None,
                        ::zain_contracts::ProtocolErrorCode::ChunkError,
                        &err.to_string(),
                    )));
                }
            };
            let finished = match chunks.push(chunk.stream_id, chunk.seq, chunk.last, &bytes) {
                Ok(finished) => finished,
                Err(err) => {
                    return Ok(Some(protocol_error_envelope(
                        chunk.protocol_version,
                        chunk.principal,
                        chunk.launch_id,
                        None,
                        ::zain_contracts::ProtocolErrorCode::ChunkError,
                        &err.to_string(),
                    )));
                }
            };
            match finished {
                None => Ok(None),
                Some(payload) => {
                    match ::serde_json::from_slice::<::zain_contracts::ProtocolEnvelope>(&payload) {
                        Ok(inner) => handle_inbound(
                            state,
                            ledger,
                            chunks,
                            data_root,
                            fencing_epoch,
                            inner,
                            depth.saturating_add(1),
                        ),
                        Err(err) => Ok(Some(protocol_error_envelope(
                            chunk.protocol_version,
                            chunk.principal,
                            chunk.launch_id,
                            None,
                            ::zain_contracts::ProtocolErrorCode::MalformedMessage,
                            &format!("invalid reassembled envelope: {err}"),
                        ))),
                    }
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

fn run_loop(
    mut fencing_epoch: ::zain_contracts::FencingEpoch,
    mut ledger: Option<::zain_core::LedgerStore>,
    data_root: Option<PathBuf>,
) -> Result<(), CoreProcessError> {
    let stdin = ::std::io::stdin();
    let mut input = stdin.lock();
    let stdout = ::std::io::stdout();
    let mut output = stdout.lock();
    let mut state = None;
    let mut chunks = ::zain_contracts::ChunkReassembler::new();
    let mut next_outbound_stream_id: u64 = 1;

    loop {
        let inbound =
            ::zain_contracts::read_frame::<_, ::zain_contracts::ProtocolEnvelope>(&mut input)?;
        if let Some(outbound) = handle_inbound(
            &mut state,
            &mut ledger,
            &mut chunks,
            data_root.as_deref(),
            &mut fencing_epoch,
            inbound,
            0,
        )? {
            write_outbound_envelope(
                &mut output,
                fencing_epoch,
                &mut next_outbound_stream_id,
                &outbound,
            )?;
        }
    }
}

fn run() -> Result<(), CoreProcessError> {
    // Dev/legacy framed path: in-memory epoch only (no data-root lock). Prefer `--data-root`.
    run_loop(::zain_contracts::FencingEpoch::INITIAL.bump(), None, None)
}

fn run_with_data_root(root: PathBuf) -> Result<(), CoreProcessError> {
    let _lock = ::zain_core::data_root_lock::DataRootLock::acquire(&root)
        .map_err(CoreProcessError::DataRoot)?;
    let fencing_epoch =
        ::zain_core::mint_fencing_epoch(&root).map_err(CoreProcessError::FencingEpoch)?;
    // C-03: open (or create) the product ledger under the locked data root.
    let ledger = ::zain_core::LedgerStore::open(&root).map_err(CoreProcessError::Ledger)?;
    run_loop(fencing_epoch, Some(ledger), Some(root))
}

fn main() -> ::std::process::ExitCode {
    let raw_args: Vec<String> = ::std::env::args_os()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    let mut args = raw_args.iter().map(String::as_str);
    match args.next() {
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
        Some("--fs-gate") => {
            let fs_gate_args: Vec<String> = args.map(str::to_string).collect();
            if fs_gate_args.is_empty() {
                let _ = ::std::writeln!(
                    ::std::io::stderr(),
                    "usage: zain-core --fs-gate <root> [--allow-cloud-reparse] [--quota-available-bytes <u64> --quota-total-bytes <u64>] | check-disk-reserve --root <path>"
                );
                return ::std::process::ExitCode::from(2);
            }
            ::zain_core::host_cli::run_fs_gate_cli(&fs_gate_args)
        }
        Some("--fs-gate-serve") => {
            let serve_args: Vec<String> = args.map(str::to_string).collect();
            ::zain_core::host_cli::run_fs_gate_serve_cli(&serve_args)
        }
        Some("--process-host") => {
            let mut parent_pid: Option<u32> = None;
            while let Some(flag) = args.next() {
                match flag {
                    "--parent-pid" => {
                        let Some(raw) = args.next() else {
                            let _ = ::std::writeln!(
                                ::std::io::stderr(),
                                "usage: zain-core --process-host [--parent-pid <pid>]"
                            );
                            return ::std::process::ExitCode::from(2);
                        };
                        match raw.parse::<u32>() {
                            Ok(pid) if pid > 0 => parent_pid = Some(pid),
                            _ => {
                                let _ = ::std::writeln!(
                                    ::std::io::stderr(),
                                    "invalid --parent-pid value `{raw}`"
                                );
                                return ::std::process::ExitCode::from(2);
                            }
                        }
                    }
                    other => {
                        let _ = ::std::writeln!(
                            ::std::io::stderr(),
                            "unknown --process-host flag `{other}`"
                        );
                        return ::std::process::ExitCode::from(2);
                    }
                }
            }
            ::zain_core::host_cli::run_process_host(parent_pid)
        }
        Some("--data-root") => {
            let Some(root) = args.next() else {
                let _ = ::std::writeln!(::std::io::stderr(), "usage: zain-core --data-root <path>");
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
        Some("s2" | "--s2") => ::zain_core::s2_cli::run_s2_cli_args(&raw_args[1..]),
        Some(other) if !other.starts_with("--") => ::zain_core::s2_cli::run_s2_cli_args(&raw_args),
        Some(other) => {
            let _ = ::std::writeln!(
                ::std::io::stderr(),
                "unknown argument `{other}`; use framed stdin protocol, --data-root <path>, --effect-spike <root>, --fs-gate <root>, --process-host, or s2 <open|doctor|status>"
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
