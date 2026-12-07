use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::ser::SerializeStruct;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;

pub const PROTOCOL_VERSION_V1: u8 = 1;
/// C-02 protocol v2 marker (07 §3). Deserialize accepts v1 and v2; unknown versions fail closed.
pub const PROTOCOL_VERSION_V2: u8 = 2;
pub const MAX_CAPABILITY_ITEMS: usize = 64;
pub const MAX_PROTOCOL_ERROR_TEXT_BYTES: usize = 1_024;
pub const MAX_REASSEMBLED_CHUNK_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_CONCURRENT_CHUNK_STREAMS: usize = 16;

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
    UnexpectedSeq {
        stream_id: u64,
        expected: u32,
        got: u32,
    },
    Oversized {
        stream_id: u64,
        bytes: usize,
        max: usize,
    },
    TooManyStreams {
        active: usize,
        max: usize,
    },
    EmptyFinalChunk {
        stream_id: u64,
    },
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
            Self::TooManyStreams { active, max } => write!(
                formatter,
                "chunk reassembler active streams {active} exceeds max {max}"
            ),
            Self::EmptyFinalChunk { stream_id } => {
                write!(formatter, "chunk stream {stream_id}: empty final payload")
            }
            Self::InvalidBase64 => write!(formatter, "chunk bytes are not valid base64"),
        }
    }
}

/// Encode bytes as standard base64 for chunk wire payloads.
pub fn encode_chunk_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = chunk.get(1).copied().map(u32::from).unwrap_or(0);
        let b2 = chunk.get(2).copied().map(u32::from).unwrap_or(0);
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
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
    let quartet_count = filtered.len() / 4;
    let mut out = Vec::with_capacity(quartet_count * 3);
    for (idx, chunk) in filtered.chunks_exact(4).enumerate() {
        let (a, b, c, d) = (chunk[0], chunk[1], chunk[2], chunk[3]);
        if c == b'=' && d != b'=' {
            return Err(ChunkReassemblyError::InvalidBase64);
        }
        let is_last = idx + 1 == quartet_count;
        if !is_last && (c == b'=' || d == b'=') {
            return Err(ChunkReassemblyError::InvalidBase64);
        }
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
        let n =
            (u32::from(av) << 18) | (u32::from(bv) << 12) | (u32::from(cv) << 6) | u32::from(dv);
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
        let entry = match self.streams.get_mut(&stream_id) {
            Some(existing) => {
                if seq != existing.next_seq {
                    return Err(ChunkReassemblyError::UnexpectedSeq {
                        stream_id,
                        expected: existing.next_seq,
                        got: seq,
                    });
                }
                existing
            }
            None => {
                if seq != 0 {
                    return Err(ChunkReassemblyError::UnexpectedSeq {
                        stream_id,
                        expected: 0,
                        got: seq,
                    });
                }
                if self.streams.len() >= MAX_CONCURRENT_CHUNK_STREAMS {
                    return Err(ChunkReassemblyError::TooManyStreams {
                        active: self.streams.len(),
                        max: MAX_CONCURRENT_CHUNK_STREAMS,
                    });
                }
                self.streams.entry(stream_id).or_default()
            }
        };
        let next_len = entry.parts.len().saturating_add(bytes.len());
        if next_len > MAX_REASSEMBLED_CHUNK_BYTES {
            self.streams.remove(&stream_id);
            return Err(ChunkReassemblyError::Oversized {
                stream_id,
                bytes: next_len,
                max: MAX_REASSEMBLED_CHUNK_BYTES,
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
    EffectReconcile,
    CoreOpenDispatches,
    PolicyManage,
    LedgerVerify,
    LedgerExport,
    CoverageRecordContext,
    CoverageEvaluate,
    ApprovalManage,
    CoreModeManage,
    LedgerAnchor,
    InboxQuery,
    GrantManage,
    RolePinManage,
    PlanModeManage,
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

fn set_unique_field<T, E: de::Error>(
    slot: &mut Option<T>,
    field: &'static str,
    value: T,
) -> Result<(), E> {
    if slot.is_some() {
        return Err(E::duplicate_field(field));
    }
    *slot = Some(value);
    Ok(())
}

fn take_direction_id<E: de::Error>(
    request_id: Option<u64>,
    cmd_id: Option<u64>,
    core_req_id: Option<u64>,
) -> Result<u64, E> {
    match (request_id, cmd_id, core_req_id) {
        (Some(id), None, None) | (None, Some(id), None) | (None, None, Some(id)) => Ok(id),
        (None, None, None) => Err(E::missing_field("request_id")),
        _ => Err(E::custom("conflicting direction-tagged id fields")),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestFields<P> {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    pub fencing_epoch: Option<FencingEpoch>,
    /// Wire name is `request_id` for v1 and `cmd_id` for v2 (07 §3 / C-02).
    pub request_id: u64,
    pub payload: P,
}

impl<P: Serialize> Serialize for RequestFields<P> {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let len = 5 + usize::from(self.fencing_epoch.is_some());
        let mut state = serializer.serialize_struct("RequestFields", len)?;
        state.serialize_field("protocol_version", &self.protocol_version)?;
        state.serialize_field("principal", &self.principal)?;
        state.serialize_field("launch_id", &self.launch_id)?;
        if let Some(epoch) = &self.fencing_epoch {
            state.serialize_field("fencing_epoch", epoch)?;
        }
        let id_key = if self.protocol_version == ProtocolVersion::V2 {
            "cmd_id"
        } else {
            "request_id"
        };
        state.serialize_field(id_key, &self.request_id)?;
        state.serialize_field("payload", &self.payload)?;
        state.end()
    }
}

impl<'de, P: Deserialize<'de>> Deserialize<'de> for RequestFields<P> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct RequestFieldsVisitor<P>(std::marker::PhantomData<P>);

        impl<'de, P: Deserialize<'de>> Visitor<'de> for RequestFieldsVisitor<P> {
            type Value = RequestFields<P>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("struct RequestFields")
            }

            fn visit_map<M>(self, mut map: M) -> Result<Self::Value, M::Error>
            where
                M: MapAccess<'de>,
            {
                const FIELDS: &[&str] = &[
                    "protocol_version",
                    "principal",
                    "launch_id",
                    "fencing_epoch",
                    "request_id",
                    "cmd_id",
                    "payload",
                ];
                let mut protocol_version = None;
                let mut principal = None;
                let mut launch_id = None;
                let mut fencing_epoch = None;
                let mut request_id = None;
                let mut cmd_id = None;
                let mut payload = None;

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "protocol_version" => set_unique_field(
                            &mut protocol_version,
                            "protocol_version",
                            map.next_value()?,
                        )?,
                        "principal" => {
                            set_unique_field(&mut principal, "principal", map.next_value()?)?
                        }
                        "launch_id" => {
                            set_unique_field(&mut launch_id, "launch_id", map.next_value()?)?
                        }
                        "fencing_epoch" => set_unique_field(
                            &mut fencing_epoch,
                            "fencing_epoch",
                            map.next_value()?,
                        )?,
                        "request_id" => {
                            set_unique_field(&mut request_id, "request_id", map.next_value()?)?
                        }
                        "cmd_id" => set_unique_field(&mut cmd_id, "cmd_id", map.next_value()?)?,
                        "payload" => set_unique_field(&mut payload, "payload", map.next_value()?)?,
                        other => return Err(de::Error::unknown_field(other, FIELDS)),
                    }
                }

                Ok(RequestFields {
                    protocol_version: protocol_version
                        .ok_or_else(|| de::Error::missing_field("protocol_version"))?,
                    principal: principal.ok_or_else(|| de::Error::missing_field("principal"))?,
                    launch_id: launch_id.ok_or_else(|| de::Error::missing_field("launch_id"))?,
                    fencing_epoch: fencing_epoch.flatten(),
                    request_id: take_direction_id(request_id, cmd_id, None)?,
                    payload: payload.ok_or_else(|| de::Error::missing_field("payload"))?,
                })
            }
        }

        deserializer.deserialize_map(RequestFieldsVisitor(std::marker::PhantomData))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponseFields<P> {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    /// Wire name is `request_id` for v1 and `cmd_id` for v2 (07 §3 / C-02).
    pub request_id: u64,
    pub payload: P,
}

impl<P: Serialize> Serialize for ResponseFields<P> {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut state = serializer.serialize_struct("ResponseFields", 5)?;
        state.serialize_field("protocol_version", &self.protocol_version)?;
        state.serialize_field("principal", &self.principal)?;
        state.serialize_field("launch_id", &self.launch_id)?;
        let id_key = if self.protocol_version == ProtocolVersion::V2 {
            "cmd_id"
        } else {
            "request_id"
        };
        state.serialize_field(id_key, &self.request_id)?;
        state.serialize_field("payload", &self.payload)?;
        state.end()
    }
}

