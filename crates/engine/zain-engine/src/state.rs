use crate::autonomy::{
    AutonomousLoopState, EvaluateStepRequest, GateApprovalRequest, RecordVerificationRequest,
    SetAutonomousPlanRequest,
};
use crate::context::{CompactionOutcome, compact_history, effective_budget_for, inspect_context};
use crate::routing::{FailoverRecommendRequest, recommend_failover};
use crate::search_rank::{
    FuzzyRankRequest, MemoryNormalizeRequest, normalize_memory_payload, rank_candidates_fuzzy,
};
use crate::swarm::{
    CoordinatorSwarm, MAX_CONCURRENT_WORKERS, PlanGraphSnapshot, SwarmPlanInput, SwarmWorkerRecord,
};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, RwLock, mpsc, oneshot};
use zain_agent_runtime::InterruptSignal;
use zain_command_risk::{RiskContext, RiskLevel, assess};
use zain_harness_api::{
    ApiEvent, ErrorCode, HistoryMessage, HistoryTool, RuntimeCommand, ServerFrame, SessionInfo,
    SessionToolDefinition, ToolConfiguration, TurnStopReason,
};
use zain_plan::summarize_plan_graph;
use zain_swarm::derive_swarm_task_label;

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
        }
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
        Self {
            sessions: RwLock::new(HashMap::new()),
            swarms: RwLock::new(HashMap::new()),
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
        guard.updated_at_ms = Self::now_ms();
        Some(())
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
        let outcome = compact_history(&mut guard.history, max_ctx, keep_recent);
        if outcome.compacted {
            guard.compaction_count += 1;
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
        let _ = self.get_session(session_id).await?;
        Some(ApiEvent::RuntimeInfo {
            session_id: session_id.to_string(),
            provider: Some("zain-engine-advisory".to_string()),
            model: None,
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
                        let snapshot = inspect_context(
                            &guard.history,
                            guard.max_context_tokens,
                            guard.compaction_count,
                        );
                        ApiEvent::RuntimeCommandResult {
                            session_id: session_id.to_string(),
                            command,
                            message: format!(
                                "context ~{} / {} tokens ({:.1}%)",
                                snapshot.tokens_estimate,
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
                    other => ApiEvent::Error {
                        code: ErrorCode::InvalidRequest,
                        message: format!("unsupported context subcommand: {other}"),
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
        let _ = tx.send(PendingToolResult { output, error });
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
            if !no_reply && guard.active_turn_id.is_some() {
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
                    input: enriched_input,
                }),
            });
            guard.broadcast(ServerFrame::event(ApiEvent::ToolDone {
                session_id: session_id.clone(),
                call_id,
                name: directive.tool_name.clone(),
                output: tool_outcome.output.clone(),
                error: tool_outcome.error.clone(),
            }));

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
        guard.broadcast(ServerFrame::event(ApiEvent::SessionStatus {
            session_id: session_id.clone(),
            status: "idle".to_string(),
            pending_soft_interrupts: None,
        }));
        guard.broadcast(ServerFrame::event(ApiEvent::TurnDone {
            session_id,
            pending_soft_interrupts: None,
        }));
        turn_guard.completed = true;
    }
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
