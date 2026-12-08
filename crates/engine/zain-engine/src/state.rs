use crate::autonomy::{
    AutonomousLoopState, EvaluateStepRequest, GateApprovalRequest, RecordVerificationRequest,
    SetAutonomousPlanRequest,
};
use crate::context::{
    CompactionOutcome, ContextStatusSnapshot, ContextUsageCounters, ToolCompressionOutcome,
    compact_history, compact_history_with_index, compress_stale_tool_results, effective_budget_for,
    inspect_context_with_usage, record_engine_tool_usage_metrics, sanitize_usage_model_label,
};
use crate::routing::{FailoverRecommendRequest, recommend_failover};
use crate::schema_dialect::{
    DaemonSchemaQuirkStore, NormalizeToolsRequest, SchemaRecoverRequest, normalize_tool_schemas,
    normalize_tool_value, recover_schema_rejection, resolve_dialect,
};
use crate::search_rank::{
    FuzzyRankRequest, MemoryNormalizeRequest, normalize_memory_payload, rank_candidates_fuzzy,
};
use crate::swarm::{
    CoordinatorSwarm, MAX_CONCURRENT_WORKERS, PlanGraphSnapshot, SwarmPlanInput, SwarmWorkerRecord,
};
use crate::truncation::{truncate_tool_error, truncate_tool_output};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, RwLock, mpsc, oneshot};
use zain_agent_runtime::{InterruptSignal, SoftInterruptMessage, SoftInterruptSource};
use zain_command_risk::{RiskContext, RiskLevel, assess};
use zain_harness_api::{
    ApiEvent, ErrorCode, HistoryMessage, HistoryTool, RuntimeCommand, ServerFrame, SessionInfo,
    SessionToolDefinition, ToolConfiguration, TurnStopReason,
};
use zain_plan::summarize_plan_graph;
use zain_swarm::derive_swarm_task_label;
use zain_usage_types::ModelUsage;

#[derive(Debug, Clone)]
pub struct PendingToolResult {
    pub output: String,
    pub error: Option<String>,
}

pub struct ManagedSession {
    pub id: String,
    pub parent_session_id: Option<String>,
    pub agent_label: Option<String>,
    pub swarm_status: Option<String>,
    pub working_dir: Option<String>,
    pub system_prompt: Option<String>,
    pub title: Option<String>,
    pub archived: bool,
    pub archived_at_ms: Option<u64>,
    pub updated_at_ms: i64,
    pub status: String,
    pub history: Vec<HistoryMessage>,
    pub tools: ToolConfiguration,
    pub interrupt: InterruptSignal,
    pub active_turn_id: Option<u64>,
    pub subscribers: HashMap<u64, mpsc::Sender<ServerFrame>>,
    pub pending_tools: HashMap<String, oneshot::Sender<PendingToolResult>>,
    pub max_context_tokens: Option<usize>,
    pub compaction_count: u64,
    pub autonomy: AutonomousLoopState,
    pub soft_interrupts: VecDeque<SoftInterruptMessage>,
    pub host_turn_active: bool,
    pub last_input_tokens: Option<u64>,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cache_read_tokens: u64,
    pub total_cache_creation_tokens: u64,
    pub last_provider: Option<String>,
    pub last_model: Option<String>,
    pub model_usage: BTreeMap<String, ModelUsage>,
    pub tool_calls_by_category: BTreeMap<String, u64>,
    pub test_runs_detected: u64,
    pub compressed_tool_results: u64,
}

impl ManagedSession {
    fn new(
        id: String,
        conn_id: u64,
        conn_tx: mpsc::Sender<ServerFrame>,
        working_dir: Option<String>,
        system_prompt: Option<String>,
        now: i64,
    ) -> Self {
        let mut subscribers = HashMap::new();
        subscribers.insert(conn_id, conn_tx);
        Self {
            id,
            parent_session_id: None,
            agent_label: None,
            swarm_status: None,
            working_dir,
            system_prompt,
            title: None,
            archived: false,
            archived_at_ms: None,
            updated_at_ms: now,
            status: "idle".to_string(),
            history: Vec::new(),
            tools: ToolConfiguration::default(),
            interrupt: InterruptSignal::new(),
            active_turn_id: None,
            subscribers,
            pending_tools: HashMap::new(),
            max_context_tokens: None,
            compaction_count: 0,
            autonomy: AutonomousLoopState::default(),
            soft_interrupts: VecDeque::new(),
            host_turn_active: false,
            last_input_tokens: None,
            total_input_tokens: 0,
            total_output_tokens: 0,
            total_cache_read_tokens: 0,
            total_cache_creation_tokens: 0,
            last_provider: None,
            last_model: None,
            model_usage: BTreeMap::new(),
            tool_calls_by_category: BTreeMap::new(),
            test_runs_detected: 0,
            compressed_tool_results: 0,
        }
    }

    pub fn pending_soft_interrupt_count(&self) -> Option<u32> {
        let len = self.soft_interrupts.len();
        if len == 0 {
            None
        } else {
            Some(u32::try_from(len).unwrap_or(u32::MAX))
        }
    }

    pub fn context_snapshot(&self) -> ContextStatusSnapshot {
        inspect_context_with_usage(
            &self.history,
            self.max_context_tokens,
            self.compaction_count,
            &ContextUsageCounters {
                actual_input_tokens: self.last_input_tokens,
                total_input_tokens: self.total_input_tokens,
                total_output_tokens: self.total_output_tokens,
                total_cache_read_tokens: self.total_cache_read_tokens,
                total_cache_creation_tokens: self.total_cache_creation_tokens,
                model_usage: self.model_usage.clone(),
                tool_calls_by_category: self.tool_calls_by_category.clone(),
                test_runs_detected: self.test_runs_detected,
                compressed_tool_results: self.compressed_tool_results,
            },
        )
    }
    pub fn info(&self) -> SessionInfo {
        let transcript_bytes = serde_json::to_vec(&self.history)
            .map(|b| b.len() as u64)
            .ok();
        SessionInfo {
            user_connected: !self.subscribers.is_empty(),
            edit_stats: None,
            session_id: self.id.clone(),
            parent_session_id: self.parent_session_id.clone(),
            agent_label: self.agent_label.clone(),
            swarm_status: self.swarm_status.clone(),
            working_dir: self.working_dir.clone(),
            title: self.title.clone(),
            status: self.status.clone(),
            transcript_bytes,
            saved: false,
            save_label: None,
            updated_at_ms: Some(self.updated_at_ms),
            last_active_at_ms: Some(self.updated_at_ms),
            archived: self.archived,
            archived_at_ms: self.archived_at_ms,
        }
    }

    pub fn broadcast(&mut self, frame: ServerFrame) {
        self.subscribers.retain(|_, tx| match tx.try_send(frame.clone()) {
            Ok(()) | Err(mpsc::error::TrySendError::Full(_)) => true,
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        });
    }
}

pub struct EngineState {
    sessions: RwLock<HashMap<String, Arc<Mutex<ManagedSession>>>>,
    swarms: RwLock<HashMap<String, Arc<Mutex<CoordinatorSwarm>>>>,
    schema_quirks: Arc<DaemonSchemaQuirkStore>,
    counter: std::sync::atomic::AtomicU64,
    turn_counter: std::sync::atomic::AtomicU64,
    tool_counter: std::sync::atomic::AtomicU64,
}

impl Default for EngineState {
    fn default() -> Self {
        Self::new()
    }
}

struct NewWorkerSessionSpec<'a> {
    id: String,
    parent_session_id: &'a str,
    agent_label: String,
    working_dir: Option<String>,
    system_prompt: Option<String>,
    conn_id: u64,
    conn_tx: mpsc::Sender<ServerFrame>,
}

impl EngineState {
    pub fn new() -> Self {
        Self::with_quirk_store_path(None)
    }

