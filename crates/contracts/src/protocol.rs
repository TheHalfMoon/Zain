use serde::de::{self, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;

pub const PROTOCOL_VERSION_V1: u8 = 1;
/// C-02 protocol v2 marker (07 §3). Deserialize accepts v1 and v2; unknown versions fail closed.
pub const PROTOCOL_VERSION_V2: u8 = 2;
pub const MAX_CAPABILITY_ITEMS: usize = 64;
pub const MAX_PROTOCOL_ERROR_TEXT_BYTES: usize = 1_024;

/// Server→Core command id space (07 §3). Strictly increasing; replay-checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct CmdId(u64);

impl CmdId {
    pub const fn new(value: u64) -> Self {
        Self(value)
    }

    pub const fn get(self) -> u64 {
        self.0
    }
}

/// Core→Server request id space (07 §3). Separate from [`CmdId`]; replay-checked by Server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct CoreReqId(u64);

impl CoreReqId {
    pub const fn new(value: u64) -> Self {
        Self(value)
    }

    pub const fn get(self) -> u64 {
        self.0
    }
}

/// Core-minted connection fencing epoch (07 §3 / SEC-09).
///
/// Frames carrying a lower epoch than the Core's current epoch must be refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct FencingEpoch(u64);

impl FencingEpoch {
    pub const INITIAL: Self = Self(0);

    pub const fn new(value: u64) -> Self {
        Self(value)
    }

    pub const fn get(self) -> u64 {
        self.0
    }

    /// Mint the next epoch after a successful exclusive data-root lock / handshake.
    pub const fn bump(self) -> Self {
        Self(self.0.saturating_add(1))
    }

    /// Returns true when `frame` is acceptable for the Core's current epoch.
    pub const fn accepts(self, frame: Self) -> bool {
        frame.0 >= self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdReplayError {
    Replay { id: u64, last: u64 },
    NotStrictlyIncreasing { id: u64, last: u64 },
}

impl fmt::Display for IdReplayError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Replay { id, last } => {
                write!(formatter, "replayed id {id} (last accepted {last})")
            }
            Self::NotStrictlyIncreasing { id, last } => {
                write!(
                    formatter,
                    "id {id} is not strictly greater than last accepted {last}"
                )
            }
        }
    }
}

/// PROTO-01: reject replayed or non-increasing direction-tagged ids.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct IdReplayGuard {
    last: Option<u64>,
}

impl IdReplayGuard {
    pub const fn new() -> Self {
        Self { last: None }
    }

    /// Read-only check (does not advance the high-water mark).
    pub fn check(&self, id: u64) -> Result<(), IdReplayError> {
        if let Some(last) = self.last {
            if id == last {
                return Err(IdReplayError::Replay { id, last });
            }
            if id < last {
                return Err(IdReplayError::NotStrictlyIncreasing { id, last });
            }
        }
        Ok(())
    }

    pub fn observe(&mut self, id: u64) -> Result<(), IdReplayError> {
        self.check(id)?;
        self.last = Some(id);
        Ok(())
    }

    pub fn last(&self) -> Option<u64> {
        self.last
    }
}

/// Chunk frame payload (07 §3). Wire kind lands with full ProtocolEnvelope v2.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChunkFrame {
    pub stream_id: u64,
    pub seq: u32,
    pub last: bool,
    /// Base64 of the chunk bytes (JSON-safe).
    pub bytes: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChunkReassemblyError {
    UnexpectedSeq { stream_id: u64, expected: u32, got: u32 },
    Oversized { stream_id: u64, bytes: usize, max: usize },
    EmptyFinalChunk { stream_id: u64 },
    InvalidBase64,
}

impl fmt::Display for ChunkReassemblyError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnexpectedSeq {
                stream_id,
                expected,
                got,
            } => write!(
                formatter,
                "chunk stream {stream_id}: expected seq {expected}, got {got}"
            ),
            Self::Oversized {
                stream_id,
                bytes,
                max,
            } => write!(
                formatter,
                "chunk stream {stream_id}: reassembled {bytes} bytes exceeds max {max}"
            ),
            Self::EmptyFinalChunk { stream_id } => {
                write!(formatter, "chunk stream {stream_id}: empty final payload")
            }
            Self::InvalidBase64 => write!(formatter, "chunk bytes are not valid base64"),
        }
    }
}