impl<'de, P: Deserialize<'de>> Deserialize<'de> for ResponseFields<P> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ResponseFieldsVisitor<P>(std::marker::PhantomData<P>);

        impl<'de, P: Deserialize<'de>> Visitor<'de> for ResponseFieldsVisitor<P> {
            type Value = ResponseFields<P>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("struct ResponseFields")
            }

            fn visit_map<M>(self, mut map: M) -> Result<Self::Value, M::Error>
            where
                M: MapAccess<'de>,
            {
                const FIELDS: &[&str] = &[
                    "protocol_version",
                    "principal",
                    "launch_id",
                    "request_id",
                    "cmd_id",
                    "payload",
                ];
                let mut protocol_version = None;
                let mut principal = None;
                let mut launch_id = None;
                let mut request_id = None;
                let mut cmd_id = None;
                let mut payload = None;

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "protocol_version" => set_unique_field(
                            &mut protocol_version,
                            "protocol_version",
                            map.next_value()?,
                        )?,
                        "principal" => {
                            set_unique_field(&mut principal, "principal", map.next_value()?)?
                        }
                        "launch_id" => {
                            set_unique_field(&mut launch_id, "launch_id", map.next_value()?)?
                        }
                        "request_id" => {
                            set_unique_field(&mut request_id, "request_id", map.next_value()?)?
                        }
                        "cmd_id" => set_unique_field(&mut cmd_id, "cmd_id", map.next_value()?)?,
                        "payload" => set_unique_field(&mut payload, "payload", map.next_value()?)?,
                        other => return Err(de::Error::unknown_field(other, FIELDS)),
                    }
                }

                Ok(ResponseFields {
                    protocol_version: protocol_version
                        .ok_or_else(|| de::Error::missing_field("protocol_version"))?,
                    principal: principal.ok_or_else(|| de::Error::missing_field("principal"))?,
                    launch_id: launch_id.ok_or_else(|| de::Error::missing_field("launch_id"))?,
                    request_id: take_direction_id(request_id, cmd_id, None)?,
                    payload: payload.ok_or_else(|| de::Error::missing_field("payload"))?,
                })
            }
        }

        deserializer.deserialize_map(ResponseFieldsVisitor(std::marker::PhantomData))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventFields<P> {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    /// Wire name is `request_id` for v1 and `core_req_id` for v2 (07 §3 / C-02).
    pub request_id: u64,
    pub payload: P,
}