    pub fn with_quirk_store_path(schema_quirks_path: Option<PathBuf>) -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
            swarms: RwLock::new(HashMap::new()),
            schema_quirks: Arc::new(DaemonSchemaQuirkStore::from_state_path(
                schema_quirks_path,
            )),
            counter: std::sync::atomic::AtomicU64::new(1),
            turn_counter: std::sync::atomic::AtomicU64::new(1),
            tool_counter: std::sync::atomic::AtomicU64::new(1),
        }
    }

    fn next_session_id(&self) -> String {
        let seq = self
            .counter
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let mut entropy = [0u8; 6];
        let _ = getrandom::fill(&mut entropy);
        format!("zain-sess-{seq:04}-{}", hex::encode(entropy))
    }

    fn next_call_id(&self) -> String {
        let seq = self
            .tool_counter
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        format!("call-{seq}")
    }

    fn next_turn_id(&self) -> u64 {
        self.turn_counter
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    }

    pub fn now_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    pub async fn create_session(
        &self,
        conn_id: u64,
        conn_tx: mpsc::Sender<ServerFrame>,
        working_dir: Option<String>,
        system_prompt: Option<String>,
    ) -> SessionInfo {
        let id = self.next_session_id();
        let now = Self::now_ms();
        let session = ManagedSession::new(
            id.clone(),
            conn_id,
            conn_tx,
            working_dir,
            system_prompt,
            now,
        );
        let info = session.info();
        self.sessions
            .write()
            .await
            .insert(id, Arc::new(Mutex::new(session)));
        info
    }

    pub async fn get_session(&self, session_id: &str) -> Option<Arc<Mutex<ManagedSession>>> {
        self.sessions.read().await.get(session_id).cloned()
    }

    pub async fn list_sessions(
        &self,
        include_archived: bool,
        limit: Option<u32>,
    ) -> Vec<SessionInfo> {
        let sessions = self.sessions.read().await;
        let arcs: Vec<_> = sessions.values().cloned().collect();
        drop(sessions);

        let mut infos = Vec::new();
        for arc in arcs {
            let guard = arc.lock().await;
            if !include_archived && guard.archived {
                continue;
            }
            infos.push(guard.info());
        }
        infos.sort_by_key(|b| std::cmp::Reverse(b.updated_at_ms));
        if let Some(max) = limit {
            infos.truncate(max as usize);
        }
        infos
    }

    pub async fn attach_session(
        &self,
        session_id: &str,
        conn_id: u64,
        conn_tx: mpsc::Sender<ServerFrame>,
    ) -> Option<SessionInfo> {
        let arc = self.get_session(session_id).await?;
        let mut guard = arc.lock().await;
        guard.subscribers.insert(conn_id, conn_tx);
        Some(guard.info())
    }

    pub async fn detach_session(&self, session_id: &str, conn_id: u64) -> Option<SessionInfo> {
        let arc = self.get_session(session_id).await?;
        let mut guard = arc.lock().await;
        guard.subscribers.remove(&conn_id);
        Some(guard.info())
    }

    pub async fn detach_connection_everywhere(&self, conn_id: u64) {
        let arcs: Vec<_> = self.sessions.read().await.values().cloned().collect();
        for arc in arcs {
            let mut guard = arc.lock().await;
            guard.subscribers.remove(&conn_id);
        }
    }

    pub async fn archive_session(&self, session_id: &str, archive: bool) -> Option<SessionInfo> {
        let arc = self.get_session(session_id).await?;
        let mut guard = arc.lock().await;
        guard.archived = archive;
        guard.archived_at_ms = if archive {
            Some(Self::now_ms().max(0) as u64)
        } else {
            None
        };
        guard.updated_at_ms = Self::now_ms();
        Some(guard.info())
    }

    pub async fn fork_session(
        &self,
        session_id: &str,
        conn_id: u64,
        conn_tx: mpsc::Sender<ServerFrame>,
    ) -> Option<SessionInfo> {
        let arc = self.get_session(session_id).await?;
        let (working_dir, system_prompt, history, tools, title) = {
            let guard = arc.lock().await;
            (
                guard.working_dir.clone(),
                guard.system_prompt.clone(),
                guard.history.clone(),
                guard.tools.clone(),
                guard.title.clone(),
            )
        };
        let new_id = self.next_session_id();
        let now = Self::now_ms();
        let mut forked = ManagedSession::new(
            new_id.clone(),
            conn_id,
            conn_tx,
            working_dir,
            system_prompt,
            now,
        );
        forked.title = title;
        forked.history = history;
        forked.tools = tools;
        let info = forked.info();
        self.sessions
            .write()
            .await
            .insert(new_id, Arc::new(Mutex::new(forked)));
        Some(info)
    }

    pub async fn configure_tools(
        &self,
        session_id: &str,
        tools: ToolConfiguration,
    ) -> Option<Vec<SessionToolDefinition>> {
        let arc = self.get_session(session_id).await?;
        let mut guard = arc.lock().await;
        guard.tools = tools;
        guard.updated_at_ms = Self::now_ms();
        Some(effective_tools(&guard.tools))
    }

    pub async fn list_tools(&self, session_id: &str) -> Option<Vec<SessionToolDefinition>> {
        let arc = self.get_session(session_id).await?;
        let guard = arc.lock().await;
        Some(effective_tools(&guard.tools))
    }

    pub async fn get_history(&self, session_id: &str) -> Option<Vec<HistoryMessage>> {
        let arc = self.get_session(session_id).await?;
        let guard = arc.lock().await;
        Some(guard.history.clone())
    }

    pub async fn clear_history(&self, session_id: &str) -> Option<()> {
        let arc = self.get_session(session_id).await?;
        let mut guard = arc.lock().await;
        guard.history.clear();
        guard.soft_interrupts.clear();
        guard.last_input_tokens = None;
        guard.total_input_tokens = 0;
        guard.total_output_tokens = 0;
        guard.total_cache_read_tokens = 0;
        guard.total_cache_creation_tokens = 0;
        guard.model_usage.clear();
        guard.tool_calls_by_category.clear();
        guard.test_runs_detected = 0;
        guard.compressed_tool_results = 0;
        guard.updated_at_ms = Self::now_ms();
        Some(())
    }

    pub async fn peek_session(
        &self,
        session_id: &str,
        limit: Option<u32>,
    ) -> Option<Vec<HistoryMessage>> {
        let arc = self.get_session(session_id).await?;
        let guard = arc.lock().await;
        let max_items = limit.unwrap_or(20).clamp(1, 200) as usize;
        let start = guard.history.len().saturating_sub(max_items);
        Some(guard.history[start..].to_vec())
    }

    pub async fn transfer_session(
        &self,
        session_id: &str,
        conn_id: u64,
        conn_tx: mpsc::Sender<ServerFrame>,
    ) -> Option<SessionInfo> {
        let arc = self.get_session(session_id).await?;
        let (working_dir, system_prompt, mut handoff_history, tools, title, max_ctx, compaction_count) = {
            let guard = arc.lock().await;
            (
                guard.working_dir.clone(),
                guard.system_prompt.clone(),
                guard.history.clone(),
                guard.tools.clone(),
                guard.title.clone(),
                guard.max_context_tokens,
                guard.compaction_count,
            )
        };
        let compacted = compact_history(&mut handoff_history, max_ctx, Some(4));
        let new_id = self.next_session_id();
        let now = Self::now_ms();
        let mut transferred = ManagedSession::new(
            new_id.clone(),
            conn_id,
            conn_tx,
            working_dir,
            system_prompt,
            now,
        );
        transferred.parent_session_id = Some(session_id.to_string());
        transferred.title = title;
        transferred.history = handoff_history;
        transferred.tools = tools;
        transferred.max_context_tokens = max_ctx;
        transferred.compaction_count =
            compaction_count + u64::from(compacted.compacted);
        let info = transferred.info();
        self.sessions
            .write()
            .await
            .insert(new_id, Arc::new(Mutex::new(transferred)));
        Some(info)
    }

    pub async fn queue_soft_interrupt(
        &self,
        session_id: &str,
        content: String,
        images: Vec<(String, String)>,
        urgent: bool,
        client_id: Option<String>,
    ) -> Result<(), (ErrorCode, String)> {
        if content.trim().is_empty() && images.is_empty() {
            return Err((
                ErrorCode::InvalidRequest,
                "soft_interrupt content cannot be empty".to_string(),
            ));
        }
        let Some(arc) = self.get_session(session_id).await else {
            return Err((
                ErrorCode::UnknownSession,
                format!("unknown session: {session_id}"),
            ));
        };
        let mut guard = arc.lock().await;
        guard.soft_interrupts.push_back(SoftInterruptMessage {
            content,
            images,
            urgent,
            source: SoftInterruptSource::User,
            client_id,
        });
        guard.updated_at_ms = Self::now_ms();
        let status = guard.status.clone();
        let pending = guard.pending_soft_interrupt_count();
        guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
            session_id: session_id.to_string(),
            status,
            pending_soft_interrupts: pending,
        }));
        Ok(())
    }

    pub async fn cancel_soft_interrupts(
        &self,
        session_id: &str,
        client_ids: Option<Vec<String>>,
    ) -> Result<ApiEvent, (ErrorCode, String)> {
        let Some(arc) = self.get_session(session_id).await else {
            return Err((
                ErrorCode::UnknownSession,
                format!("unknown session: {session_id}"),
            ));
        };
        let mut guard = arc.lock().await;
        guard.updated_at_ms = Self::now_ms();
        match client_ids {
            None => {
                guard.soft_interrupts.clear();
                let status = guard.status.clone();
                guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
                    session_id: session_id.to_string(),
                    status,
                    pending_soft_interrupts: None,
                }));
                Ok(ApiEvent::Ok)
            }
            Some(requested_ids) => {
                let requested_set: HashSet<String> = requested_ids.iter().cloned().collect();
                let mut cancelled_set: HashSet<String> = HashSet::new();
                guard.soft_interrupts.retain(|msg| {
                    if let Some(ref cid) = msg.client_id
                        && requested_set.contains(cid)
                    {
                        cancelled_set.insert(cid.clone());
                        false
                    } else {
                        true
                    }
                });
                let mut cancelled = Vec::new();
                let mut not_queued = Vec::new();
                for id in requested_ids {
                    if cancelled_set.contains(&id) {
                        cancelled.push(id);
                    } else {
                        not_queued.push(id);
                    }
                }
                let status = guard.status.clone();
                let pending = guard.pending_soft_interrupt_count();
                guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
                    session_id: session_id.to_string(),
                    status,
                    pending_soft_interrupts: pending,
                }));
                Ok(ApiEvent::SoftInterruptsCancelled {
                    cancelled,
                    not_queued,
                })
            }
        }
    }

    pub async fn set_context_cap(
        &self,
        session_id: &str,
        max_context_tokens: Option<usize>,
    ) -> Option<(Option<usize>, usize)> {
        let arc = self.get_session(session_id).await?;
        let mut guard = arc.lock().await;
        guard.max_context_tokens = max_context_tokens.filter(|&v| v > 0);
        guard.updated_at_ms = Self::now_ms();
        let effective = effective_budget_for(guard.max_context_tokens);
        Some((guard.max_context_tokens, effective))
    }

    pub async fn compact_session(
        &self,
        session_id: &str,
        keep_recent: Option<usize>,
    ) -> Option<CompactionOutcome> {
        let arc = self.get_session(session_id).await?;
        let mut guard = arc.lock().await;
        let max_ctx = guard.max_context_tokens;
        let next_idx = guard.compaction_count.saturating_add(1);
        let outcome = compact_history_with_index(&mut guard.history, max_ctx, keep_recent, next_idx);
        if outcome.compacted {
            guard.compaction_count = next_idx;
            guard.last_input_tokens = Some(outcome.tokens_after as u64);
            guard.updated_at_ms = Self::now_ms();
        }
        Some(outcome)
    }

    async fn get_or_create_swarm(&self, coordinator_id: &str) -> Arc<Mutex<CoordinatorSwarm>> {
        if let Some(existing) = self.swarms.read().await.get(coordinator_id).cloned() {
            return existing;
        }
        let mut write = self.swarms.write().await;
        write
            .entry(coordinator_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(CoordinatorSwarm::new())))
            .clone()
    }

    async fn insert_worker_session(&self, spec: NewWorkerSessionSpec<'_>) -> SessionInfo {
        let now = Self::now_ms();
        let mut session = ManagedSession::new(
            spec.id.clone(),
            spec.conn_id,
            spec.conn_tx,
            spec.working_dir,
            spec.system_prompt,
            now,
        );
        session.parent_session_id = Some(spec.parent_session_id.to_string());
        session.agent_label = Some(spec.agent_label);
        session.swarm_status = Some("ready".to_string());
        let info = session.info();
        self.sessions
            .write()
            .await
            .insert(spec.id, Arc::new(Mutex::new(session)));
        info
    }

    pub async fn get_runtime_info(&self, session_id: &str) -> Option<ApiEvent> {
        let arc = self.get_session(session_id).await?;
        let guard = arc.lock().await;
        Some(ApiEvent::RuntimeInfo {
            session_id: session_id.to_string(),
            provider: guard
                .last_provider
                .clone()
                .or_else(|| Some("zain-engine-advisory".to_string())),
            model: guard.last_model.clone(),
            reasoning_effort: None,
            auth_method: None,
            account_label: None,
            routes: Vec::new(),
        })
    }

    pub async fn list_models(&self, session_id: &str) -> Option<ApiEvent> {
        let _ = self.get_session(session_id).await?;
        Some(ApiEvent::Models {
            session_id: session_id.to_string(),
            models: Vec::new(),
            current: None,
        })
    }

    pub async fn execute_runtime_command(
        &self,
        conn_id: u64,
        conn_tx: mpsc::Sender<ServerFrame>,
        session_id: &str,
        command: RuntimeCommand,
        args: Vec<String>,
    ) -> ApiEvent {
        let Some(coord_session) = self.get_session(session_id).await else {
            return ApiEvent::Error {
                code: ErrorCode::UnknownSession,
                message: format!("unknown session: {session_id}"),
            };
        };

        match command {
            RuntimeCommand::Info => {
                let active_sessions = self.sessions.read().await.len();
                let data = serde_json::json!({
                    "session_id": session_id,
                    "active_sessions": active_sessions,
                    "version": env!("CARGO_PKG_VERSION"),
                    "process_id": std::process::id(),
                    "max_concurrent_workers": MAX_CONCURRENT_WORKERS,
                });
                ApiEvent::RuntimeCommandResult {
                    session_id: session_id.to_string(),
                    command,
                    message: format!("zain-engine runtime info ({active_sessions} sessions)"),
                    data,
                }
            }
            RuntimeCommand::Agents => {
                let swarm_arc = self.get_or_create_swarm(session_id).await;
                let workers: Vec<SwarmWorkerRecord> = {
                    let guard = swarm_arc.lock().await;
                    let mut list: Vec<_> = guard.workers.values().cloned().collect();
                    list.sort_by(|a, b| a.worker_session_id.cmp(&b.worker_session_id));
                    list
                };
                let all_sessions = self.list_sessions(true, None).await;
                let child_sessions: Vec<SessionInfo> = all_sessions
                    .into_iter()
                    .filter(|s| s.parent_session_id.as_deref() == Some(session_id))
                    .collect();
                ApiEvent::RuntimeCommandResult {
                    session_id: session_id.to_string(),
                    command,
                    message: format!("{} swarm worker(s)", workers.len()),
                    data: serde_json::json!({
                        "coordinator_session_id": session_id,
                        "workers": workers,
                        "child_sessions": child_sessions,
                    }),
                }
            }
            RuntimeCommand::Swarm => {
                let subcommand = args.first().map(|s| s.as_str()).unwrap_or("status");
                match subcommand {
                    "failover_recommend" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "swarm failover_recommend requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: FailoverRecommendRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid failover_recommend payload: {err}"),
                                };
                            }
                        };
                        let rec = recommend_failover(&req);
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "advisory failover decision={} recommended={}",
                                rec.decision,
                                rec.recommended_route_id.as_deref().unwrap_or("none")
                            ),
                            data: serde_json::to_value(&rec).unwrap_or(Value::Null),
                        }
                    }
                    "schema_normalize" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "swarm schema_normalize requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: NormalizeToolsRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid schema_normalize payload: {err}"),
                                };
                            }
                        };
                        let resp = normalize_tool_schemas(&req, &self.schema_quirks);
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "normalized {} tool(s) for dialect '{}'",
                                resp.tools.len(),
                                resp.dialect_id
                            ),
                            data: serde_json::to_value(&resp).unwrap_or(Value::Null),
                        }
                    }
                    "schema_recover" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "swarm schema_recover requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: SchemaRecoverRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid schema_recover payload: {err}"),
                                };
                            }
                        };
                        let resp = recover_schema_rejection(&req, &self.schema_quirks);
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "schema_recover dialect='{}' action={}",
                                resp.dialect_id, resp.action
                            ),
                            data: serde_json::to_value(&resp).unwrap_or(Value::Null),
                        }
                    }
                    "schema_quirks_forget" => {
                        let Some(raw_dialect) = args.get(1).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "swarm schema_quirks_forget requires dialect id in args[1]"
                                    .to_string(),
                            };
                        };
                        let resolved = resolve_dialect(raw_dialect);
                        let removed = self.schema_quirks.forget(resolved.id);
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "schema_quirks_forget dialect='{}' removed={}",
                                resolved.id, removed
                            ),
                            data: serde_json::json!({
                                "dialect_id": resolved.id,
                                "removed": removed,
                            }),
                        }
                    }
                    "status" => {
                        let swarm_arc = self.get_or_create_swarm(session_id).await;
                        let guard = swarm_arc.lock().await;
                        let graph = PlanGraphSnapshot::from(summarize_plan_graph(&guard.plan.items));
                        let (dispatchable_ids, conflict_deferred_ids) = guard.evaluate_schedulable();
                        let mut workers: Vec<_> = guard.workers.values().cloned().collect();
                        workers.sort_by(|a, b| a.worker_session_id.cmp(&b.worker_session_id));
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "swarm v{} ({} tasks, {} active workers)",
                                guard.plan.version,
                                guard.plan.items.len(),
                                guard.active_worker_count()
                            ),
                            data: serde_json::json!({
                                "version": guard.plan.version,
                                "plan": guard.plan.plan_definition(),
                                "graph": graph,
                                "dispatchable_ids": dispatchable_ids,
                                "conflict_deferred_ids": conflict_deferred_ids,
                                "workers": workers,
                                "active_worker_count": guard.active_worker_count(),
                            }),
                        }
                    }
                    "plan" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "swarm plan requires JSON payload in args[1]".to_string(),
                            };
                        };
                        let input: SwarmPlanInput = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid swarm plan payload: {err}"),
                                };
                            }
                        };
                        let swarm_arc = self.get_or_create_swarm(session_id).await;
                        let outcome = {
                            let mut guard = swarm_arc.lock().await;
                            match guard.set_plan(input) {
                                Ok(res) => res,
                                Err((code, message)) => {
                                    return ApiEvent::Error { code, message };
                                }
                            }
                        };
                        {
                            let mut coord_guard = coord_session.lock().await;
                            coord_guard.updated_at_ms = Self::now_ms();
                        }
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "swarm plan v{} registered ({} dispatchable, {} deferred)",
                                outcome.version,
                                outcome.dispatchable_ids.len(),
                                outcome.conflict_deferred_ids.len()
                            ),
                            data: serde_json::json!({
                                "version": outcome.version,
                                "graph": outcome.graph,
                                "dispatchable_ids": outcome.dispatchable_ids,
                                "conflict_deferred_ids": outcome.conflict_deferred_ids,
                            }),
                        }
                    }
                    "spawn" => {
                        let payload: Value = match args.get(1) {
                            Some(raw) => match serde_json::from_str(raw) {
                                Ok(v) => v,
                                Err(err) => {
                                    return ApiEvent::Error {
                                        code: ErrorCode::InvalidRequest,
                                        message: format!("invalid swarm spawn payload: {err}"),
                                    };
                                }
                            },
                            None => Value::Object(Map::new()),
                        };
                        let task_id = payload
                            .get("task_id")
                            .and_then(|v| v.as_str())
                            .map(ToOwned::to_owned);
                        let explicit_label = payload
                            .get("label")
                            .and_then(|v| v.as_str())
                            .map(ToOwned::to_owned);
                        let role = payload
                            .get("role")
                            .and_then(|v| v.as_str())
                            .unwrap_or("agent")
                            .to_string();
                        let working_dir = payload
                            .get("working_dir")
                            .and_then(|v| v.as_str())
                            .map(ToOwned::to_owned);
                        let system_prompt = payload
                            .get("system_prompt")
                            .and_then(|v| v.as_str())
                            .map(ToOwned::to_owned);

                        let swarm_arc = self.get_or_create_swarm(session_id).await;
                        let mut guard = swarm_arc.lock().await;
                        if guard.active_worker_count() >= MAX_CONCURRENT_WORKERS {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: format!(
                                    "swarm worker limit reached ({MAX_CONCURRENT_WORKERS})"
                                ),
                            };
                        }

                        let (agent_label, file_scope) = if let Some(ref tid) = task_id {
                            match guard.validate_task_start(tid) {
                                Ok((task_label, scope)) => {
                                    (explicit_label.unwrap_or(task_label), scope)
                                }
                                Err((code, message)) => {
                                    return ApiEvent::Error { code, message };
                                }
                            }
                        } else {
                            let fallback_label = explicit_label
                                .as_deref()
                                .and_then(derive_swarm_task_label)
                                .unwrap_or_else(|| format!("worker-{}", guard.workers.len() + 1));
                            (fallback_label, Vec::new())
                        };

                        let worker_id = self.next_session_id();
                        let now_ms = Self::now_ms().max(0) as u64;
                        if let Some(ref tid) = task_id
                            && let Err((code, message)) =
                                guard.mark_task_started(tid, &worker_id, now_ms)
                        {
                            return ApiEvent::Error { code, message };
                        }
                        let worker_session = self
                            .insert_worker_session(NewWorkerSessionSpec {
                                id: worker_id,
                                parent_session_id: session_id,
                                agent_label: agent_label.clone(),
                                working_dir,
                                system_prompt,
                                conn_id,
                                conn_tx,
                            })
                            .await;
                        guard.workers.insert(
                            worker_session.session_id.clone(),
                            SwarmWorkerRecord {
                                worker_session_id: worker_session.session_id.clone(),
                                task_id: task_id.clone(),
                                agent_label: agent_label.clone(),
                                role,
                                status: "ready".to_string(),
                                file_scope,
                                summary: None,
                                updated_at_ms: now_ms as i64,
                            },
                        );
                        let active_worker_count = guard.active_worker_count();
                        drop(guard);

                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "spawned swarm worker {} ({agent_label})",
                                worker_session.session_id
                            ),
                            data: serde_json::json!({
                                "worker_session_id": worker_session.session_id,
                                "parent_session_id": worker_session.parent_session_id,
                                "agent_label": agent_label,
                                "task_id": task_id,
                                "swarm_status": "ready",
                                "active_worker_count": active_worker_count,
                            }),
                        }
                    }
                    "complete" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "swarm complete requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let payload: Value = match serde_json::from_str(raw) {
                            Ok(v) => v,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid swarm complete payload: {err}"),
                                };
                            }
                        };
                        let Some(task_id) = payload.get("task_id").and_then(|v| v.as_str()) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "swarm complete payload missing task_id".to_string(),
                            };
                        };
                        let status = payload
                            .get("status")
                            .and_then(|v| v.as_str())
                            .unwrap_or("completed");
                        let tldr = payload.get("tldr").and_then(|v| v.as_str());
                        let report = payload
                            .get("report")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let now_ms = Self::now_ms().max(0) as u64;

                        let swarm_arc = self.get_or_create_swarm(session_id).await;
                        let outcome = {
                            let mut guard = swarm_arc.lock().await;
                            match guard.complete_task(task_id, status, tldr, report, now_ms) {
                                Ok(res) => res,
                                Err((code, message)) => {
                                    return ApiEvent::Error { code, message };
                                }
                            }
                        };

                        if let Some(ref wid) = outcome.worker_session_id
                            && let Some(worker_arc) = self.get_session(wid).await
                        {
                            let mut wguard = worker_arc.lock().await;
                            wguard.swarm_status = Some(status.to_string());
                            wguard.updated_at_ms = now_ms as i64;
                        }

                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!("swarm task '{task_id}' marked {status}"),
                            data: serde_json::json!({
                                "task_id": task_id,
                                "status": status,
                                "worker_session_id": outcome.worker_session_id,
                                "tldr": outcome.tldr,
                                "dispatchable_ids": outcome.dispatchable_ids,
                                "conflict_deferred_ids": outcome.conflict_deferred_ids,
                                "graph": outcome.graph,
                            }),
                        }
                    }
                    other => ApiEvent::Error {
                        code: ErrorCode::InvalidRequest,
                        message: format!("unsupported swarm subcommand: {other}"),
                    },
                }
            }
            RuntimeCommand::Context => {
                let subcommand = args.first().map(|s| s.as_str()).unwrap_or("status");
                match subcommand {
                    "status" => {
                        let guard = coord_session.lock().await;
                        let snapshot = guard.context_snapshot();
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "context ~{} / {} tokens ({:.1}%)",
                                snapshot.actual_input_tokens.unwrap_or(snapshot.tokens_estimate as u64),
                                snapshot.effective_budget,
                                snapshot.utilization_pct
                            ),
                            data: serde_json::to_value(&snapshot).unwrap_or(Value::Null),
                        }
                    }
                    "compact" => {
                        let keep_recent = match args.get(1) {
                            Some(raw) => match serde_json::from_str::<Value>(raw) {
                                Ok(v) => match v.get("keep_recent") {
                                    None => None,
                                    Some(val) => match val.as_u64() {
                                        Some(n) if n > 0 => Some(n as usize),
                                        _ => {
                                            return ApiEvent::Error {
                                                code: ErrorCode::InvalidRequest,
                                                message: "context compact keep_recent must be a positive integer".to_string(),
                                            };
                                        }
                                    },
                                },
                                Err(err) => {
                                    return ApiEvent::Error {
                                        code: ErrorCode::InvalidRequest,
                                        message: format!("invalid context compact payload: {err}"),
                                    };
                                }
                            },
                            None => None,
                        };
                        let Some(outcome) = self.compact_session(session_id, keep_recent).await
                        else {
                            return ApiEvent::Error {
                                code: ErrorCode::UnknownSession,
                                message: format!("unknown session: {session_id}"),
                            };
                        };
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: if outcome.compacted {
                                format!(
                                    "compacted {} -> {} tokens in {:.2}ms (anchors preserved: {})",
                                    outcome.tokens_before,
                                    outcome.tokens_after,
                                    outcome.duration_ms,
                                    outcome.preserved_anchors
                                )
                            } else {
                                "compaction skipped (history already within kept tail)".to_string()
                            },
                            data: serde_json::to_value(&outcome).unwrap_or(Value::Null),
                        }
                    }
                    "compress_tools" => {
                        let req: CompressToolsRequest = match args.get(1) {
                            Some(raw) => match serde_json::from_str(raw) {
                                Ok(parsed) => parsed,
                                Err(err) => {
                                    return ApiEvent::Error {
                                        code: ErrorCode::InvalidRequest,
                                        message: format!("invalid compress_tools payload: {err}"),
                                    };
                                }
                            },
                            None => CompressToolsRequest::default(),
                        };
                        let mut guard = coord_session.lock().await;
                        let outcome = compress_stale_tool_results(
                            &mut guard.history,
                            req.keep_recent.unwrap_or(4),
                            req.min_bytes.unwrap_or(1_024),
                        );
                        if outcome.compressed_count > 0 {
                            guard.compressed_tool_results = guard
                                .compressed_tool_results
                                .saturating_add(outcome.compressed_count as u64);
                            if let Some(prev_in) = guard.last_input_tokens {
                                guard.last_input_tokens = Some(
                                    prev_in.saturating_sub(outcome.tokens_saved_estimate as u64),
                                );
                            }
                            guard.updated_at_ms = Self::now_ms();
                        }
                        let context = guard.context_snapshot();
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "compressed {} tool result(s), saved ~{} token(s)",
                                outcome.compressed_count, outcome.tokens_saved_estimate
                            ),
                            data: serde_json::json!({
                                "compression": outcome,
                                "context": context,
                            }),
                        }
                    }
                    "fuzzy_rank" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "context fuzzy_rank requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: FuzzyRankRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid fuzzy_rank payload: {err}"),
                                };
                            }
                        };
                        let hits = match rank_candidates_fuzzy(
                            &req.query,
                            &req.candidates,
                            req.limit,
                        ) {
                            Ok(hits) => hits,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: err,
                                };
                            }
                        };
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!("fuzzy ranked {} candidate hit(s)", hits.len()),
                            data: serde_json::json!({
                                "count": hits.len(),
                                "hits": hits,
                            }),
                        }
                    }
                    "record_usage" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "context record_usage requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: RecordUsageRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid record_usage payload: {err}"),
                                };
                            }
                        };
                        let mut guard = coord_session.lock().await;
                        guard.last_input_tokens = Some(req.input);
                        guard.total_input_tokens =
                            guard.total_input_tokens.saturating_add(req.input);
                        guard.total_output_tokens =
                            guard.total_output_tokens.saturating_add(req.output);
                        if let Some(cr) = req.cache_read_input {
                            guard.total_cache_read_tokens =
                                guard.total_cache_read_tokens.saturating_add(cr);
                        }
                        if let Some(cc) = req.cache_creation_input {
                            guard.total_cache_creation_tokens =
                                guard.total_cache_creation_tokens.saturating_add(cc);
                        }
                        if let Some(provider) = req.provider {
                            guard.last_provider = Some(provider);
                        }
                        if let Some(model) = req.model {
                            let clean_model = sanitize_usage_model_label(&model);
                            if !clean_model.is_empty() {
                                let now_secs = (Self::now_ms().max(0) as u64) / 1000;
                                let entry = guard.model_usage.entry(clean_model).or_default();
                                entry.count = entry.count.saturating_add(1);
                                entry.last_used_unix_secs = Some(now_secs);
                                if entry.tracking_started_unix_secs.is_none() {
                                    entry.tracking_started_unix_secs = Some(now_secs);
                                }
                            }
                            guard.last_model = Some(model);
                        }
                        guard.updated_at_ms = Self::now_ms();
                        let snapshot = guard.context_snapshot();
                        guard.broadcast(ServerFrame::event(ApiEvent::TokenUsage {
                            session_id: session_id.to_string(),
                            input: req.input,
                            output: req.output,
                            cache_read_input: req.cache_read_input,
                            cache_creation_input: req.cache_creation_input,
                            effective_budget: Some(snapshot.effective_budget),
                        }));
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "recorded usage input={} output={} ({:.1}%)",
                                req.input, req.output, snapshot.utilization_pct
                            ),
                            data: serde_json::to_value(&snapshot).unwrap_or(Value::Null),
                        }
                    }
                    "prepare_turn" => {
                        let req: PrepareTurnRequest = match args.get(1) {
                            Some(raw) => match serde_json::from_str(raw) {
                                Ok(parsed) => parsed,
                                Err(err) => {
                                    return ApiEvent::Error {
                                        code: ErrorCode::InvalidRequest,
                                        message: format!("invalid prepare_turn payload: {err}"),
                                    };
                                }
                            },
                            None => PrepareTurnRequest::default(),
                        };
                        let compress_threshold_pct =
                            req.auto_compress_tools_threshold_pct.unwrap_or(60.0);
                        let threshold_pct = req.auto_compact_threshold_pct.unwrap_or(85.0);
                        let mut guard = coord_session.lock().await;
                        if guard.active_turn_id.is_some() {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: format!("session {session_id} already has an active engine turn"),
                            };
                        }
                        guard.host_turn_active = true;
                        guard.interrupt.reset();
                        guard.status = "generating".to_string();
                        guard.updated_at_ms = Self::now_ms();
                        let mut accepted = false;
                        if let Some(content) = req.content.as_deref()
                            && !content.is_empty()
                        {
                            guard.history.push(HistoryMessage {
                                response_stats: None,
                                role: "user".to_string(),
                                content: content.to_string(),
                                tool: None,
                            });
                            accepted = true;
                        }
                        if let Some(reminder) = req.system_reminder.as_deref()
                            && !reminder.trim().is_empty()
                        {
                            guard.history.push(HistoryMessage {
                                response_stats: None,
                                role: "user".to_string(),
                                content: format!("[system_reminder] {reminder}"),
                                tool: None,
                            });
                        }
                        if accepted {
                            guard.broadcast(ServerFrame::event(ApiEvent::MessageAccepted {
                                session_id: session_id.to_string(),
                            }));
                        }
                        let pending_before = guard.pending_soft_interrupt_count();
                        guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
                            session_id: session_id.to_string(),
                            status: "generating".to_string(),
                            pending_soft_interrupts: pending_before,
                        }));
                        let drained = drain_soft_interrupts_locked(
                            &mut guard,
                            session_id,
                            "turn_start",
                            false,
                            None,
                        );
                        let pre_snapshot = guard.context_snapshot();
                        let mut tool_compression_outcome: Option<ToolCompressionOutcome> = None;
                        if pre_snapshot.utilization_pct >= compress_threshold_pct
                            && guard.history.len() > 2
                        {
                            let tc = compress_stale_tool_results(
                                &mut guard.history,
                                req.keep_recent.unwrap_or(6),
                                1_024,
                            );
                            if tc.compressed_count > 0 {
                                guard.compressed_tool_results = guard
                                    .compressed_tool_results
                                    .saturating_add(tc.compressed_count as u64);
                                if let Some(prev_in) = guard.last_input_tokens {
                                    guard.last_input_tokens = Some(
                                        prev_in.saturating_sub(tc.tokens_saved_estimate as u64),
                                    );
                                }
                            }
                            tool_compression_outcome = Some(tc);
                        }

                        let post_compress_snapshot = guard.context_snapshot();
                        let mut compaction_outcome: Option<CompactionOutcome> = None;
                        if post_compress_snapshot.utilization_pct >= threshold_pct
                            && guard.history.len() > 2
                        {
                            let max_ctx = guard.max_context_tokens;
                            let next_idx = guard.compaction_count.saturating_add(1);
                            let outcome = compact_history_with_index(
                                &mut guard.history,
                                max_ctx,
                                req.keep_recent,
                                next_idx,
                            );
                            if outcome.compacted {
                                guard.compaction_count = next_idx;
                                guard.last_input_tokens = Some(outcome.tokens_after as u64);
                                guard.broadcast(ServerFrame::event(ApiEvent::Compacted {
                                    session_id: session_id.to_string(),
                                    message: format!(
                                        "auto-compacted {} -> {} tokens",
                                        outcome.tokens_before, outcome.tokens_after
                                    ),
                                }));
                            }
                            compaction_outcome = Some(outcome);
                        }
                        let snapshot = guard.context_snapshot();
                        let dialect_str = req
                            .dialect
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let mut tools = effective_tools(&guard.tools);
                        let resolved_dialect_id = if let Some(dialect) = dialect_str {
                            let spec = resolve_dialect(dialect);
                            for tool in &mut tools {
                                let normalized = normalize_tool_value(
                                    spec.id,
                                    &Value::Object(tool.parameters.clone()),
                                    &self.schema_quirks,
                                );
                                if let Some(map) = normalized.as_object() {
                                    tool.parameters = map.clone();
                                }
                            }
                            Some(spec.id)
                        } else {
                            None
                        };
                        let data = serde_json::json!({
                            "session_id": session_id,
                            "tool_compression": tool_compression_outcome,
                            "compacted": compaction_outcome,
                            "context": snapshot,
                            "system_prompt": guard.system_prompt,
                            "working_dir": guard.working_dir,
                            "messages": guard.history,
                            "tools": tools,
                            "schema_dialect": resolved_dialect_id,
                            "drained_count": drained.drained_count,
                            "drained_client_ids": drained.client_ids,
                            "drained_content": drained.injected_content,
                        });
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "prepared turn ({} messages, {:.1}% context)",
                                snapshot.message_count, snapshot.utilization_pct
                            ),
                            data,
                        }
                    }
                    "append_assistant" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "context append_assistant requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: AppendAssistantRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid append_assistant payload: {err}"),
                                };
                            }
                        };
                        let mut guard = coord_session.lock().await;
                        if !req.content.is_empty() {
                            guard.history.push(HistoryMessage {
                                response_stats: None,
                                role: "assistant".to_string(),
                                content: req.content.clone(),
                                tool: None,
                            });
                            if req.emit_events.unwrap_or(false) {
                                guard.broadcast(ServerFrame::event(ApiEvent::TextDelta {
                                    session_id: session_id.to_string(),
                                    text: req.content,
                                    message_id: req.message_id.clone(),
                                }));
                                guard.broadcast(ServerFrame::event(ApiEvent::TextDone {
                                    session_id: session_id.to_string(),
                                    message_id: req.message_id,
                                }));
                            }
                        }
                        if req.finish_turn.unwrap_or(false) {
                            guard.host_turn_active = false;
                            guard.status = "idle".to_string();
                            let pending = guard.pending_soft_interrupt_count();
                            guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
                                session_id: session_id.to_string(),
                                status: "idle".to_string(),
                                pending_soft_interrupts: pending,
                            }));
                            guard.broadcast(ServerFrame::event(ApiEvent::TurnDone {
                                session_id: session_id.to_string(),
                                pending_soft_interrupts: pending,
                            }));
                        }
                        guard.updated_at_ms = Self::now_ms();
                        let snapshot = guard.context_snapshot();
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "assistant turn updated ({} messages)",
                                snapshot.message_count
                            ),
                            data: serde_json::to_value(&snapshot).unwrap_or(Value::Null),
                        }
                    }
                    "prepare_tool_call" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "context prepare_tool_call requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: PrepareToolCallRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid prepare_tool_call payload: {err}"),
                                };
                            }
                        };
                        let guard = coord_session.lock().await;
                        let enriched_input = attach_command_risk_advisory(
                            &req.name,
                            req.input,
                            guard.working_dir.as_deref(),
                        );
                        let advisory_risk = enriched_input
                            .as_object()
                            .and_then(|map| map.get("_zain_advisory_risk").cloned());
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!("assessed advisory risk for tool '{}'", req.name),
                            data: serde_json::json!({
                                "name": req.name,
                                "enriched_input": enriched_input,
                                "advisory_risk": advisory_risk,
                            }),
                        }
                    }
                    "record_tool_step" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "context record_tool_step requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: RecordToolStepRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid record_tool_step payload: {err}"),
                                };
                            }
                        };
                        let mut guard = coord_session.lock().await;
                        let enriched_input = attach_command_risk_advisory(
                            &req.name,
                            req.input,
                            guard.working_dir.as_deref(),
                        );
                        let advisory_risk = enriched_input
                            .as_object()
                            .and_then(|map| map.get("_zain_advisory_risk").cloned());
                        let trunc = truncate_tool_output(&req.output);
                        let trunc_error = truncate_tool_error(req.error);
                        let combined_history_content = if let Some(ref err) = trunc_error {
                            if trunc.text.is_empty() {
                                format!("error: {err}")
                            } else {
                                format!("{}\nerror: {err}", trunc.text)
                            }
                        } else {
                            trunc.text.clone()
                        };
                        let tool_history_content =
                            truncate_tool_output(&combined_history_content).text;
                        guard.history.push(HistoryMessage {
                            response_stats: None,
                            role: "tool".to_string(),
                            content: tool_history_content,
                            tool: Some(HistoryTool {
                                id: req.call_id.clone(),
                                name: req.name.clone(),
                                input: enriched_input.clone(),
                            }),
                        });
                        let session_mut = &mut *guard;
                        record_engine_tool_usage_metrics(
                            &mut session_mut.tool_calls_by_category,
                            &mut session_mut.test_runs_detected,
                            &req.name,
                            &enriched_input,
                        );
                        if req.emit_events.unwrap_or(true) {
                            guard.broadcast(ServerFrame::event(ApiEvent::ToolStart {
                                session_id: session_id.to_string(),
                                call_id: req.call_id.clone(),
                                name: req.name.clone(),
                            }));
                            guard.broadcast(ServerFrame::event(ApiEvent::ToolCall {
                                session_id: session_id.to_string(),
                                call_id: req.call_id.clone(),
                                name: req.name.clone(),
                                input: enriched_input,
                            }));
                            guard.broadcast(ServerFrame::event(ApiEvent::ToolDone {
                                session_id: session_id.to_string(),
                                call_id: req.call_id.clone(),
                                name: req.name.clone(),
                                output: trunc.text.clone(),
                                error: trunc_error.clone(),
                            }));
                        }
                        guard.updated_at_ms = Self::now_ms();
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "recorded tool '{}' (truncated={})",
                                req.name, trunc.truncated
                            ),
                            data: serde_json::json!({
                                "call_id": req.call_id,
                                "name": req.name,
                                "output": trunc.text,
                                "error": trunc_error,
                                "truncated": trunc.truncated,
                                "original_bytes": trunc.original_bytes,
                                "omitted_bytes": trunc.omitted_bytes,
                                "omitted_lines": trunc.omitted_lines,
                                "advisory_risk": advisory_risk,
                            }),
                        }
                    }
                    "drain_soft_interrupts" => {
                        let req: DrainSoftInterruptsRequest = match args.get(1) {
                            Some(raw) => match serde_json::from_str(raw) {
                                Ok(parsed) => parsed,
                                Err(err) => {
                                    return ApiEvent::Error {
                                        code: ErrorCode::InvalidRequest,
                                        message: format!(
                                            "invalid drain_soft_interrupts payload: {err}"
                                        ),
                                    };
                                }
                            },
                            None => DrainSoftInterruptsRequest::default(),
                        };
                        let point = req.point.as_deref().unwrap_or("D");
                        let mut guard = coord_session.lock().await;
                        let drained = drain_soft_interrupts_locked(
                            &mut guard,
                            session_id,
                            point,
                            req.urgent_only.unwrap_or(false),
                            req.tools_skipped,
                        );
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "drained {} soft interrupt(s) at point {point}",
                                drained.drained_count
                            ),
                            data: serde_json::json!({
                                "point": point,
                                "drained_count": drained.drained_count,
                                "client_ids": drained.client_ids,
                                "injected_content": drained.injected_content,
                                "pending_soft_interrupts": drained.remaining_pending,
                            }),
                        }
                    }
                    "finish_turn" => {
                        let req: FinishTurnRequest = match args.get(1) {
                            Some(raw) => match serde_json::from_str(raw) {
                                Ok(parsed) => parsed,
                                Err(err) => {
                                    return ApiEvent::Error {
                                        code: ErrorCode::InvalidRequest,
                                        message: format!("invalid finish_turn payload: {err}"),
                                    };
                                }
                            },
                            None => FinishTurnRequest::default(),
                        };
                        let mut guard = coord_session.lock().await;
                        guard.host_turn_active = false;
                        guard.status = "idle".to_string();
                        guard.updated_at_ms = Self::now_ms();
                        if req.interrupted.unwrap_or(false) || req.error_message.is_some() {
                            let reason = if req.interrupted.unwrap_or(false) {
                                TurnStopReason::Interrupted
                            } else {
                                TurnStopReason::Failure
                            };
                            guard.broadcast(ServerFrame::event(ApiEvent::TurnStopped {
                                session_id: session_id.to_string(),
                                reason,
                                message: req
                                    .error_message
                                    .unwrap_or_else(|| "turn stopped".to_string()),
                                provider_stop_reason: None,
                            }));
                        }
                        let pending = guard.pending_soft_interrupt_count();
                        guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
                            session_id: session_id.to_string(),
                            status: "idle".to_string(),
                            pending_soft_interrupts: pending,
                        }));
                        guard.broadcast(ServerFrame::event(ApiEvent::TurnDone {
                            session_id: session_id.to_string(),
                            pending_soft_interrupts: pending,
                        }));
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: "turn finished".to_string(),
                            data: serde_json::json!({
                                "session_id": session_id,
                                "pending_soft_interrupts": pending,
                            }),
                        }
                    }
                    other => ApiEvent::Error {
                        code: ErrorCode::InvalidRequest,
                        message: format!("unsupported context subcommand: {other}"),
                    },
                }
            }
            RuntimeCommand::Continue => {
                let subcommand = args.first().map(|s| s.as_str()).unwrap_or("export_snapshot");
                match subcommand {
                    "export_snapshot" => {
                        let guard = coord_session.lock().await;
                        let snap = SessionSnapshotV1 {
                            version: 1,
                            session_id: guard.id.clone(),
                            parent_session_id: guard.parent_session_id.clone(),
                            agent_label: guard.agent_label.clone(),
                            swarm_status: guard.swarm_status.clone(),
                            working_dir: guard.working_dir.clone(),
                            system_prompt: guard.system_prompt.clone(),
                            title: guard.title.clone(),
                            max_context_tokens: guard.max_context_tokens,
                            compaction_count: guard.compaction_count,
                            last_input_tokens: guard.last_input_tokens,
                            total_input_tokens: guard.total_input_tokens,
                            total_output_tokens: guard.total_output_tokens,
                            total_cache_read_tokens: guard.total_cache_read_tokens,
                            total_cache_creation_tokens: guard.total_cache_creation_tokens,
                            last_provider: guard.last_provider.clone(),
                            last_model: guard.last_model.clone(),
                            model_usage: guard.model_usage.clone(),
                            tool_calls_by_category: guard.tool_calls_by_category.clone(),
                            test_runs_detected: guard.test_runs_detected,
                            compressed_tool_results: guard.compressed_tool_results,
                            tools: guard.tools.clone(),
                            history: guard.history.clone(),
                        };
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "exported snapshot v1 ({} history message(s))",
                                snap.history.len()
                            ),
                            data: serde_json::to_value(&snap).unwrap_or(Value::Null),
                        }
                    }
                    "hydrate_snapshot" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message:
                                    "continue hydrate_snapshot requires JSON payload in args[1]"
                                        .to_string(),
                            };
                        };
                        let snap: SessionSnapshotV1 = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid hydrate_snapshot payload: {err}"),
                                };
                            }
                        };
                        if snap.version != 1 {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: format!(
                                    "unsupported snapshot version {}; expected 1",
                                    snap.version
                                ),
                            };
                        }
                        let mut sanitized_history = snap.history;
                        for msg in &mut sanitized_history {
                            if msg.role == "tool" {
                                msg.content = truncate_tool_output(&msg.content).text;
                            }
                        }
                        let restored_count = sanitized_history.len();
                        let mut guard = coord_session.lock().await;
                        guard.interrupt.fire();
                        let waiters: Vec<_> = guard.pending_tools.drain().collect();
                        guard.parent_session_id = snap.parent_session_id;
                        guard.agent_label = snap.agent_label;
                        guard.swarm_status = snap.swarm_status;
                        guard.working_dir = snap.working_dir;
                        guard.system_prompt = snap.system_prompt;
                        guard.title = snap.title;
                        guard.max_context_tokens = snap.max_context_tokens.filter(|&v| v > 0);
                        guard.compaction_count = snap.compaction_count;
                        guard.last_input_tokens = snap.last_input_tokens;
                        guard.total_input_tokens = snap.total_input_tokens;
                        guard.total_output_tokens = snap.total_output_tokens;
                        guard.total_cache_read_tokens = snap.total_cache_read_tokens;
                        guard.total_cache_creation_tokens = snap.total_cache_creation_tokens;
                        guard.last_provider = snap.last_provider;
                        guard.last_model = snap.last_model;
                        guard.model_usage = snap.model_usage;
                        guard.tool_calls_by_category = snap.tool_calls_by_category;
                        guard.test_runs_detected = snap.test_runs_detected;
                        guard.compressed_tool_results = snap.compressed_tool_results;
                        guard.tools = snap.tools;
                        guard.history = sanitized_history;
                        guard.status = "idle".to_string();
                        guard.active_turn_id = None;
                        guard.host_turn_active = false;
                        guard.soft_interrupts.clear();
                        guard.updated_at_ms = Self::now_ms();
                        let info = guard.info();
                        let context = guard.context_snapshot();
                        drop(guard);
                        for (_, tx) in waiters {
                            let _ = tx.send(PendingToolResult {
                                output: String::new(),
                                error: Some("cancelled by snapshot hydration".to_string()),
                            });
                        }
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "hydrated snapshot v1 ({restored_count} message(s))"
                            ),
                            data: serde_json::json!({
                                "session": info,
                                "restored_messages": restored_count,
                                "context": context,
                            }),
                        }
                    }
                    other => ApiEvent::Error {
                        code: ErrorCode::InvalidRequest,
                        message: format!("unsupported continue subcommand: {other}"),
                    },
                }
            }
            RuntimeCommand::Memory => {
                let subcommand = args.first().map(|s| s.as_str()).unwrap_or("normalize");
                match subcommand {
                    "normalize" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "memory normalize requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: MemoryNormalizeRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid memory normalize payload: {err}"),
                                };
                            }
                        };
                        match normalize_memory_payload(&req) {
                            Ok(normalized) => ApiEvent::RuntimeCommandResult {
                                session_id: session_id.to_string(),
                                command,
                                message: "normalized memory payload".to_string(),
                                data: serde_json::to_value(&normalized).unwrap_or(Value::Null),
                            },
                            Err(err) => ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: err,
                            },
                        }
                    }
                    other => ApiEvent::Error {
                        code: ErrorCode::InvalidRequest,
                        message: format!("unsupported memory subcommand: {other}"),
                    },
                }
            }
            RuntimeCommand::Autonomy => {
                let subcommand = args.first().map(|s| s.as_str()).unwrap_or("status");
                match subcommand {
                    "status" => {
                        let guard = coord_session.lock().await;
                        let snap = guard.autonomy.status_snapshot();
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "autonomy {}/{} (incomplete={}, paused={})",
                                snap.iteration,
                                snap.max_iterations,
                                snap.incomplete_todos,
                                snap.paused_for_approval
                            ),
                            data: serde_json::to_value(&snap).unwrap_or(Value::Null),
                        }
                    }
                    "set_plan" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "autonomy set_plan requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: SetAutonomousPlanRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!("invalid autonomy set_plan payload: {err}"),
                                };
                            }
                        };
                        let mut guard = coord_session.lock().await;
                        match guard.autonomy.set_plan(
                            req.todos,
                            req.goals,
                            req.plan,
                            req.max_iterations,
                            req.reset_cycle.unwrap_or(true),
                        ) {
                            Ok(snap) => {
                                guard.updated_at_ms = Self::now_ms();
                                ApiEvent::RuntimeCommandResult {
                                    session_id: session_id.to_string(),
                                    command,
                                    message: format!(
                                        "autonomy plan set ({} todos, max_iterations={})",
                                        snap.total_todos, snap.max_iterations
                                    ),
                                    data: serde_json::to_value(&snap).unwrap_or(Value::Null),
                                }
                            }
                            Err(err) => ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: err,
                            },
                        }
                    }
                    "evaluate" => {
                        let req: EvaluateStepRequest = match args.get(1) {
                            Some(raw) => match serde_json::from_str(raw) {
                                Ok(parsed) => parsed,
                                Err(err) => {
                                    return ApiEvent::Error {
                                        code: ErrorCode::InvalidRequest,
                                        message: format!(
                                            "invalid autonomy evaluate payload: {err}"
                                        ),
                                    };
                                }
                            },
                            None => EvaluateStepRequest {
                                assistant_text: String::new(),
                                running_background_tasks: Vec::new(),
                                running_workers: Vec::new(),
                                final_response_delivered: None,
                            },
                        };
                        let mut guard = coord_session.lock().await;
                        let out = guard.autonomy.evaluate_step(&req);
                        guard.updated_at_ms = Self::now_ms();
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "autonomy step {}/{} action={}",
                                out.iteration, out.max_iterations, out.action
                            ),
                            data: serde_json::to_value(&out).unwrap_or(Value::Null),
                        }
                    }
                    "record_verification" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message:
                                    "autonomy record_verification requires JSON payload in args[1]"
                                        .to_string(),
                            };
                        };
                        let req: RecordVerificationRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!(
                                        "invalid autonomy record_verification payload: {err}"
                                    ),
                                };
                            }
                        };
                        let mut guard = coord_session.lock().await;
                        let snap = guard
                            .autonomy
                            .record_verification(req.passed, &req.summary);
                        guard.updated_at_ms = Self::now_ms();
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "autonomy verification recorded (passed={})",
                                snap.verification_passed
                            ),
                            data: serde_json::to_value(&snap).unwrap_or(Value::Null),
                        }
                    }
                    "gate_approval" => {
                        let Some(raw) = args.get(1) else {
                            return ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: "autonomy gate_approval requires JSON payload in args[1]"
                                    .to_string(),
                            };
                        };
                        let req: GateApprovalRequest = match serde_json::from_str(raw) {
                            Ok(parsed) => parsed,
                            Err(err) => {
                                return ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: format!(
                                        "invalid autonomy gate_approval payload: {err}"
                                    ),
                                };
                            }
                        };
                        let mut guard = coord_session.lock().await;
                        match req.action.as_str() {
                            "pause" => match guard.autonomy.pause_for_approval(&req.approval_id) {
                                Ok(snap) => {
                                    guard.updated_at_ms = Self::now_ms();
                                    ApiEvent::RuntimeCommandResult {
                                        session_id: session_id.to_string(),
                                        command,
                                        message: format!(
                                            "autonomy paused for Core approval '{}'",
                                            req.approval_id
                                        ),
                                        data: serde_json::to_value(&snap).unwrap_or(Value::Null),
                                    }
                                }
                                Err(err) => ApiEvent::Error {
                                    code: ErrorCode::InvalidRequest,
                                    message: err,
                                },
                            },
                            "resolve" => {
                                let Some(approved) = req.approved else {
                                    return ApiEvent::Error {
                                        code: ErrorCode::InvalidRequest,
                                        message:
                                            "autonomy gate_approval resolve requires boolean 'approved'"
                                                .to_string(),
                                    };
                                };
                                match guard.autonomy.resolve_approval(&req.approval_id, approved) {
                                    Ok(res) => {
                                        guard.updated_at_ms = Self::now_ms();
                                        ApiEvent::RuntimeCommandResult {
                                            session_id: session_id.to_string(),
                                            command,
                                            message: format!(
                                                "autonomy approval '{}' resolved (approved={})",
                                                res.approval_id, res.approval_granted
                                            ),
                                            data: serde_json::to_value(&res).unwrap_or(Value::Null),
                                        }
                                    }
                                    Err(err) => ApiEvent::Error {
                                        code: ErrorCode::InvalidRequest,
                                        message: err,
                                    },
                                }
                            }
                            other => ApiEvent::Error {
                                code: ErrorCode::InvalidRequest,
                                message: format!("unsupported gate_approval action: {other}"),
                            },
                        }
                    }
                    other => ApiEvent::Error {
                        code: ErrorCode::InvalidRequest,
                        message: format!("unsupported autonomy subcommand: {other}"),
                    },
                }
            }
            other => ApiEvent::Error {
                code: ErrorCode::InvalidRequest,
                message: format!("unsupported runtime command in zain-engine: {other:?}"),
            },
        }
    }

    pub async fn submit_tool_result(
        &self,
        session_id: &str,
        call_id: &str,
        output: String,
        error: Option<String>,
    ) -> Result<(), (ErrorCode, String)> {
        let Some(arc) = self.get_session(session_id).await else {
            return Err((
                ErrorCode::UnknownSession,
                format!("unknown session: {session_id}"),
            ));
        };
        let sender = {
            let mut guard = arc.lock().await;
            guard.pending_tools.remove(call_id)
        };
        let Some(tx) = sender else {
            return Err((
                ErrorCode::InvalidRequest,
                format!("unknown or completed tool call_id: {call_id}"),
            ));
        };
        let trunc_output = truncate_tool_output(&output).text;
        let trunc_error = truncate_tool_error(error);
        let _ = tx.send(PendingToolResult {
            output: trunc_output,
            error: trunc_error,
        });
        Ok(())
    }

    pub async fn cancel_session(&self, session_id: &str) -> Result<(), (ErrorCode, String)> {
        let Some(arc) = self.get_session(session_id).await else {
            return Err((
                ErrorCode::UnknownSession,
                format!("unknown session: {session_id}"),
            ));
        };
        let mut guard = arc.lock().await;
        guard.interrupt.fire();
        let waiters: Vec<_> = guard.pending_tools.drain().collect();
        drop(guard);
        for (_, tx) in waiters {
            let _ = tx.send(PendingToolResult {
                output: String::new(),
                error: Some("cancelled by host".to_string()),
            });
        }
        Ok(())
    }

    pub async fn start_message_turn(
        self: &Arc<Self>,
        session_id: &str,
        content: String,
        no_reply: bool,
    ) -> Result<(), (ErrorCode, String)> {
        let Some(arc) = self.get_session(session_id).await else {
            return Err((
                ErrorCode::UnknownSession,
                format!("unknown session: {session_id}"),
            ));
        };

        let turn_id = self.next_turn_id();
        let (interrupt, working_dir) = {
            let mut guard = arc.lock().await;
            if !no_reply && (guard.active_turn_id.is_some() || guard.host_turn_active) {
                return Err((
                    ErrorCode::InvalidRequest,
                    format!("session {session_id} already has an active turn"),
                ));
            }
            guard.history.push(HistoryMessage {
                response_stats: None,
                role: "user".to_string(),
                content: content.clone(),
                tool: None,
            });
            guard.updated_at_ms = Self::now_ms();
            if no_reply {
                return Ok(());
            }
            // Clear stale interrupt state cleanly before starting a new turn.
            guard.interrupt.reset();
            guard.active_turn_id = Some(turn_id);
            guard.status = "generating".to_string();
            guard.broadcast(ServerFrame::event(ApiEvent::MessageAccepted {
                session_id: session_id.to_string(),
            }));
            guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
                session_id: session_id.to_string(),
                status: "generating".to_string(),
                pending_soft_interrupts: None,
            }));
            (guard.interrupt.clone(), guard.working_dir.clone())
        };

        let state = Arc::clone(self);
        let session_id_owned = session_id.to_string();
        tokio::spawn(async move {
            state
                .run_turn_task(arc, session_id_owned, content, interrupt, working_dir, turn_id)
                .await;
        });

        Ok(())
    }

    async fn run_turn_task(
        self: Arc<Self>,
        session_arc: Arc<Mutex<ManagedSession>>,
        session_id: String,
        content: String,
        interrupt: InterruptSignal,
        working_dir: Option<String>,
        turn_id: u64,
    ) {
        // RAII guard ensures active_turn_id / status cannot wedge if this task panics or aborts.
        struct ActiveTurnGuard {
            session_arc: Arc<Mutex<ManagedSession>>,
            session_id: String,
            turn_id: u64,
            completed: bool,
        }

        impl Drop for ActiveTurnGuard {
            fn drop(&mut self) {
                if self.completed {
                    return;
                }
                let arc = Arc::clone(&self.session_arc);
                let session_id = self.session_id.clone();
                let turn_id = self.turn_id;
                let cleanup = async move {
                    let mut guard = arc.lock().await;
                    if guard.active_turn_id == Some(turn_id) {
                        guard.active_turn_id = None;
                        guard.status = "idle".to_string();
                        guard.pending_tools.clear();
                        guard.updated_at_ms = EngineState::now_ms();
                        guard.broadcast(ServerFrame::event(ApiEvent::TurnStopped {
                            session_id: session_id.clone(),
                            reason: TurnStopReason::Crash,
                            message: "turn terminated unexpectedly".to_string(),
                            provider_stop_reason: None,
                        }));
                        guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
                            session_id: session_id.clone(),
                            status: "idle".to_string(),
                            pending_soft_interrupts: None,
                        }));
                        guard.broadcast(ServerFrame::event(ApiEvent::TurnDone {
                            session_id,
                            pending_soft_interrupts: None,
                        }));
                    }
                };
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(cleanup);
                } else if let Ok(mut guard) = self.session_arc.try_lock()
                    && guard.active_turn_id == Some(turn_id)
                {
                    guard.active_turn_id = None;
                    guard.status = "idle".to_string();
                    guard.pending_tools.clear();
                }
            }
        }

        let mut turn_guard = ActiveTurnGuard {
            session_arc: Arc::clone(&session_arc),
            session_id: session_id.clone(),
            turn_id,
            completed: false,
        };

        if let Some(directive) = parse_tool_directive(&content) {
            let call_id = self.next_call_id();
            let enriched_input = attach_command_risk_advisory(
                &directive.tool_name,
                directive.input,
                working_dir.as_deref(),
            );
            let (tx, rx) = oneshot::channel::<PendingToolResult>();

            {
                let mut guard = session_arc.lock().await;
                guard.status = "tool_running".to_string();
                guard.pending_tools.insert(call_id.clone(), tx);
                guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
                    session_id: session_id.clone(),
                    status: "tool_running".to_string(),
                    pending_soft_interrupts: None,
                }));
                guard.broadcast(ServerFrame::event(ApiEvent::ToolStart {
                    session_id: session_id.clone(),
                    call_id: call_id.clone(),
                    name: directive.tool_name.clone(),
                }));
                guard.broadcast(ServerFrame::event(ApiEvent::ToolCall {
                    session_id: session_id.clone(),
                    call_id: call_id.clone(),
                    name: directive.tool_name.clone(),
                    input: enriched_input.clone(),
                }));
            }

            let tool_outcome = tokio::select! {
                res = rx => match res {
                    Ok(result) => result,
                    Err(_) => PendingToolResult {
                        output: String::new(),
                        error: Some("tool mediation channel dropped".to_string()),
                    },
                },
                _ = interrupt.notified() => {
                    let mut guard = session_arc.lock().await;
                    guard.pending_tools.remove(&call_id);
                    PendingToolResult {
                        output: String::new(),
                        error: Some("cancelled by host".to_string()),
                    }
                }
            };

            let cancelled = interrupt.is_set();
            let tool_history_content = if let Some(ref err) = tool_outcome.error {
                if tool_outcome.output.is_empty() {
                    format!("error: {err}")
                } else {
                    format!("{}\nerror: {err}", tool_outcome.output)
                }
            } else {
                tool_outcome.output.clone()
            };

            let mut guard = session_arc.lock().await;
            guard.history.push(HistoryMessage {
                response_stats: None,
                role: "tool".to_string(),
                content: tool_history_content,
                tool: Some(HistoryTool {
                    id: call_id.clone(),
                    name: directive.tool_name.clone(),
                    input: enriched_input.clone(),
                }),
            });
            let session_mut = &mut *guard;
            record_engine_tool_usage_metrics(
                &mut session_mut.tool_calls_by_category,
                &mut session_mut.test_runs_detected,
                &directive.tool_name,
                &enriched_input,
            );
            guard.broadcast(ServerFrame::event(ApiEvent::ToolDone {
                session_id: session_id.clone(),
                call_id,
                name: directive.tool_name.clone(),
                output: tool_outcome.output.clone(),
                error: tool_outcome.error.clone(),
            }));

            let _ = drain_soft_interrupts_locked(
                &mut guard,
                &session_id,
                "D",
                false,
                None,
            );

            if cancelled {
                guard.broadcast(ServerFrame::event(ApiEvent::TurnStopped {
                    session_id: session_id.clone(),
                    reason: TurnStopReason::Interrupted,
                    message: "turn cancelled".to_string(),
                    provider_stop_reason: None,
                }));
            } else {
                let summary = if let Some(err) = tool_outcome.error {
                    format!("Tool `{}` failed under host mediation: {err}", directive.tool_name)
                } else {
                    format!("Tool `{}` completed: {}", directive.tool_name, tool_outcome.output)
                };
                guard.history.push(HistoryMessage {
                    response_stats: None,
                    role: "assistant".to_string(),
                    content: summary.clone(),
                    tool: None,
                });
                guard.broadcast(ServerFrame::event(ApiEvent::TextDelta {
                    session_id: session_id.clone(),
                    text: summary,
                    message_id: Some(format!("msg-{turn_id}")),
                }));
                guard.broadcast(ServerFrame::event(ApiEvent::TextDone {
                    session_id: session_id.clone(),
                    message_id: Some(format!("msg-{turn_id}")),
                }));
            }
            drop(guard);
        } else {
            // Zero-network local engine acknowledges non-tool turns; outbound model calls execute via host ModelGateway.
            let mut guard = session_arc.lock().await;
            if interrupt.is_set() {
                guard.broadcast(ServerFrame::event(ApiEvent::TurnStopped {
                    session_id: session_id.clone(),
                    reason: TurnStopReason::Interrupted,
                    message: "turn cancelled".to_string(),
                    provider_stop_reason: None,
                }));
            } else {
                let reply = format!("zain-engine acknowledged: {}", content.trim());
                guard.history.push(HistoryMessage {
                    response_stats: None,
                    role: "assistant".to_string(),
                    content: reply.clone(),
                    tool: None,
                });
                guard.broadcast(ServerFrame::event(ApiEvent::TextDelta {
                    session_id: session_id.clone(),
                    text: reply,
                    message_id: Some(format!("msg-{turn_id}")),
                }));
                guard.broadcast(ServerFrame::event(ApiEvent::TextDone {
                    session_id: session_id.clone(),
                    message_id: Some(format!("msg-{turn_id}")),
                }));
            }
            drop(guard);
        }

        let mut guard = session_arc.lock().await;
        if guard.active_turn_id == Some(turn_id) {
            guard.active_turn_id = None;
        }
        guard.status = "idle".to_string();
        guard.updated_at_ms = Self::now_ms();
        let pending = guard.pending_soft_interrupt_count();
        guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
            session_id: session_id.clone(),
            status: "idle".to_string(),
            pending_soft_interrupts: pending,
        }));
        guard.broadcast(ServerFrame::event(ApiEvent::TurnDone {
            session_id,
            pending_soft_interrupts: pending,
        }));
        turn_guard.completed = true;
    }
}

