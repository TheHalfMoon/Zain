#![deny(unsafe_code)]

//! Headless Zain native multi-session engine daemon.
//!
//! Security boundary:
//! - Listens only on validated local endpoints (`zain_transport::Listener`).
//! - Fails closed at startup if the per-launch `auth_token` is empty.
//! - Requires every connection to authenticate with `ApiRequest::Hello` and the
//!   per-launch `auth_token` using constant-time comparison before any other request.
//! - Caps incoming NDJSON frames at `max_frame_bytes` (default `1 MiB`).
//! - Never executes filesystem mutations or shell processes directly: every tool call
//!   is emitted as `ApiEvent::ToolCall` back to the host (`NativeEngineService`), which
//!   mediates through `zain-core` and `DeskGateHost` and returns `ApiRequest::ToolResult`.

pub mod auth;
pub mod autonomy;
pub mod config;
pub mod context;
pub mod routing;
pub mod schema_dialect;
pub mod search_rank;
pub mod server;
pub mod state;
pub mod swarm;
pub mod truncation;

pub use config::{ConfigError, DEFAULT_MAX_FRAME_BYTES, EngineConfig};
pub use server::{EngineHandle, spawn_engine_server};
pub use state::{EngineState, ManagedSession};