impl<P: Serialize> Serialize for EventFields<P> {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut state = serializer.serialize_struct("EventFields", 5)?;
        state.serialize_field("protocol_version", &self.protocol_version)?;
        state.serialize_field("principal", &self.principal)?;
        state.serialize_field("launch_id", &self.launch_id)?;
        let id_key = if self.protocol_version == ProtocolVersion::V2 {
            "core_req_id"
        } else {
            "request_id"
        };
        state.serialize_field(id_key, &self.request_id)?;
        state.serialize_field("payload", &self.payload)?;
        state.end()
    }
}

impl<'de, P: Deserialize<'de>> Deserialize<'de> for EventFields<P> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct EventFieldsVisitor<P>(std::marker::PhantomData<P>);

        impl<'de, P: Deserialize<'de>> Visitor<'de> for EventFieldsVisitor<P> {
            type Value = EventFields<P>;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("struct EventFields")
            }

            fn visit_map<M>(self, mut map: M) -> Result<Self::Value, M::Error>
            where
                M: MapAccess<'de>,
            {
                const FIELDS: &[&str] = &[
                    "protocol_version",
                    "principal",
                    "launch_id",
                    "request_id",
                    "core_req_id",
                    "payload",
                ];
                let mut protocol_version = None;
                let mut principal = None;
                let mut launch_id = None;
                let mut request_id = None;
                let mut core_req_id = None;
                let mut payload = None;

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "protocol_version" => set_unique_field(
                            &mut protocol_version,
                            "protocol_version",
                            map.next_value()?,
                        )?,
                        "principal" => {
                            set_unique_field(&mut principal, "principal", map.next_value()?)?
                        }
                        "launch_id" => {
                            set_unique_field(&mut launch_id, "launch_id", map.next_value()?)?
                        }
                        "request_id" => {
                            set_unique_field(&mut request_id, "request_id", map.next_value()?)?
                        }
                        "core_req_id" => {
                            set_unique_field(&mut core_req_id, "core_req_id", map.next_value()?)?
                        }
                        "payload" => set_unique_field(&mut payload, "payload", map.next_value()?)?,
                        other => return Err(de::Error::unknown_field(other, FIELDS)),
                    }
                }

                let pv =
                    protocol_version.ok_or_else(|| de::Error::missing_field("protocol_version"))?;
                let direction_id = match (pv, request_id, core_req_id) {
                    (ProtocolVersion::V1, Some(id), None)
                    | (ProtocolVersion::V2, None, Some(id)) => id,
                    (ProtocolVersion::V1, _, Some(_)) => {
                        return Err(de::Error::custom(
                            "core_req_id is invalid on protocol_version 1",
                        ));
                    }
                    (ProtocolVersion::V2, Some(_), _) => {
                        return Err(de::Error::custom(
                            "request_id is invalid on protocol_version 2 events; use core_req_id",
                        ));
                    }
                    (ProtocolVersion::V1, None, None) => {
                        return Err(de::Error::missing_field("request_id"));
                    }
                    (ProtocolVersion::V2, None, None) => {
                        return Err(de::Error::missing_field("core_req_id"));
                    }
                    _ => return Err(de::Error::custom("unsupported protocol version")),
                };

                Ok(EventFields {
                    protocol_version: pv,
                    principal: principal.ok_or_else(|| de::Error::missing_field("principal"))?,
                    launch_id: launch_id.ok_or_else(|| de::Error::missing_field("launch_id"))?,
                    request_id: direction_id,
                    payload: payload.ok_or_else(|| de::Error::missing_field("payload"))?,
                })
            }
        }

        deserializer.deserialize_map(EventFieldsVisitor(std::marker::PhantomData))
    }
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