struct DrainedSoftInterrupts {
    drained_count: usize,
    client_ids: Vec<String>,
    injected_content: Option<String>,
    remaining_pending: Option<u32>,
}

fn drain_soft_interrupts_locked(
    guard: &mut ManagedSession,
    session_id: &str,
    point: &str,
    urgent_only: bool,
    tools_skipped: Option<u32>,
) -> DrainedSoftInterrupts {
    let mut drained = Vec::new();
    let mut remaining = VecDeque::with_capacity(guard.soft_interrupts.len());
    while let Some(msg) = guard.soft_interrupts.pop_front() {
        if !urgent_only || msg.urgent {
            drained.push(msg);
        } else {
            remaining.push_back(msg);
        }
    }
    guard.soft_interrupts = remaining;
    let drained_count = drained.len();
    if drained_count == 0 {
        return DrainedSoftInterrupts {
            drained_count: 0,
            client_ids: Vec::new(),
            injected_content: None,
            remaining_pending: guard.pending_soft_interrupt_count(),
        };
    }

    let mut client_ids = Vec::new();
    let mut contents = Vec::new();
    let mut display_role: Option<String> = None;
    for item in drained {
        if let Some(cid) = item.client_id {
            client_ids.push(cid);
        }
        if display_role.is_none() {
            display_role = match item.source {
                SoftInterruptSource::System => Some("system".to_string()),
                SoftInterruptSource::BackgroundTask => Some("background_task".to_string()),
                _ => None,
            };
        }
        if !item.content.trim().is_empty() {
            contents.push(item.content);
        }
    }
    let combined = contents.join("\n\n");
    if !combined.is_empty() {
        guard.history.push(HistoryMessage {
            response_stats: None,
            role: "user".to_string(),
            content: combined.clone(),
            tool: None,
        });
    }
    guard.updated_at_ms = EngineState::now_ms();
    guard.broadcast(ServerFrame::event(ApiEvent::SoftInterruptInjected {
        session_id: session_id.to_string(),
        client_ids: client_ids.clone(),
        point: point.to_string(),
        tools_skipped,
        display_role,
    }));
    let pending = guard.pending_soft_interrupt_count();
    let status = guard.status.clone();
    guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
        session_id: session_id.to_string(),
        status,
        pending_soft_interrupts: pending,
    }));

    DrainedSoftInterrupts {
        drained_count,
        client_ids,
        injected_content: if combined.is_empty() {
            None
        } else {
            Some(combined)
        },
        remaining_pending: pending,
    }
}