/// Reassembles decoded chunk payloads for one connection (07 §3 soft 60 KiB / hard 64 KiB).
#[derive(Debug, Default, Clone)]
pub struct ChunkReassembler {
    streams: std::collections::BTreeMap<u64, ChunkStreamBuffer>,
}

#[derive(Debug, Default, Clone)]
struct ChunkStreamBuffer {
    next_seq: u32,
    parts: Vec<u8>,
}

/// Decode standard base64 (no URL alphabet). Used for chunk wire payloads.
pub fn decode_chunk_base64(input: &str) -> Result<Vec<u8>, ChunkReassemblyError> {
    fn value(byte: u8) -> Option<u8> {
        match byte {
            b'A'..=b'Z' => Some(byte - b'A'),
            b'a'..=b'z' => Some(byte - b'a' + 26),
            b'0'..=b'9' => Some(byte - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let filtered: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    if filtered.len() % 4 != 0 {
        return Err(ChunkReassemblyError::InvalidBase64);
    }
    let mut out = Vec::with_capacity(filtered.len() / 4 * 3);
    for chunk in filtered.chunks_exact(4) {
        let (a, b, c, d) = (chunk[0], chunk[1], chunk[2], chunk[3]);
        let pad = usize::from(c == b'=') + usize::from(d == b'=');
        let av = value(a).ok_or(ChunkReassemblyError::InvalidBase64)?;
        let bv = value(b).ok_or(ChunkReassemblyError::InvalidBase64)?;
        let cv = if c == b'=' {
            0
        } else {
            value(c).ok_or(ChunkReassemblyError::InvalidBase64)?
        };
        let dv = if d == b'=' {
            0
        } else {
            value(d).ok_or(ChunkReassemblyError::InvalidBase64)?
        };
        let n = (u32::from(av) << 18)
            | (u32::from(bv) << 12)
            | (u32::from(cv) << 6)
            | u32::from(dv);
        out.push(((n >> 16) & 0xff) as u8);
        if pad < 2 {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if pad < 1 {
            out.push((n & 0xff) as u8);
        }
    }
    Ok(out)
}

impl ChunkReassembler {
    pub const fn new() -> Self {
        Self {
            streams: std::collections::BTreeMap::new(),
        }
    }

    /// Push one decoded chunk. Returns `Some(payload)` when `last` completes the stream.
    pub fn push(
        &mut self,
        stream_id: u64,
        seq: u32,
        last: bool,
        bytes: &[u8],
    ) -> Result<Option<Vec<u8>>, ChunkReassemblyError> {
        let entry = self.streams.entry(stream_id).or_default();
        if seq != entry.next_seq {
            return Err(ChunkReassemblyError::UnexpectedSeq {
                stream_id,
                expected: entry.next_seq,
                got: seq,
            });
        }
        let next_len = entry.parts.len().saturating_add(bytes.len());
        if next_len > crate::MAX_PAYLOAD_BYTES {
            self.streams.remove(&stream_id);
            return Err(ChunkReassemblyError::Oversized {
                stream_id,
                bytes: next_len,
                max: crate::MAX_PAYLOAD_BYTES,
            });
        }
        entry.parts.extend_from_slice(bytes);
        entry.next_seq = entry.next_seq.saturating_add(1);
        if !last {
            return Ok(None);
        }
        let finished = self
            .streams
            .remove(&stream_id)
            .map(|buffer| buffer.parts)
            .unwrap_or_default();
        if finished.is_empty() {
            return Err(ChunkReassemblyError::EmptyFinalChunk { stream_id });
        }
        Ok(Some(finished))
    }

    pub fn active_stream_count(&self) -> usize {
        self.streams.len()
    }
}

/// Wire envelope for chunk frames (C-02). Uses v1 `protocol_version` until dual-support lands;
/// optional `fencing_epoch` is checked by Core when present.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChunkEnvelope {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fencing_epoch: Option<FencingEpoch>,
    pub stream_id: u64,
    pub seq: u32,
    pub last: bool,
    /// Base64 of the chunk bytes (JSON-safe).
    pub bytes: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct ProtocolVersion(u8);

impl ProtocolVersion {
    pub const V1: Self = Self(PROTOCOL_VERSION_V1);
    pub const V2: Self = Self(PROTOCOL_VERSION_V2);

    pub const fn get(self) -> u8 {
        self.0
    }
}

impl<'de> Deserialize<'de> for ProtocolVersion {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = u8::deserialize(deserializer)?;
        if value == PROTOCOL_VERSION_V1 || value == PROTOCOL_VERSION_V2 {
            Ok(Self(value))
        } else {
            Err(de::Error::custom("unsupported protocol version"))
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProtocolBudgetError {
    CapabilityItemsTooMany { length: usize, max: usize },
    ProtocolErrorTextTooLong { bytes: usize, max: usize },
}

impl fmt::Display for ProtocolBudgetError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::CapabilityItemsTooMany { length, max } => {
                write!(
                    formatter,
                    "capability item count {length} exceeds maximum {max}"
                )
            }
            Self::ProtocolErrorTextTooLong { bytes, max } => {
                write!(
                    formatter,
                    "protocol error text length {bytes} exceeds maximum {max} bytes"
                )
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Principal {
    DesktopHost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    Health,
    Version,
    Capabilities,
    HealthObservation,
    Cancellation,
    EffectPropose,
    EffectDispatch,
    EffectReport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct CapabilityList(Vec<Capability>);

impl CapabilityList {
    pub fn as_slice(&self) -> &[Capability] {
        &self.0
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn into_vec(self) -> Vec<Capability> {
        self.0
    }
}

impl TryFrom<Vec<Capability>> for CapabilityList {
    type Error = ProtocolBudgetError;

    fn try_from(capabilities: Vec<Capability>) -> Result<Self, Self::Error> {
        if capabilities.len() > MAX_CAPABILITY_ITEMS {
            return Err(ProtocolBudgetError::CapabilityItemsTooMany {
                length: capabilities.len(),
                max: MAX_CAPABILITY_ITEMS,
            });
        }
        Ok(Self(capabilities))
    }
}

impl<'de> Deserialize<'de> for CapabilityList {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct CapabilityListVisitor;

        impl<'de> Visitor<'de> for CapabilityListVisitor {
            type Value = CapabilityList;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(
                    formatter,
                    "a capability list with at most {MAX_CAPABILITY_ITEMS} items"
                )
            }

            fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let capacity = sequence.size_hint().unwrap_or(0).min(MAX_CAPABILITY_ITEMS);
                let mut capabilities = Vec::with_capacity(capacity);

                while capabilities.len() < MAX_CAPABILITY_ITEMS {
                    match sequence.next_element::<Capability>()? {
                        Some(capability) => capabilities.push(capability),
                        None => return Ok(CapabilityList(capabilities)),
                    }
                }

                if sequence.next_element::<de::IgnoredAny>()?.is_some() {
                    return Err(de::Error::custom(
                        ProtocolBudgetError::CapabilityItemsTooMany {
                            length: MAX_CAPABILITY_ITEMS + 1,
                            max: MAX_CAPABILITY_ITEMS,
                        },
                    ));
                }

                Ok(CapabilityList(capabilities))
            }
        }

        deserializer.deserialize_seq(CapabilityListVisitor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct ProtocolErrorText(String);

impl ProtocolErrorText {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn bytes_len(&self) -> usize {
        self.0.len()
    }

    pub fn into_string(self) -> String {
        self.0
    }
}

impl TryFrom<String> for ProtocolErrorText {
    type Error = ProtocolBudgetError;

    fn try_from(message: String) -> Result<Self, Self::Error> {
        let bytes = message.len();
        if bytes > MAX_PROTOCOL_ERROR_TEXT_BYTES {
            return Err(ProtocolBudgetError::ProtocolErrorTextTooLong {
                bytes,
                max: MAX_PROTOCOL_ERROR_TEXT_BYTES,
            });
        }
        Ok(Self(message))
    }
}

impl TryFrom<&str> for ProtocolErrorText {
    type Error = ProtocolBudgetError;

    fn try_from(message: &str) -> Result<Self, Self::Error> {
        let bytes = message.len();
        if bytes > MAX_PROTOCOL_ERROR_TEXT_BYTES {
            return Err(ProtocolBudgetError::ProtocolErrorTextTooLong {
                bytes,
                max: MAX_PROTOCOL_ERROR_TEXT_BYTES,
            });
        }
        Ok(Self(message.to_owned()))
    }
}

impl<'de> Deserialize<'de> for ProtocolErrorText {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ProtocolErrorTextVisitor;

        impl<'de> Visitor<'de> for ProtocolErrorTextVisitor {
            type Value = ProtocolErrorText;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(
                    formatter,
                    "a protocol error string of at most {MAX_PROTOCOL_ERROR_TEXT_BYTES} UTF-8 bytes"
                )
            }

            fn visit_borrowed_str<E>(self, message: &'de str) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                ProtocolErrorText::try_from(message).map_err(E::custom)
            }

            fn visit_str<E>(self, message: &str) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                ProtocolErrorText::try_from(message).map_err(E::custom)
            }

            fn visit_string<E>(self, message: String) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                ProtocolErrorText::try_from(message).map_err(E::custom)
            }
        }

        deserializer.deserialize_str(ProtocolErrorTextVisitor)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthStatus {
    Healthy,
    Degraded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CancellationOutcome {
    Cancelled,
    AlreadyTerminal,
    UnknownTarget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestFields<P> {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    /// Wire name remains `request_id` for v1; `cmd_id` accepted as alias (07 §3 / C-02).
    #[serde(alias = "cmd_id")]
    pub request_id: u64,
    pub payload: P,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResponseFields<P> {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    #[serde(alias = "cmd_id")]
    pub request_id: u64,
    pub payload: P,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EventFields<P> {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    #[serde(alias = "cmd_id")]
    pub request_id: u64,
    pub payload: P,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HealthRequestPayload {}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VersionRequestPayload {}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CapabilitiesRequestPayload {}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ObserveHealthRequestPayload {}

/// Framed `effect.propose` (C-02/C-04 entry). Thin product path onto the ledger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectProposeRequestPayload {
    pub logical_operation_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub input_digest: String,
    pub project_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectProposeResponsePayload {
    pub decision: String,
    pub grant_id: String,
    pub replay_class: String,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectDispatchRequestPayload {
    pub grant_id: String,
    pub execution_identity: String,
    pub project_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectDispatchResponsePayload {
    pub dispatch_id: String,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectReportRequestPayload {
    pub dispatch_id: String,
    pub outcome: String,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub postcondition_digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectReportResponsePayload {
    pub outcome: String,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HealthResponsePayload {
    pub status: HealthStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VersionResponsePayload {
    pub core_version: String,
    pub build_id: String,
    /// Present once Core has minted a connection fencing epoch (SEC-09 / C-02).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fencing_epoch: Option<FencingEpoch>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CapabilitiesResponsePayload {
    pub capabilities: CapabilityList,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ObserveHealthResponsePayload {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CancelResponsePayload {
    pub outcome: CancellationOutcome,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HealthObservationEventPayload {
    pub sequence: u64,
    pub status: HealthStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum RequestEnvelope {
    Health(RequestFields<HealthRequestPayload>),
    Version(RequestFields<VersionRequestPayload>),
    Capabilities(RequestFields<CapabilitiesRequestPayload>),
    ObserveHealth(RequestFields<ObserveHealthRequestPayload>),
    #[serde(rename = "effect.propose")]
    EffectPropose(RequestFields<EffectProposeRequestPayload>),
    #[serde(rename = "effect.dispatch")]
    EffectDispatch(RequestFields<EffectDispatchRequestPayload>),
    #[serde(rename = "effect.report")]
    EffectReport(RequestFields<EffectReportRequestPayload>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum ResponseEnvelope {
    Health(ResponseFields<HealthResponsePayload>),
    Version(ResponseFields<VersionResponsePayload>),
    Capabilities(ResponseFields<CapabilitiesResponsePayload>),
    ObserveHealth(ResponseFields<ObserveHealthResponsePayload>),
    Cancel(ResponseFields<CancelResponsePayload>),
    #[serde(rename = "effect.propose")]
    EffectPropose(ResponseFields<EffectProposeResponsePayload>),
    #[serde(rename = "effect.dispatch")]
    EffectDispatch(ResponseFields<EffectDispatchResponsePayload>),
    #[serde(rename = "effect.report")]
    EffectReport(ResponseFields<EffectReportResponsePayload>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum EventEnvelope {
    ObserveHealth(EventFields<HealthObservationEventPayload>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CancelEnvelope {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    #[serde(alias = "cmd_id")]
    pub request_id: u64,
    #[serde(alias = "target_cmd_id")]
    pub target_request_id: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProtocolErrorCode {
    UnsupportedProtocol,
    MalformedMessage,
    UnauthorizedPrincipal,
    UnsupportedOperation,
    InvalidCorrelation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProtocolErrorPayload {
    pub code: ProtocolErrorCode,
    pub message: ProtocolErrorText,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProtocolErrorEnvelope {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<u64>,
    pub payload: ProtocolErrorPayload,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProtocolEnvelope {
    Request(RequestEnvelope),
    Response(ResponseEnvelope),
    Event(EventEnvelope),
    Cancel(CancelEnvelope),
    Chunk(ChunkEnvelope),
    ProtocolError(ProtocolErrorEnvelope),
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::de::value::{BorrowedStrDeserializer, Error as ValueError, SeqDeserializer};
    use std::cell::Cell;
    use std::rc::Rc;

    struct CountingCapabilityNames {
        remaining: usize,
        consumed: Rc<Cell<usize>>,
    }

    impl Iterator for CountingCapabilityNames {
        type Item = &'static str;

        fn next(&mut self) -> Option<Self::Item> {
            if self.remaining == 0 {
                return None;
            }

            self.remaining -= 1;
            self.consumed.set(self.consumed.get() + 1);
            Some("health")
        }
    }

    #[test]
    fn capability_deserialization_stops_at_first_over_budget_item() {
        let consumed = Rc::new(Cell::new(0));
        let input = CountingCapabilityNames {
            remaining: MAX_CAPABILITY_ITEMS + 1_000,
            consumed: Rc::clone(&consumed),
        };
        let deserializer = SeqDeserializer::<_, ValueError>::new(input);

        let error = CapabilityList::deserialize(deserializer)
            .expect_err("over-budget capability sequence must be rejected");

        assert_eq!(consumed.get(), MAX_CAPABILITY_ITEMS + 1);
        assert!(error.to_string().contains("exceeds maximum 64"));
    }

    #[test]
    fn protocol_error_text_borrowed_deserialization_checks_bytes_before_ownership() {
        let exact = "é".repeat(MAX_PROTOCOL_ERROR_TEXT_BYTES / "é".len());
        let decoded = ProtocolErrorText::deserialize(BorrowedStrDeserializer::<ValueError>::new(
            exact.as_str(),
        ))
        .expect("exact borrowed UTF-8 byte budget must deserialize");
        assert_eq!(decoded.bytes_len(), MAX_PROTOCOL_ERROR_TEXT_BYTES);

        let first_over = format!("{exact}a");
        assert!(
            ProtocolErrorText::deserialize(BorrowedStrDeserializer::<ValueError>::new(
                first_over.as_str(),
            ))
            .is_err()
        );
    }
}