/// Framed `effect.propose` (C-02/C-04). Routes through Policy + Effect engines onto LedgerStore.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectProposeRequestPayload {
    pub logical_operation_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub input_digest: String,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_operation_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mediation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_handles: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explicit_decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorization_grant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectProposeResponsePayload {
    pub decision: String,
    pub grant_id: String,
    pub replay_class: String,
    pub ledger_seq: u64,
    pub ledger_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_operation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub core_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_would_decide: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectDispatchRequestPayload {
    pub grant_id: String,
    pub execution_identity: String,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_logical_operation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_effect_class: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_exact_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_input_digest: Option<String>,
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
pub struct TreeEntryWire {
    pub relative_path: String,
    pub mode: String,
    pub content_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MediatedTreeMutationWire {
    pub relative_path: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_sha256: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectReportRequestPayload {
    pub dispatch_id: String,
    pub outcome: String,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub postcondition_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_observation: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tree_mutations: Vec<MediatedTreeMutationWire>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectReportResponsePayload {
    pub outcome: String,
    pub ledger_seq: u64,
    pub ledger_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_observation: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReconcileObservationEvidenceWire {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_after_dispatch: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_fresh: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorded_staged_object_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorded_preimage_object_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_target_object_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged_object_present: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executor_quiescent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staging_consumed_in_journal: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_old_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_new_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_ref_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reflog_has_op_marker: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reflog_intact_since_dispatch: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_response_recorded: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_ref_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_response_recorded: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_found_with_op_marker: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_response_recorded: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_failure_response: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_head_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_pr_head_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_merged: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_by_matches_credential: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_event_after_dispatch: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key_result: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_recorded: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quarantine_file_recorded: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_session_closed_without_file: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation_receipt_present: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_confirmed_no_receipt_and_epoch_current: Option<bool>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectReconcileRequestPayload {
    /// `"process_loss"` or `"observation"`.
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_operation_receipt: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executor_quiescent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged_unconsumed_and_preimage_intact: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_observation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub postcondition_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<ReconcileObservationEvidenceWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReconciledDispatchOutcomeWire {
    pub dispatch_id: String,
    pub logical_operation_id: String,
    pub effect_class: String,
    pub replay_class: String,
    pub outcome: String,
    pub content_observation: String,
    pub retry_safety: String,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EffectReconcileResponsePayload {
    pub reconciled: Vec<ReconciledDispatchOutcomeWire>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenDispatchesRequestPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenDispatchWire {
    pub dispatch_id: String,
    pub grant_id: String,
    pub logical_operation_id: String,
    pub project_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub input_digest: String,
    pub execution_identity: String,
    pub replay_class: String,
    pub fencing_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenDispatchesResponsePayload {
    pub dispatches: Vec<OpenDispatchWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyRuleWire {
    pub id: String,
    pub effect_class_prefix: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_contains: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    pub effect: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicySetRequestPayload {
    pub project_id: String,
    pub mode: String,
    #[serde(default)]
    pub rules: Vec<PolicyRuleWire>,
    #[serde(default)]
    pub extra_critical_scopes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicySetResponsePayload {
    pub project_id: String,
    pub mode: String,
    pub critical_scopes: Vec<String>,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LedgerVerifyRequestPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_signers_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LedgerVerifyResponsePayload {
    pub valid: bool,
    pub event_count: u64,
    pub head_seq: u64,
    pub head_hash: String,
    pub anchor_status: String,
    pub anchored_through_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchored_head_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchored_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchored_tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unanchored_start_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unanchored_end_seq: Option<u64>,
    pub unanchored_event_count: u64,
    pub unanchored_chain_tamper_detectable: bool,
    pub integrity_notice: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub invalid_anchor_tags: Vec<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LedgerAnchorRequestPayload {
    pub repo_path: String,
    pub signing_key_path: String,
    pub signer_identity: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_signers_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attach_git_note: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LedgerAnchorResponsePayload {
    pub tag_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note_ref: Option<String>,
    pub head_seq: u64,
    pub head_hash: String,
    pub anchored_at_ms: u64,
    pub signer_identity: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreInboxSnapshotRequestPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_signers_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreTrustIndicatorWire {
    pub core_mode: String,
    pub observe_compiled_in: bool,
    pub banner_required: bool,
    pub enrolled: bool,
    pub active_level: String,
    pub claim_template: String,
    pub mediation_summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downgraded_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_banner_until_ms: Option<u64>,
    pub ledger_integrity: LedgerVerifyResponsePayload,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreInboxPendingApprovalWire {
    pub proposal_id: String,
    pub logical_operation_id: String,
    pub project_id: String,
    pub mission_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub principal_id: String,
    pub replay_class: String,
    pub fencing_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreInboxUnknownOutcomeWire {
    pub dispatch_id: String,
    pub grant_id: String,
    pub logical_operation_id: String,
    pub project_id: String,
    pub mission_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub execution_identity: String,
    pub replay_class: String,
    pub fencing_epoch: u64,
    pub outcome_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_observation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_safety: Option<String>,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreInboxExpiredItemWire {
    pub item_id: String,
    pub item_kind: String,
    pub project_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub expired_at_ms: u64,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreInboxOutcomeRecordWire {
    pub record_id: String,
    pub record_kind: String,
    pub project_id: String,
    pub mission_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub status: String,
    pub replay_class: String,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreInboxSnapshotResponsePayload {
    pub generated_at_ms: u64,
    pub trust_indicator: CoreTrustIndicatorWire,
    #[serde(default)]
    pub pending_approvals: Vec<CoreInboxPendingApprovalWire>,
    #[serde(default)]
    pub unknown_outcomes: Vec<CoreInboxUnknownOutcomeWire>,
    #[serde(default)]
    pub expired_items: Vec<CoreInboxExpiredItemWire>,
    #[serde(default)]
    pub recent_outcomes: Vec<CoreInboxOutcomeRecordWire>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LedgerExportRequestPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LedgerExportResponsePayload {
    pub jsonl: String,
    pub first_seq: u64,
    pub last_seq: u64,
    pub head_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutionContextCoverageWire {
    pub context_id: String,
    pub mission_id: String,
    pub context_kind: String,
    pub fs: String,
    pub net: String,
    pub proc: String,
    pub terminated: bool,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoverageRecordContextRequestPayload {
    pub project_id: String,
    pub mission_id: String,
    pub context_id: String,
    pub context_kind: String,
    #[serde(default)]
    pub declares_no_network: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoverageRecordContextResponsePayload {
    pub context: ExecutionContextCoverageWire,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoverageEvaluateRequestPayload {
    pub project_id: String,
    pub mission_id: String,
    #[serde(default)]
    pub declared_scopes: Vec<String>,
    #[serde(default)]
    pub base_tree: Vec<TreeEntryWire>,
    #[serde(default)]
    pub candidate_tree: Vec<TreeEntryWire>,
    #[serde(default)]
    pub evaluator_passed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoverageEvaluateResponsePayload {
    pub project_id: String,
    pub mission_id: String,
    pub ace_equivalent: bool,
    pub divergent_paths: Vec<String>,
    pub causal_provenance_verified: bool,
    pub effective_critical_scopes: Vec<String>,
    pub required_dimensions: Vec<String>,
    pub unknown_contexts: Vec<String>,
    pub contexts: Vec<ExecutionContextCoverageWire>,
    pub completion_ceiling: String,
    pub r1_completion_claim_active: bool,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebAuthnAssertionWire {
    pub credential_id: String,
    pub client_data_json_b64: String,
    pub authenticator_data_b64: String,
    #[serde(default)]
    pub signature_b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attestation_object_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_key_cose_b64: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalCredentialSummaryWire {
    pub credential_id: String,
    pub kind: String,
    pub level: String,
    pub rp_id: String,
    pub label: String,
    pub sign_count: u32,
    pub created_seq: u64,
}

/// Core-owned approval management & resolution (`C-13` / `17 §4`).
/// Strictly omits `display_text` so untrusted callers cannot supply displayed approval copy (`APR-01`).
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalRequestPayload {
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub op_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_operation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_ttl_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub challenge_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assertion: Option<WebAuthnAssertionWire>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_credential: Option<WebAuthnAssertionWire>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_rp_id: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalResponsePayload {
    pub op: String,
    pub enrolled: bool,
    pub active_level: String,
    pub claim_template: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub credentials: Vec<ApprovalCredentialSummaryWire>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downgraded_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_banner_until_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub challenge_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub challenge_base64url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rp_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_text_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fencing_epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scoped_grant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp_secret_base32: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub otpauth_uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_fencing_epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_hash: Option<String>,
}

/// Core enforcement mode (`C-18` / `T15`: release builds compile out `OBSERVE`; dev requires WebAuthn).
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreModeRequestPayload {
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub challenge_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assertion: Option<WebAuthnAssertionWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoreModeResponsePayload {
    pub mode: String,
    pub observe_compiled_in: bool,
    pub banner_required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_hash: Option<String>,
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

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantListRequestPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_revoked: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantSummaryWire {
    pub grant_id: String,
    pub logical_operation_id: String,
    pub project_id: String,
    pub effect_class: String,
    pub exact_target: String,
    pub principal_id: String,
    pub mission_id: String,
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_level: Option<String>,
    pub fencing_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    pub dispatched_count: u64,
    pub consumed_child_count: u64,
    pub revoked: bool,
    pub created_seq: u64,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantListResponsePayload {
    #[serde(default)]
    pub grants: Vec<GrantSummaryWire>,
    pub fencing_epoch: u64,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantRevokeRequestPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantRevokeResponsePayload {
    #[serde(default)]
    pub revoked_grants: Vec<GrantSummaryWire>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_hash: Option<String>,
    pub fencing_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoleRoutePinWire {
    pub project_id: String,
    pub role: String,
    pub route_id: String,
    pub provider_family: String,
    pub model_id: String,
    pub canonical_model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_ref: Option<String>,
    pub updated_seq: u64,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RolePinSetRequestPayload {
    pub project_id: String,
    pub role: String,
    pub route_id: String,
    pub provider_family: String,
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RolePinSetResponsePayload {
    pub pin: RoleRoutePinWire,
    pub ledger_seq: u64,
    pub ledger_hash: String,
    pub fencing_epoch: u64,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RolePinListRequestPayload {
    pub project_id: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RolePinListResponsePayload {
    pub project_id: String,
    #[serde(default)]
    pub pins: Vec<RoleRoutePinWire>,
    pub fencing_epoch: u64,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RolePinVerifyIndependenceRequestPayload {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_route_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_provider_family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_endpoint_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_account_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer_route_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer_provider_family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer_endpoint_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer_account_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RolePinVerifyIndependenceResponsePayload {
    pub project_id: String,
    pub independent: bool,
    pub reason_code: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_pin: Option<RoleRoutePinWire>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer_pin: Option<RoleRoutePinWire>,
    pub fencing_epoch: u64,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanSessionOpenRequestPayload {
    pub project_id: String,
    pub thread_id: String,
    pub workspace_root: String,
    pub plan_path: String,
    pub base_commit: String,
    pub coverage_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub principal_id: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanSessionGetRequestPayload {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanSessionInvalidateRequestPayload {
    pub project_id: String,
    pub session_id: String,
    pub reason: String,
    pub violated_paths: Vec<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanSessionCloseRequestPayload {
    pub project_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanSessionWire {
    pub session_id: String,
    pub project_id: String,
    pub thread_id: String,
    pub workspace_root: String,
    pub plan_path: String,
    pub base_commit: String,
    pub state: String,
    pub coverage_status: String,
    pub fencing_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub violation_reason: Option<String>,
    pub violated_paths: Vec<String>,
    pub ledger_seq: u64,
    pub ledger_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanSessionResponsePayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<PlanSessionWire>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ledger_hash: Option<String>,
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
    #[serde(rename = "effect.reconcile")]
    EffectReconcile(RequestFields<EffectReconcileRequestPayload>),
    #[serde(rename = "core.open_dispatches")]
    CoreOpenDispatches(RequestFields<OpenDispatchesRequestPayload>),
    #[serde(rename = "policy.set")]
    PolicySet(RequestFields<PolicySetRequestPayload>),
    #[serde(rename = "ledger.verify")]
    LedgerVerify(RequestFields<LedgerVerifyRequestPayload>),
    #[serde(rename = "ledger.export")]
    LedgerExport(RequestFields<LedgerExportRequestPayload>),
    #[serde(rename = "ledger.anchor")]
    LedgerAnchor(RequestFields<LedgerAnchorRequestPayload>),
    #[serde(rename = "core.inbox_snapshot")]
    CoreInboxSnapshot(RequestFields<CoreInboxSnapshotRequestPayload>),
    #[serde(rename = "coverage.record_context")]
    CoverageRecordContext(RequestFields<CoverageRecordContextRequestPayload>),
    #[serde(rename = "coverage.evaluate")]
    CoverageEvaluate(RequestFields<CoverageEvaluateRequestPayload>),
    #[serde(rename = "approval.op")]
    ApprovalOp(RequestFields<ApprovalRequestPayload>),
    #[serde(rename = "core.mode")]
    CoreModeOp(RequestFields<CoreModeRequestPayload>),
    #[serde(rename = "grant.list")]
    GrantList(RequestFields<GrantListRequestPayload>),
    #[serde(rename = "grant.revoke")]
    GrantRevoke(RequestFields<GrantRevokeRequestPayload>),
    #[serde(rename = "role.pin.set")]
    RolePinSet(RequestFields<RolePinSetRequestPayload>),
    #[serde(rename = "role.pin.list")]
    RolePinList(RequestFields<RolePinListRequestPayload>),
    #[serde(rename = "role.pin.verify_independence")]
    RolePinVerifyIndependence(RequestFields<RolePinVerifyIndependenceRequestPayload>),
    #[serde(rename = "plan.session.open")]
    PlanSessionOpen(RequestFields<PlanSessionOpenRequestPayload>),
    #[serde(rename = "plan.session.get")]
    PlanSessionGet(RequestFields<PlanSessionGetRequestPayload>),
    #[serde(rename = "plan.session.invalidate")]
    PlanSessionInvalidate(RequestFields<PlanSessionInvalidateRequestPayload>),
    #[serde(rename = "plan.session.close")]
    PlanSessionClose(RequestFields<PlanSessionCloseRequestPayload>),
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
    #[serde(rename = "effect.reconcile")]
    EffectReconcile(ResponseFields<EffectReconcileResponsePayload>),
    #[serde(rename = "core.open_dispatches")]
    CoreOpenDispatches(ResponseFields<OpenDispatchesResponsePayload>),
    #[serde(rename = "policy.set")]
    PolicySet(ResponseFields<PolicySetResponsePayload>),
    #[serde(rename = "ledger.verify")]
    LedgerVerify(ResponseFields<LedgerVerifyResponsePayload>),
    #[serde(rename = "ledger.export")]
    LedgerExport(ResponseFields<LedgerExportResponsePayload>),
    #[serde(rename = "ledger.anchor")]
    LedgerAnchor(ResponseFields<LedgerAnchorResponsePayload>),
    #[serde(rename = "core.inbox_snapshot")]
    CoreInboxSnapshot(ResponseFields<CoreInboxSnapshotResponsePayload>),
    #[serde(rename = "coverage.record_context")]
    CoverageRecordContext(ResponseFields<CoverageRecordContextResponsePayload>),
    #[serde(rename = "coverage.evaluate")]
    CoverageEvaluate(ResponseFields<CoverageEvaluateResponsePayload>),
    #[serde(rename = "approval.op")]
    ApprovalOp(ResponseFields<ApprovalResponsePayload>),
    #[serde(rename = "core.mode")]
    CoreModeOp(ResponseFields<CoreModeResponsePayload>),
    #[serde(rename = "grant.list")]
    GrantList(ResponseFields<GrantListResponsePayload>),
    #[serde(rename = "grant.revoke")]
    GrantRevoke(ResponseFields<GrantRevokeResponsePayload>),
    #[serde(rename = "role.pin.set")]
    RolePinSet(ResponseFields<RolePinSetResponsePayload>),
    #[serde(rename = "role.pin.list")]
    RolePinList(ResponseFields<RolePinListResponsePayload>),
    #[serde(rename = "role.pin.verify_independence")]
    RolePinVerifyIndependence(ResponseFields<RolePinVerifyIndependenceResponsePayload>),
    #[serde(rename = "plan.session.open")]
    PlanSessionOpen(ResponseFields<PlanSessionResponsePayload>),
    #[serde(rename = "plan.session.get")]
    PlanSessionGet(ResponseFields<PlanSessionResponsePayload>),
    #[serde(rename = "plan.session.invalidate")]
    PlanSessionInvalidate(ResponseFields<PlanSessionResponsePayload>),
    #[serde(rename = "plan.session.close")]
    PlanSessionClose(ResponseFields<PlanSessionResponsePayload>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum EventEnvelope {
    ObserveHealth(EventFields<HealthObservationEventPayload>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CancelEnvelope {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    pub fencing_epoch: Option<FencingEpoch>,
    pub request_id: u64,
    pub target_request_id: u64,
}

impl Serialize for CancelEnvelope {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let len = 5 + usize::from(self.fencing_epoch.is_some());
        let mut state = serializer.serialize_struct("CancelEnvelope", len)?;
        state.serialize_field("protocol_version", &self.protocol_version)?;
        state.serialize_field("principal", &self.principal)?;
        state.serialize_field("launch_id", &self.launch_id)?;
        if let Some(epoch) = &self.fencing_epoch {
            state.serialize_field("fencing_epoch", epoch)?;
        }
        let (id_key, target_key) = if self.protocol_version == ProtocolVersion::V2 {
            ("cmd_id", "target_cmd_id")
        } else {
            ("request_id", "target_request_id")
        };
        state.serialize_field(id_key, &self.request_id)?;
        state.serialize_field(target_key, &self.target_request_id)?;
        state.end()
    }
}

impl<'de> Deserialize<'de> for CancelEnvelope {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct CancelVisitor;

        impl<'de> Visitor<'de> for CancelVisitor {
            type Value = CancelEnvelope;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("struct CancelEnvelope")
            }

            fn visit_map<M>(self, mut map: M) -> Result<Self::Value, M::Error>
            where
                M: MapAccess<'de>,
            {
                const FIELDS: &[&str] = &[
                    "protocol_version",
                    "principal",
                    "launch_id",
                    "fencing_epoch",
                    "request_id",
                    "cmd_id",
                    "target_request_id",
                    "target_cmd_id",
                ];
                let mut protocol_version = None;
                let mut principal = None;
                let mut launch_id = None;
                let mut fencing_epoch = None;
                let mut request_id = None;
                let mut cmd_id = None;
                let mut target_request_id = None;
                let mut target_cmd_id = None;

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "protocol_version" => set_unique_field(
                            &mut protocol_version,
                            "protocol_version",
                            map.next_value()?,
                        )?,
                        "principal" => {
                            set_unique_field(&mut principal, "principal", map.next_value()?)?
                        }
                        "launch_id" => {
                            set_unique_field(&mut launch_id, "launch_id", map.next_value()?)?
                        }
                        "fencing_epoch" => set_unique_field(
                            &mut fencing_epoch,
                            "fencing_epoch",
                            map.next_value()?,
                        )?,
                        "request_id" => {
                            set_unique_field(&mut request_id, "request_id", map.next_value()?)?
                        }
                        "cmd_id" => set_unique_field(&mut cmd_id, "cmd_id", map.next_value()?)?,
                        "target_request_id" => set_unique_field(
                            &mut target_request_id,
                            "target_request_id",
                            map.next_value()?,
                        )?,
                        "target_cmd_id" => set_unique_field(
                            &mut target_cmd_id,
                            "target_cmd_id",
                            map.next_value()?,
                        )?,
                        other => return Err(de::Error::unknown_field(other, FIELDS)),
                    }
                }

                Ok(CancelEnvelope {
                    protocol_version: protocol_version
                        .ok_or_else(|| de::Error::missing_field("protocol_version"))?,
                    principal: principal.ok_or_else(|| de::Error::missing_field("principal"))?,
                    launch_id: launch_id.ok_or_else(|| de::Error::missing_field("launch_id"))?,
                    fencing_epoch: fencing_epoch.flatten(),
                    request_id: take_direction_id(request_id, cmd_id, None)?,
                    target_request_id: take_direction_id(target_request_id, target_cmd_id, None)?,
                })
            }
        }

        deserializer.deserialize_map(CancelVisitor)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProtocolErrorCode {
    UnsupportedProtocol,
    MalformedMessage,
    UnauthorizedPrincipal,
    UnsupportedOperation,
    InvalidCorrelation,
    StaleFencingEpoch,
    MissingFencingEpoch,
    OperationInputConflict,
    InvalidGrant,
    InvalidDispatch,
    PolicyDenied,
    SecretBoundaryViolation,
    LedgerError,
    ChunkError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProtocolErrorPayload {
    pub code: ProtocolErrorCode,
    pub message: ProtocolErrorText,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtocolErrorEnvelope {
    pub protocol_version: ProtocolVersion,
    pub principal: Principal,
    pub launch_id: u64,
    pub request_id: Option<u64>,
    pub payload: ProtocolErrorPayload,
}

impl Serialize for ProtocolErrorEnvelope {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let len = 4 + usize::from(self.request_id.is_some());
        let mut state = serializer.serialize_struct("ProtocolErrorEnvelope", len)?;
        state.serialize_field("protocol_version", &self.protocol_version)?;
        state.serialize_field("principal", &self.principal)?;
        state.serialize_field("launch_id", &self.launch_id)?;
        if let Some(id) = &self.request_id {
            let id_key = if self.protocol_version == ProtocolVersion::V2 {
                "cmd_id"
            } else {
                "request_id"
            };
            state.serialize_field(id_key, id)?;
        }
        state.serialize_field("payload", &self.payload)?;
        state.end()
    }
}

impl<'de> Deserialize<'de> for ProtocolErrorEnvelope {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ProtocolErrorVisitor;

        impl<'de> Visitor<'de> for ProtocolErrorVisitor {
            type Value = ProtocolErrorEnvelope;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("struct ProtocolErrorEnvelope")
            }

            fn visit_map<M>(self, mut map: M) -> Result<Self::Value, M::Error>
            where
                M: MapAccess<'de>,
            {
                const FIELDS: &[&str] = &[
                    "protocol_version",
                    "principal",
                    "launch_id",
                    "request_id",
                    "cmd_id",
                    "payload",
                ];
                let mut protocol_version = None;
                let mut principal = None;
                let mut launch_id = None;
                let mut request_id: Option<u64> = None;
                let mut cmd_id: Option<u64> = None;
                let mut payload = None;

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "protocol_version" => set_unique_field(
                            &mut protocol_version,
                            "protocol_version",
                            map.next_value()?,
                        )?,
                        "principal" => {
                            set_unique_field(&mut principal, "principal", map.next_value()?)?
                        }
                        "launch_id" => {
                            set_unique_field(&mut launch_id, "launch_id", map.next_value()?)?
                        }
                        "request_id" => {
                            set_unique_field(&mut request_id, "request_id", map.next_value()?)?
                        }
                        "cmd_id" => set_unique_field(&mut cmd_id, "cmd_id", map.next_value()?)?,
                        "payload" => set_unique_field(&mut payload, "payload", map.next_value()?)?,
                        other => return Err(de::Error::unknown_field(other, FIELDS)),
                    }
                }

                let merged_id = match (request_id, cmd_id) {
                    (Some(id), None) | (None, Some(id)) => Some(id),
                    (None, None) => None,
                    (Some(_), Some(_)) => {
                        return Err(de::Error::custom("conflicting request_id and cmd_id"));
                    }
                };

                Ok(ProtocolErrorEnvelope {
                    protocol_version: protocol_version
                        .ok_or_else(|| de::Error::missing_field("protocol_version"))?,
                    principal: principal.ok_or_else(|| de::Error::missing_field("principal"))?,
                    launch_id: launch_id.ok_or_else(|| de::Error::missing_field("launch_id"))?,
                    request_id: merged_id,
                    payload: payload.ok_or_else(|| de::Error::missing_field("payload"))?,
                })
            }
        }

        deserializer.deserialize_map(ProtocolErrorVisitor)
    }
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

    #[test]
    fn decode_chunk_base64_rejects_non_final_and_malformed_padding() {
        assert_eq!(decode_chunk_base64("AA==").expect("valid padding"), vec![0]);
        assert_eq!(
            decode_chunk_base64("AAA=").expect("valid single padding"),
            vec![0, 0]
        );
        assert!(decode_chunk_base64("AA=A").is_err());
        assert!(decode_chunk_base64("A=AA").is_err());
        assert!(decode_chunk_base64("AA=B").is_err());
        assert!(decode_chunk_base64("AA==AAAA").is_err());
        assert!(decode_chunk_base64("AAA=AAAA").is_err());
    }

    #[test]
    fn chunk_reassembler_does_not_leak_stream_slot_on_nonzero_initial_seq() {
        let mut reassembler = ChunkReassembler::new();
        for stream_id in 1..=(MAX_CONCURRENT_CHUNK_STREAMS as u64 + 4) {
            let err = reassembler
                .push(stream_id, 1, false, b"late")
                .expect_err("initial chunk with seq != 0 must fail");
            assert!(matches!(
                err,
                ChunkReassemblyError::UnexpectedSeq { expected: 0, .. }
            ));
            assert!(
                reassembler.streams.is_empty(),
                "rejected seq != 0 chunk must not allocate a stream slot"
            );
        }

        let assembled = reassembler
            .push(999, 0, true, b"hello")
            .expect("slot budget remains free for valid seq=0 chunk");
        assert_eq!(assembled.as_deref(), Some(b"hello".as_slice()));
    }

    #[test]
    fn event_fields_v2_rejects_cmd_id_and_requires_core_req_id() {
        let v2_event = EventFields {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 42,
            request_id: 7,
            payload: HealthResponsePayload {
                status: HealthStatus::Healthy,
            },
        };
        let encoded = serde_json::to_value(&v2_event).expect("serialize v2 event");
        assert_eq!(encoded.get("core_req_id").and_then(|v| v.as_u64()), Some(7));
        assert!(encoded.get("request_id").is_none());
        assert!(encoded.get("cmd_id").is_none());

        let roundtrip: EventFields<HealthResponsePayload> =
            serde_json::from_value(encoded.clone()).expect("deserialize v2 core_req_id");
        assert_eq!(roundtrip.request_id, 7);

        let mut with_cmd_id = encoded.clone();
        let obj = with_cmd_id.as_object_mut().expect("event json object");
        obj.remove("core_req_id");
        obj.insert("cmd_id".to_string(), serde_json::json!(7));
        assert!(
            serde_json::from_value::<EventFields<HealthResponsePayload>>(with_cmd_id).is_err(),
            "v2 event must reject cmd_id"
        );

        let mut with_req_id = encoded;
        let obj = with_req_id.as_object_mut().expect("event json object");
        obj.remove("core_req_id");
        obj.insert("request_id".to_string(), serde_json::json!(7));
        assert!(
            serde_json::from_value::<EventFields<HealthResponsePayload>>(with_req_id).is_err(),
            "v2 event must reject legacy request_id"
        );

        let v1_event = EventFields {
            protocol_version: ProtocolVersion::V1,
            principal: Principal::DesktopHost,
            launch_id: 42,
            request_id: 5,
            payload: HealthResponsePayload {
                status: HealthStatus::Healthy,
            },
        };
        let mut v1_json = serde_json::to_value(&v1_event).expect("serialize v1 event");
        assert_eq!(v1_json.get("request_id").and_then(|v| v.as_u64()), Some(5));
        assert!(v1_json.get("core_req_id").is_none());
        let obj = v1_json.as_object_mut().expect("event json object");
        obj.remove("request_id");
        obj.insert("core_req_id".to_string(), serde_json::json!(5));
        assert!(
            serde_json::from_value::<EventFields<HealthResponsePayload>>(v1_json).is_err(),
            "v1 event must reject core_req_id"
        );
    }

    #[test]
    fn protocol_error_envelope_uses_cmd_id_on_v2_and_request_id_on_v1() {
        let v2_err = ProtocolErrorEnvelope {
            protocol_version: ProtocolVersion::V2,
            principal: Principal::DesktopHost,
            launch_id: 1,
            request_id: Some(9),
            payload: ProtocolErrorPayload {
                code: ProtocolErrorCode::ChunkError,
                message: ProtocolErrorText::try_from("bad chunk").expect("error text fits"),
            },
        };
        let v2_json = serde_json::to_value(&v2_err).expect("serialize v2 error");
        assert_eq!(v2_json.get("cmd_id").and_then(|v| v.as_u64()), Some(9));
        assert!(v2_json.get("request_id").is_none());
        let v2_roundtrip: ProtocolErrorEnvelope =
            serde_json::from_value(v2_json).expect("deserialize v2 error");
        assert_eq!(v2_roundtrip.request_id, Some(9));

        let v1_err = ProtocolErrorEnvelope {
            protocol_version: ProtocolVersion::V1,
            ..v2_err
        };
        let v1_json = serde_json::to_value(&v1_err).expect("serialize v1 error");
        assert_eq!(v1_json.get("request_id").and_then(|v| v.as_u64()), Some(9));
        assert!(v1_json.get("cmd_id").is_none());
        let v1_roundtrip: ProtocolErrorEnvelope =
            serde_json::from_value(v1_json).expect("deserialize v1 error");
        assert_eq!(v1_roundtrip.request_id, Some(9));
    }
}