#[derive(Debug, Deserialize)]
struct RecordUsageRequest {
    input: u64,
    output: u64,
    #[serde(default)]
    cache_read_input: Option<u64>,
    #[serde(default)]
    cache_creation_input: Option<u64>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct PrepareTurnRequest {
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    system_reminder: Option<String>,
    #[serde(default)]
    keep_recent: Option<usize>,
    #[serde(default)]
    auto_compress_tools_threshold_pct: Option<f64>,
    #[serde(default)]
    auto_compact_threshold_pct: Option<f64>,
    #[serde(default)]
    dialect: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct CompressToolsRequest {
    #[serde(default)]
    keep_recent: Option<usize>,
    #[serde(default)]
    min_bytes: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct AppendAssistantRequest {
    content: String,
    #[serde(default)]
    message_id: Option<String>,
    #[serde(default)]
    finish_turn: Option<bool>,
    #[serde(default)]
    emit_events: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct PrepareToolCallRequest {
    name: String,
    input: Value,
}

#[derive(Debug, Deserialize)]
struct RecordToolStepRequest {
    call_id: String,
    name: String,
    input: Value,
    output: String,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    emit_events: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
struct DrainSoftInterruptsRequest {
    #[serde(default)]
    point: Option<String>,
    #[serde(default)]
    urgent_only: Option<bool>,
    #[serde(default)]
    tools_skipped: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
struct FinishTurnRequest {
    #[serde(default)]
    interrupted: Option<bool>,
    #[serde(default)]
    error_message: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct SessionSnapshotV1 {
    version: u32,
    session_id: String,
    #[serde(default)]
    parent_session_id: Option<String>,
    #[serde(default)]
    agent_label: Option<String>,
    #[serde(default)]
    swarm_status: Option<String>,
    #[serde(default)]
    working_dir: Option<String>,
    #[serde(default)]
    system_prompt: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    max_context_tokens: Option<usize>,
    #[serde(default)]
    compaction_count: u64,
    #[serde(default)]
    last_input_tokens: Option<u64>,
    #[serde(default)]
    total_input_tokens: u64,
    #[serde(default)]
    total_output_tokens: u64,
    #[serde(default)]
    total_cache_read_tokens: u64,
    #[serde(default)]
    total_cache_creation_tokens: u64,
    #[serde(default)]
    last_provider: Option<String>,
    #[serde(default)]
    last_model: Option<String>,
    #[serde(default)]
    model_usage: BTreeMap<String, ModelUsage>,
    #[serde(default)]
    tool_calls_by_category: BTreeMap<String, u64>,
    #[serde(default)]
    test_runs_detected: u64,
    #[serde(default)]
    compressed_tool_results: u64,
    #[serde(default)]
    tools: ToolConfiguration,
    #[serde(default)]
    history: Vec<HistoryMessage>,
}

struct ToolDirective {
    tool_name: String,
    input: Value,
}

fn parse_tool_directive(content: &str) -> Option<ToolDirective> {
    let trimmed = content.trim();
    let rest = trimmed.strip_prefix("/tool ")?;
    let rest = rest.trim_start();
    if rest.is_empty() {
        return None;
    }
    let (tool_name, raw_json) = match rest.find(char::is_whitespace) {
        Some(idx) => (&rest[..idx], rest[idx..].trim_start()),
        None => (rest, "{}"),
    };
    if tool_name.is_empty() {
        return None;
    }
    let input = if raw_json.is_empty() {
        Value::Object(Map::new())
    } else {
        match serde_json::from_str::<Value>(raw_json) {
            Ok(Value::Object(map)) => Value::Object(map),
            Ok(other) => serde_json::json!({ "value": other }),
            Err(err) => serde_json::json!({ "raw": raw_json, "parse_error": err.to_string() }),
        }
    };
    Some(ToolDirective {
        tool_name: tool_name.to_string(),
        input,
    })
}

fn risk_level_str(level: RiskLevel) -> &'static str {
    match level {
        RiskLevel::Safe => "safe",
        RiskLevel::Low => "low",
        RiskLevel::Confirm => "confirm",
        RiskLevel::Catastrophic => "catastrophic",
    }
}

/// Attach advisory stage-1 `zain-command-risk` metadata to shell/exec tool inputs.
/// This metadata is strictly advisory; `zain-core` remains the sole policy decision point.
fn attach_command_risk_advisory(
    tool_name: &str,
    mut input: Value,
    working_dir: Option<&str>,
) -> Value {
    if let Value::Object(ref mut map) = input {
        map.remove("_zain_advisory_risk");
    }
    let is_command_tool = matches!(
        tool_name,
        "exec" | "shell" | "start_process" | "bash" | "run_command"
    );
    if !is_command_tool {
        return input;
    }
    let command = input
        .get("command")
        .and_then(|v| v.as_str())
        .map(ToOwned::to_owned);
    if let Some(cmd) = command {
        let ctx = RiskContext::from_env(working_dir.map(PathBuf::from));
        let assessment = assess(&cmd, &ctx);
        let findings: Vec<Value> = assessment
            .findings
            .iter()
            .map(|f| {
                serde_json::json!({
                    "level": risk_level_str(f.level),
                    "reason": f.reason,
                    "target": f.target,
                })
            })
            .collect();
        let advisory = serde_json::json!({
            "advisory_only": true,
            "level": risk_level_str(assessment.level),
            "runs_immediately": assessment.level.runs_immediately(),
            "is_absolute_deny": assessment.level.is_absolute_deny(),
            "findings": findings,
        });
        if let Value::Object(ref mut map) = input {
            map.insert("_zain_advisory_risk".to_string(), advisory);
        }
    }
    input
}

fn default_builtin_tools() -> Vec<SessionToolDefinition> {
    let empty_obj = serde_json::Map::new();
    vec![
        SessionToolDefinition {
            name: "fs_read".to_string(),
            description: "Read file contents through Zain Trusted Core FsGate".to_string(),
            parameters: empty_obj.clone(),
        },
        SessionToolDefinition {
            name: "fs_write".to_string(),
            description: "Write file contents through Zain Trusted Core FsGate".to_string(),
            parameters: empty_obj.clone(),
        },
        SessionToolDefinition {
            name: "fs_list".to_string(),
            description: "List directory entries through Zain Trusted Core FsGate".to_string(),
            parameters: empty_obj.clone(),
        },
        SessionToolDefinition {
            name: "search_text".to_string(),
            description: "Search file contents through Zain Trusted Core DeskGate H-04".to_string(),
            parameters: empty_obj.clone(),
        },
        SessionToolDefinition {
            name: "find_files".to_string(),
            description: "Find workspace files through Zain Trusted Core DeskGate H-04".to_string(),
            parameters: empty_obj.clone(),
        },
        SessionToolDefinition {
            name: "exec".to_string(),
            description: "Execute command through Zain Trusted Core ProcessHost".to_string(),
            parameters: empty_obj,
        },
    ]
}

fn effective_tools(cfg: &ToolConfiguration) -> Vec<SessionToolDefinition> {
    let disabled: HashSet<&str> = cfg.disabled.iter().map(String::as_str).collect();
    let custom_names: HashSet<&str> = cfg.custom.iter().map(|t| t.name.as_str()).collect();
    let mut result = Vec::new();
    for tool in default_builtin_tools() {
        if custom_names.contains(tool.name.as_str()) {
            continue;
        }
        if disabled.contains(tool.name.as_str()) {
            continue;
        }
        if let Some(ref enabled) = cfg.enabled
            && !enabled.iter().any(|name| name == &tool.name)
        {
            continue;
        }
        result.push(tool);
    }
    for custom in &cfg.custom {
        result.push(custom.clone());
    }
    result
}
