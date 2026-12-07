//! In-memory multi-agent swarm DAG and file-scope serialization coordinator.
//!
//! Backed by `zain-plan` and `zain-swarm`:
//! - Rejects duplicate task IDs, missing dependencies, and dependency cycles.
//! - Prevents tasks with overlapping `file_scope` paths from executing concurrently.
//! - Caps live swarm workers at `MAX_CONCURRENT_WORKERS` (`<= zain_swarm::MAX_SWARM_MEMBERS`).

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use zain_harness_api::ErrorCode;
use zain_plan::{
    MAX_PLAN_ITEMS, PlanGraphSummary, PlanItem, VersionedPlan, cycle_item_ids, is_active_status,
    is_completed_status, is_runnable_status, is_terminal_status, is_unblocked,
    missing_dependencies, priority_rank, summarize_plan_graph, unresolved_dependencies,
};
use zain_swarm::{MAX_SWARM_MEMBERS, derive_swarm_task_label, validate_swarm_tldr};

pub const MAX_CONCURRENT_WORKERS: usize = 100;
const _: () = assert!(MAX_CONCURRENT_WORKERS <= MAX_SWARM_MEMBERS);

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SwarmPlanItemInput {
    pub id: String,
    pub content: String,
    #[serde(default)]
    pub priority: Option<String>,
    #[serde(default)]
    pub subsystem: Option<String>,
    #[serde(default)]
    pub file_scope: Vec<String>,
    #[serde(default)]
    pub blocked_by: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SwarmPlanInput {
    pub items: Vec<SwarmPlanItemInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SwarmWorkerRecord {
    pub worker_session_id: String,
    pub task_id: Option<String>,
    pub agent_label: String,
    pub role: String,
    pub status: String,
    pub file_scope: Vec<String>,
    pub summary: Option<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlanGraphSnapshot {
    pub ready_ids: Vec<String>,
    pub blocked_ids: Vec<String>,
    pub active_ids: Vec<String>,
    pub completed_ids: Vec<String>,
    pub failed_ids: Vec<String>,
    pub terminal_ids: Vec<String>,
    pub unresolved_dependency_ids: Vec<String>,
    pub cycle_ids: Vec<String>,
}

impl From<PlanGraphSummary> for PlanGraphSnapshot {
    fn from(summary: PlanGraphSummary) -> Self {
        Self {
            ready_ids: summary.ready_ids,
            blocked_ids: summary.blocked_ids,
            active_ids: summary.active_ids,
            completed_ids: summary.completed_ids,
            failed_ids: summary.failed_ids,
            terminal_ids: summary.terminal_ids,
            unresolved_dependency_ids: summary.unresolved_dependency_ids,
            cycle_ids: summary.cycle_ids,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SetPlanOutcome {
    pub version: u64,
    pub graph: PlanGraphSnapshot,
    pub dispatchable_ids: Vec<String>,
    pub conflict_deferred_ids: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct CompleteTaskOutcome {
    pub worker_session_id: Option<String>,
    pub tldr: Option<String>,
    pub dispatchable_ids: Vec<String>,
    pub conflict_deferred_ids: Vec<String>,
    pub graph: PlanGraphSnapshot,
}

#[derive(Debug, Clone)]
pub struct CoordinatorSwarm {
    pub plan: VersionedPlan,
    pub workers: HashMap<String, SwarmWorkerRecord>,
}

impl Default for CoordinatorSwarm {
    fn default() -> Self {
        Self::new()
    }
}

impl CoordinatorSwarm {
    pub fn new() -> Self {
        Self {
            plan: VersionedPlan::new(),
            workers: HashMap::new(),
        }
    }

    pub fn active_worker_count(&self) -> usize {
        self.workers
            .values()
            .filter(|w| !is_terminal_status(&w.status))
            .count()
    }

    pub fn set_plan(&mut self, input: SwarmPlanInput) -> Result<SetPlanOutcome, (ErrorCode, String)> {
        if input.items.len() > MAX_PLAN_ITEMS {
            return Err((
                ErrorCode::InvalidRequest,
                format!(
                    "swarm plan exceeds MAX_PLAN_ITEMS ({} > {MAX_PLAN_ITEMS})",
                    input.items.len()
                ),
            ));
        }

        let mut seen_ids = HashSet::with_capacity(input.items.len());
        let mut items = Vec::with_capacity(input.items.len());
        for raw in input.items {
            let id = raw.id.trim().to_string();
            if id.is_empty() {
                return Err((
                    ErrorCode::InvalidRequest,
                    "swarm plan item id cannot be empty".to_string(),
                ));
            }
            if !seen_ids.insert(id.clone()) {
                return Err((
                    ErrorCode::InvalidRequest,
                    format!("duplicate swarm task id: {id}"),
                ));
            }
            items.push(PlanItem {
                content: raw.content,
                status: "queued".to_string(),
                priority: raw.priority.unwrap_or_else(|| "normal".to_string()),
                id,
                subsystem: raw.subsystem,
                file_scope: raw.file_scope,
                blocked_by: raw.blocked_by,
                assigned_to: None,
            });
        }

        let known_ids: HashSet<&str> = items.iter().map(|item| item.id.as_str()).collect();
        for item in &items {
            let missing = missing_dependencies(item, &known_ids);
            if !missing.is_empty() {
                return Err((
                    ErrorCode::InvalidRequest,
                    format!(
                        "swarm task '{}' depends on unknown task(s): {}",
                        item.id,
                        missing.join(", ")
                    ),
                ));
            }
        }

        let cycles = cycle_item_ids(&items);
        if !cycles.is_empty() {
            return Err((
                ErrorCode::InvalidRequest,
                format!(
                    "swarm plan contains dependency cycle involving: {}",
                    cycles.join(", ")
                ),
            ));
        }

        self.plan.replace_items(items);
        self.plan.version += 1;

        let graph = PlanGraphSnapshot::from(summarize_plan_graph(&self.plan.items));
        let (dispatchable_ids, conflict_deferred_ids) = self.evaluate_schedulable();
        Ok(SetPlanOutcome {
            version: self.plan.version,
            graph,
            dispatchable_ids,
            conflict_deferred_ids,
        })
    }

    pub fn active_file_scopes(&self) -> Vec<String> {
        let mut scopes = Vec::new();
        for item in &self.plan.items {
            if is_active_status(&item.status) {
                scopes.extend(item.file_scope.iter().cloned());
            }
        }
        for worker in self.workers.values() {
            if !is_terminal_status(&worker.status) {
                scopes.extend(worker.file_scope.iter().cloned());
            }
        }
        scopes
    }

    /// Evaluate runnable tasks that satisfy DAG dependencies and partition them
    /// into non-conflicting `dispatchable_ids` vs `conflict_deferred_ids`.
    pub fn evaluate_schedulable(&self) -> (Vec<String>, Vec<String>) {
        let known_ids: HashSet<&str> = self
            .plan
            .items
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        let completed: HashSet<String> = self
            .plan
            .items
            .iter()
            .filter(|item| is_completed_status(&item.status))
            .map(|item| item.id.clone())
            .collect();
        let completed_refs: HashSet<&str> = completed.iter().map(String::as_str).collect();

        let mut runnable: Vec<&PlanItem> = self
            .plan
            .items
            .iter()
            .filter(|item| {
                is_runnable_status(&item.status) && is_unblocked(item, &known_ids, &completed_refs)
            })
            .collect();

        runnable.sort_by(|a, b| {
            priority_rank(&a.priority)
                .cmp(&priority_rank(&b.priority))
                .then_with(|| a.id.cmp(&b.id))
        });

        let mut claimed_scopes = self.active_file_scopes();
        let mut dispatchable_ids = Vec::new();
        let mut conflict_deferred_ids = Vec::new();

        for item in runnable {
            if !item.file_scope.is_empty() && file_scopes_conflict(&claimed_scopes, &item.file_scope)
            {
                conflict_deferred_ids.push(item.id.clone());
            } else {
                claimed_scopes.extend(item.file_scope.iter().cloned());
                dispatchable_ids.push(item.id.clone());
            }
        }

        (dispatchable_ids, conflict_deferred_ids)
    }

    /// Validate whether `task_id` can start now without allocating a worker session yet.
    pub fn validate_task_start(&self, task_id: &str) -> Result<(String, Vec<String>), (ErrorCode, String)> {
        let known_ids: HashSet<&str> = self
            .plan
            .items
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        let completed: HashSet<String> = self
            .plan
            .items
            .iter()
            .filter(|item| is_completed_status(&item.status))
            .map(|item| item.id.clone())
            .collect();
        let completed_refs: HashSet<&str> = completed.iter().map(String::as_str).collect();

        let Some(item) = self.plan.items.iter().find(|item| item.id == task_id) else {
            return Err((
                ErrorCode::InvalidRequest,
                format!("unknown swarm task_id: {task_id}"),
            ));
        };

        if !is_runnable_status(&item.status) {
            return Err((
                ErrorCode::InvalidRequest,
                format!(
                    "swarm task '{}' is '{}' and cannot start concurrently or twice",
                    task_id, item.status
                ),
            ));
        }

        let unresolved = unresolved_dependencies(item, &known_ids, &completed_refs);
        if !unresolved.is_empty() {
            return Err((
                ErrorCode::InvalidRequest,
                format!(
                    "swarm task '{}' is blocked by incomplete dependencies: {}",
                    task_id,
                    unresolved.join(", ")
                ),
            ));
        }

        let active_scopes = self.active_file_scopes();
        if !item.file_scope.is_empty() && file_scopes_conflict(&active_scopes, &item.file_scope) {
            return Err((
                ErrorCode::InvalidRequest,
                format!(
                    "swarm task '{}' conflicts on file_scope with an active running task",
                    task_id
                ),
            ));
        }

        let label = derive_swarm_task_label(&item.content).unwrap_or_else(|| item.id.clone());
        Ok((label, item.file_scope.clone()))
    }

    pub fn mark_task_started(
        &mut self,
        task_id: &str,
        worker_session_id: &str,
        now_ms: u64,
    ) -> Result<(), (ErrorCode, String)> {
        self.validate_task_start(task_id)?;
        let Some(item) = self.plan.items.iter_mut().find(|item| item.id == task_id) else {
            return Err((
                ErrorCode::InvalidRequest,
                format!("unknown swarm task_id: {task_id}"),
            ));
        };
        item.status = "running".to_string();
        item.assigned_to = Some(worker_session_id.to_string());
        let progress = self
            .plan
            .task_progress
            .entry(task_id.to_string())
            .or_default();
        progress.assigned_session_id = Some(worker_session_id.to_string());
        progress.started_at_unix_ms = Some(now_ms);
        progress.assigned_at_unix_ms.get_or_insert(now_ms);
        self.plan.participants.insert(worker_session_id.to_string());
        Ok(())
    }

    pub fn complete_task(
        &mut self,
        task_id: &str,
        status: &str,
        tldr: Option<&str>,
        report: &str,
        now_ms: u64,
    ) -> Result<CompleteTaskOutcome, (ErrorCode, String)> {
        if !matches!(status, "completed" | "failed" | "stopped") {
            return Err((
                ErrorCode::InvalidRequest,
                format!("invalid completion status '{status}'; expected completed|failed|stopped"),
            ));
        }

        let validated_tldr = validate_swarm_tldr(tldr, report, "complete_task")
            .map_err(|msg| (ErrorCode::InvalidRequest, msg))?;

        let Some(item) = self.plan.items.iter_mut().find(|item| item.id == task_id) else {
            return Err((
                ErrorCode::InvalidRequest,
                format!("unknown swarm task_id: {task_id}"),
            ));
        };

        if is_terminal_status(&item.status) {
            return Err((
                ErrorCode::InvalidRequest,
                format!(
                    "swarm task '{}' is already terminal ('{}')",
                    task_id, item.status
                ),
            ));
        }

        if status == "completed" && !is_active_status(&item.status) {
            return Err((
                ErrorCode::InvalidRequest,
                format!(
                    "swarm task '{}' is '{}' and cannot be completed before starting",
                    task_id, item.status
                ),
            ));
        }

        item.status = status.to_string();
        let worker_session_id = item.assigned_to.clone();
        let progress = self
            .plan
            .task_progress
            .entry(task_id.to_string())
            .or_default();
        progress.completed_at_unix_ms = Some(now_ms);
        progress.checkpoint_summary = validated_tldr.clone();

        if let Some(ref wid) = worker_session_id
            && let Some(worker) = self.workers.get_mut(wid)
        {
            worker.status = status.to_string();
            worker.summary = validated_tldr.clone().or_else(|| (!report.is_empty()).then(|| report.to_string()));
            worker.updated_at_ms = now_ms as i64;
        }

        let graph = PlanGraphSnapshot::from(summarize_plan_graph(&self.plan.items));
        let (dispatchable_ids, conflict_deferred_ids) = self.evaluate_schedulable();
        Ok(CompleteTaskOutcome {
            worker_session_id,
            tldr: validated_tldr,
            dispatchable_ids,
            conflict_deferred_ids,
            graph,
        })
    }
}

pub fn normalize_scope_path(raw: &str) -> String {
    let unified = raw.trim().replace('\\', "/");
    let mut parts: Vec<String> = Vec::new();
    let mut escaped_root = false;

    for segment in unified.split('/') {
        let seg = segment.trim();
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if parts.pop().is_none() {
                escaped_root = true;
                break;
            }
            continue;
        }
        if seg.contains('*') || seg.contains('?') || seg.contains('[') {
            // Treat globs conservatively as claiming the enclosing normalized directory prefix.
            break;
        }
        #[cfg(windows)]
        {
            parts.push(seg.to_ascii_lowercase());
        }
        #[cfg(not(windows))]
        {
            parts.push(seg.to_string());
        }
    }

    if escaped_root {
        return "*".to_string();
    }
    if parts.is_empty() {
        ".".to_string()
    } else {
        parts.join("/")
    }
}

pub fn file_scopes_conflict(a: &[String], b: &[String]) -> bool {
    for raw_a in a {
        let na = normalize_scope_path(raw_a);
        for raw_b in b {
            let nb = normalize_scope_path(raw_b);
            if na.is_empty()
                || nb.is_empty()
                || na == "."
                || nb == "."
                || na == "*"
                || nb == "*"
                || na == nb
                || nb.starts_with(&format!("{na}/"))
                || na.starts_with(&format!("{nb}/"))
            {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_cycles_and_missing_dependencies() {
        let mut swarm = CoordinatorSwarm::new();
        let cyclic = SwarmPlanInput {
            items: vec![
                SwarmPlanItemInput {
                    id: "a".to_string(),
                    content: "Task A".to_string(),
                    priority: None,
                    subsystem: None,
                    file_scope: vec!["src/a.rs".to_string()],
                    blocked_by: vec!["b".to_string()],
                },
                SwarmPlanItemInput {
                    id: "b".to_string(),
                    content: "Task B".to_string(),
                    priority: None,
                    subsystem: None,
                    file_scope: vec!["src/b.rs".to_string()],
                    blocked_by: vec!["a".to_string()],
                },
            ],
        };
        let err = swarm.set_plan(cyclic).unwrap_err();
        assert_eq!(err.0, ErrorCode::InvalidRequest);
        assert!(err.1.contains("cycle"));

        let missing = SwarmPlanInput {
            items: vec![SwarmPlanItemInput {
                id: "a".to_string(),
                content: "Task A".to_string(),
                priority: None,
                subsystem: None,
                file_scope: vec!["src/a.rs".to_string()],
                blocked_by: vec!["ghost".to_string()],
            }],
        };
        let err = swarm.set_plan(missing).unwrap_err();
        assert_eq!(err.0, ErrorCode::InvalidRequest);
        assert!(err.1.contains("unknown task"));
    }

    #[test]
    fn serializes_overlapping_file_scopes_until_completed() {
        let mut swarm = CoordinatorSwarm::new();
        let plan = SwarmPlanInput {
            items: vec![
                SwarmPlanItemInput {
                    id: "t1".to_string(),
                    content: "Edit login.ts".to_string(),
                    priority: Some("high".to_string()),
                    subsystem: None,
                    file_scope: vec!["src/auth/login.ts".to_string()],
                    blocked_by: Vec::new(),
                },
                SwarmPlanItemInput {
                    id: "t2".to_string(),
                    content: "Refactor src/auth".to_string(),
                    priority: Some("normal".to_string()),
                    subsystem: None,
                    file_scope: vec!["src/auth".to_string()],
                    blocked_by: Vec::new(),
                },
                SwarmPlanItemInput {
                    id: "t3".to_string(),
                    content: "Update panel.ts".to_string(),
                    priority: Some("normal".to_string()),
                    subsystem: None,
                    file_scope: vec!["src/ui/panel.ts".to_string()],
                    blocked_by: Vec::new(),
                },
            ],
        };
        let outcome = swarm.set_plan(plan).unwrap();
        assert_eq!(outcome.dispatchable_ids, vec!["t1", "t3"]);
        assert_eq!(outcome.conflict_deferred_ids, vec!["t2"]);

        swarm.mark_task_started("t1", "worker-1", 100).unwrap();
        let conflict = swarm.validate_task_start("t2").unwrap_err();
        assert_eq!(conflict.0, ErrorCode::InvalidRequest);
        assert!(conflict.1.contains("file_scope"));

        let comp = swarm
            .complete_task("t1", "completed", Some("done"), "finished login edit", 200)
            .unwrap();
        assert!(comp.conflict_deferred_ids.is_empty());
        assert_eq!(comp.dispatchable_ids, vec!["t2", "t3"]);
    }

    #[test]
    fn normalizes_traversal_dot_double_slash_and_globs() {
        assert_eq!(
            normalize_scope_path("src/ui/../auth/./login.ts"),
            normalize_scope_path("src//auth/login.ts")
        );
        assert!(file_scopes_conflict(
            &["src/ui/../auth/login.ts".to_string()],
            &["src/auth/login.ts".to_string()],
        ));
        assert!(file_scopes_conflict(
            &["src/auth/*".to_string()],
            &["src/auth/login.ts".to_string()],
        ));
        assert!(file_scopes_conflict(
            &["../outside.ts".to_string()],
            &["src/auth/login.ts".to_string()],
        ));
        assert!(!file_scopes_conflict(
            &["src/ui/../payments/pay.ts".to_string()],
            &["src/auth/login.ts".to_string()],
        ));
    }

    #[test]
    fn retains_active_worker_file_scopes_across_plan_replacement_and_rejects_unstarted_completion() {
        let mut swarm = CoordinatorSwarm::new();
        let plan1 = SwarmPlanInput {
            items: vec![
                SwarmPlanItemInput {
                    id: "old1".to_string(),
                    content: "Edit login".to_string(),
                    priority: None,
                    subsystem: None,
                    file_scope: vec!["src/auth/login.ts".to_string()],
                    blocked_by: Vec::new(),
                },
                SwarmPlanItemInput {
                    id: "old2".to_string(),
                    content: "Unstarted".to_string(),
                    priority: None,
                    subsystem: None,
                    file_scope: vec!["src/other.ts".to_string()],
                    blocked_by: Vec::new(),
                },
            ],
        };
        swarm.set_plan(plan1).unwrap();
        assert_eq!(
            swarm
                .complete_task("old2", "completed", None, "premature", 50)
                .unwrap_err()
                .0,
            ErrorCode::InvalidRequest
        );

        swarm.mark_task_started("old1", "worker-1", 100).unwrap();
        swarm.workers.insert(
            "worker-1".to_string(),
            SwarmWorkerRecord {
                worker_session_id: "worker-1".to_string(),
                task_id: Some("old1".to_string()),
                agent_label: "Edit login".to_string(),
                role: "agent".to_string(),
                status: "running".to_string(),
                file_scope: vec!["src/auth/login.ts".to_string()],
                summary: None,
                updated_at_ms: 100,
            },
        );

        // Replacing plan must still respect active worker-1's file_scope claim.
        let plan2 = SwarmPlanInput {
            items: vec![SwarmPlanItemInput {
                id: "new1".to_string(),
                content: "Touch login again".to_string(),
                priority: None,
                subsystem: None,
                file_scope: vec!["src/auth".to_string()],
                blocked_by: Vec::new(),
            }],
        };
        let outcome = swarm.set_plan(plan2).unwrap();
        assert!(outcome.dispatchable_ids.is_empty());
        assert_eq!(outcome.conflict_deferred_ids, vec!["new1"]);
        assert_eq!(
            swarm.validate_task_start("new1").unwrap_err().0,
            ErrorCode::InvalidRequest
        );
    }
}
