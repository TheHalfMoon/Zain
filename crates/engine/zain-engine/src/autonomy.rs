#![deny(unsafe_code)]

use serde::{Deserialize, Serialize};
use zain_task_types::{TodoGoal, TodoItem, TodoPlan};
use zain_todo_policy::{
    FollowUpKind, FollowUpPolicy, TodoSnapshot, is_incomplete_todo,
    stages::validate_lane_dependencies, todo_requires_user_auth,
};

pub const MAX_AUTONOMOUS_TODOS: usize = 256;
pub const MAX_AUTONOMOUS_GOALS: usize = 64;
pub const DEFAULT_MAX_ITERATIONS: u32 = 10;
pub const HARD_MAX_ITERATIONS: u32 = 50;
pub const MAX_VERIFICATION_SUMMARY_CHARS: usize = 2048;
pub const MAX_APPROVAL_ID_CHARS: usize = 128;

#[derive(Debug, Clone, Deserialize)]
pub struct SetAutonomousPlanRequest {
    pub todos: Vec<TodoItem>,
    #[serde(default)]
    pub goals: Vec<TodoGoal>,
    #[serde(default)]
    pub plan: TodoPlan,
    #[serde(default)]
    pub max_iterations: Option<u32>,
    #[serde(default)]
    pub reset_cycle: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EvaluateStepRequest {
    #[serde(default)]
    pub assistant_text: String,
    #[serde(default)]
    pub running_background_tasks: Vec<String>,
    #[serde(default)]
    pub running_workers: Vec<String>,
    #[serde(default)]
    pub final_response_delivered: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RecordVerificationRequest {
    pub passed: bool,
    #[serde(default)]
    pub summary: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GateApprovalRequest {
    pub action: String,
    pub approval_id: String,
    #[serde(default)]
    pub approved: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AutonomousDecisionOutput {
    pub action: String,
    pub decision_kind: Option<String>,
    pub follow_up_message: Option<String>,
    pub notice: Option<String>,
    pub incomplete_todos: usize,
    pub iteration: u32,
    pub max_iterations: u32,
    pub verification_passed: bool,
    pub paused_for_approval: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AutonomousGateResolution {
    pub resumed: bool,
    pub approval_granted: bool,
    pub paused_for_approval: bool,
    pub approval_id: String,
    pub last_decision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AutonomousStatusSnapshot {
    pub total_todos: usize,
    pub incomplete_todos: usize,
    pub completed_todos: usize,
    pub blocked_todos: usize,
    pub iteration: u32,
    pub max_iterations: u32,
    pub paused_for_approval: bool,
    pub pending_approval_id: Option<String>,
    pub approval_granted: bool,
    pub verification_passed: bool,
    pub verification_summary: Option<String>,
    pub last_decision: Option<String>,
    pub last_follow_up: Option<String>,
    pub policy_enabled: bool,
}

/// Pure in-memory session autonomy state backed by `zain_todo_policy`.
///
/// Security boundary: NEVER performs filesystem persistence (`store` / `await_dependency` modules);
/// callers explicitly feed in-memory state over IPC.
#[derive(Debug, Clone)]
pub struct AutonomousLoopState {
    pub todos: Vec<TodoItem>,
    pub goals: Vec<TodoGoal>,
    pub plan: TodoPlan,
    pub policy: FollowUpPolicy,
    pub iteration: u32,
    pub max_iterations: u32,
    pub paused_for_approval: bool,
    pub pending_approval_id: Option<String>,
    pub approval_granted: bool,
    pub verification_passed: bool,
    pub verification_summary: Option<String>,
    pub last_decision: Option<String>,
    pub last_follow_up: Option<String>,
}

impl Default for AutonomousLoopState {
    fn default() -> Self {
        Self {
            todos: Vec::new(),
            goals: Vec::new(),
            plan: TodoPlan::default(),
            policy: FollowUpPolicy::new(true),
            iteration: 0,
            max_iterations: DEFAULT_MAX_ITERATIONS,
            paused_for_approval: false,
            pending_approval_id: None,
            approval_granted: false,
            verification_passed: false,
            verification_summary: None,
            last_decision: None,
            last_follow_up: None,
        }
    }
}

fn follow_up_kind_str(kind: FollowUpKind) -> &'static str {
    match kind {
        FollowUpKind::IncompleteTodos => "incomplete_todos",
        FollowUpKind::LongSessionReview => "long_session_review",
        FollowUpKind::GateDigest => "gate_digest",
        FollowUpKind::Ownership => "ownership",
        FollowUpKind::CompletionValidation => "completion_validation",
        FollowUpKind::ConfidenceSpike => "confidence_spike",
        FollowUpKind::FinalResponse => "final_response",
    }
}

impl AutonomousLoopState {
    pub fn set_plan(
        &mut self,
        todos: Vec<TodoItem>,
        goals: Vec<TodoGoal>,
        plan: TodoPlan,
        max_iterations: Option<u32>,
        reset_cycle: bool,
    ) -> Result<AutonomousStatusSnapshot, String> {
        if todos.is_empty() {
            return Err("autonomy plan todos must not be empty".to_string());
        }
        if todos.len() > MAX_AUTONOMOUS_TODOS {
            return Err(format!(
                "autonomy plan todos exceed maximum ({MAX_AUTONOMOUS_TODOS})"
            ));
        }
        if goals.len() > MAX_AUTONOMOUS_GOALS {
            return Err(format!(
                "autonomy plan goals exceed maximum ({MAX_AUTONOMOUS_GOALS})"
            ));
        }
        if todos
            .iter()
            .any(|t| t.id.trim().is_empty() || t.content.trim().is_empty())
        {
            return Err("every todo item requires non-empty id and content".to_string());
        }

        let target_max = max_iterations.unwrap_or(self.max_iterations);
        if target_max == 0 || target_max > HARD_MAX_ITERATIONS {
            return Err(format!(
                "max_iterations must be within 1..={HARD_MAX_ITERATIONS} (got {target_max})"
            ));
        }

        validate_lane_dependencies(&todos)?;

        self.todos = todos;
        self.goals = goals;
        self.plan = plan;
        self.max_iterations = target_max;
        if reset_cycle {
            self.policy = FollowUpPolicy::new(true);
            self.iteration = 0;
            self.paused_for_approval = false;
            self.pending_approval_id = None;
            self.approval_granted = false;
            self.verification_passed = false;
            self.verification_summary = None;
            self.last_decision = None;
            self.last_follow_up = None;
        }
        Ok(self.status_snapshot())
    }

    pub fn evaluate_step(&mut self, req: &EvaluateStepRequest) -> AutonomousDecisionOutput {
        let incomplete_count = self.todos.iter().filter(|t| is_incomplete_todo(t)).count();

        if self.paused_for_approval {
            self.last_decision = Some("await_approval".to_string());
            return AutonomousDecisionOutput {
                action: "await_approval".to_string(),
                decision_kind: Some("approval_gate".to_string()),
                follow_up_message: None,
                notice: self
                    .pending_approval_id
                    .as_ref()
                    .map(|id| format!("waiting for Core approval gate {id}")),
                incomplete_todos: incomplete_count,
                iteration: self.iteration,
                max_iterations: self.max_iterations,
                verification_passed: self.verification_passed,
                paused_for_approval: true,
            };
        }

        if self.iteration >= self.max_iterations {
            self.last_decision = Some("budget_exhausted".to_string());
            self.last_follow_up = None;
            return AutonomousDecisionOutput {
                action: "budget_exhausted".to_string(),
                decision_kind: Some("max_iterations".to_string()),
                follow_up_message: None,
                notice: Some(format!(
                    "autonomous iteration budget reached ({}/{})",
                    self.iteration, self.max_iterations
                )),
                incomplete_todos: incomplete_count,
                iteration: self.iteration,
                max_iterations: self.max_iterations,
                verification_passed: self.verification_passed,
                paused_for_approval: false,
            };
        }

        let snapshot = TodoSnapshot {
            todos: self.todos.clone(),
            plan: self.plan.clone(),
            goals: self.goals.clone(),
            gate_observations: Vec::new(),
            long_session_review_due: false,
            running_background_tasks: req.running_background_tasks.clone(),
            running_workers: req.running_workers.clone(),
        };
        let delivered = req
            .final_response_delivered
            .unwrap_or_else(|| !req.assistant_text.trim().is_empty());
        let decision = self.policy.decide_after_turn(&snapshot, delivered);
        self.iteration = self.iteration.saturating_add(1);

        if let Some(follow_up) = decision.follow_up {
            let kind = follow_up_kind_str(follow_up.kind).to_string();
            let notice = if follow_up.notice.trim().is_empty() {
                decision.notice
            } else {
                Some(follow_up.notice)
            };
            self.last_decision = Some(format!("continue:{kind}"));
            self.last_follow_up = Some(follow_up.message.clone());
            AutonomousDecisionOutput {
                action: "continue".to_string(),
                decision_kind: Some(kind),
                follow_up_message: Some(follow_up.message),
                notice,
                incomplete_todos: incomplete_count,
                iteration: self.iteration,
                max_iterations: self.max_iterations,
                verification_passed: self.verification_passed,
                paused_for_approval: false,
            }
        } else {
            self.last_decision = Some("stop".to_string());
            self.last_follow_up = None;
            AutonomousDecisionOutput {
                action: "stop".to_string(),
                decision_kind: None,
                follow_up_message: None,
                notice: decision.notice,
                incomplete_todos: incomplete_count,
                iteration: self.iteration,
                max_iterations: self.max_iterations,
                verification_passed: self.verification_passed,
                paused_for_approval: false,
            }
        }
    }

    pub fn record_verification(
        &mut self,
        passed: bool,
        summary: &str,
    ) -> AutonomousStatusSnapshot {
        self.verification_passed = passed;
        let trimmed: String = summary
            .trim()
            .chars()
            .take(MAX_VERIFICATION_SUMMARY_CHARS)
            .collect();
        self.verification_summary = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        };
        self.status_snapshot()
    }

    pub fn pause_for_approval(&mut self, approval_id: &str) -> Result<AutonomousStatusSnapshot, String> {
        let trimmed = approval_id.trim();
        if trimmed.is_empty() || trimmed.len() > MAX_APPROVAL_ID_CHARS {
            return Err(format!(
                "approval_id must be non-empty and <= {MAX_APPROVAL_ID_CHARS} chars"
            ));
        }
        self.paused_for_approval = true;
        self.pending_approval_id = Some(trimmed.to_string());
        self.approval_granted = false;
        self.last_decision = Some("await_approval".to_string());
        Ok(self.status_snapshot())
    }

    pub fn resolve_approval(
        &mut self,
        approval_id: &str,
        approved: bool,
    ) -> Result<AutonomousGateResolution, String> {
        let trimmed = approval_id.trim();
        if trimmed.is_empty() {
            return Err("approval_id must not be empty".to_string());
        }
        if !self.paused_for_approval {
            return Err("session is not paused for Core approval".to_string());
        }
        if self.pending_approval_id.as_deref() != Some(trimmed) {
            return Err(format!(
                "approval_id mismatch: expected '{}', got '{}'",
                self.pending_approval_id.as_deref().unwrap_or(""),
                trimmed
            ));
        }
        self.paused_for_approval = false;
        self.pending_approval_id = None;
        if approved {
            self.approval_granted = true;
            self.last_decision = Some("approval_granted".to_string());
        } else {
            self.approval_granted = false;
            self.last_decision = Some("approval_denied".to_string());
        }
        Ok(AutonomousGateResolution {
            resumed: approved,
            approval_granted: self.approval_granted,
            paused_for_approval: self.paused_for_approval,
            approval_id: trimmed.to_string(),
            last_decision: self.last_decision.clone(),
        })
    }

    pub fn status_snapshot(&self) -> AutonomousStatusSnapshot {
        let total = self.todos.len();
        let incomplete = self.todos.iter().filter(|t| is_incomplete_todo(t)).count();
        let completed = total.saturating_sub(incomplete);
        let blocked = self
            .todos
            .iter()
            .filter(|t| is_incomplete_todo(t) && (todo_requires_user_auth(t) || !t.waiting_on.is_empty()))
            .count();
        AutonomousStatusSnapshot {
            total_todos: total,
            incomplete_todos: incomplete,
            completed_todos: completed,
            blocked_todos: blocked,
            iteration: self.iteration,
            max_iterations: self.max_iterations,
            paused_for_approval: self.paused_for_approval,
            pending_approval_id: self.pending_approval_id.clone(),
            approval_granted: self.approval_granted,
            verification_passed: self.verification_passed,
            verification_summary: self.verification_summary.clone(),
            last_decision: self.last_decision.clone(),
            last_follow_up: self.last_follow_up.clone(),
            policy_enabled: self.policy.is_enabled(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_todo(id: &str, content: &str, status: &str) -> TodoItem {
        TodoItem {
            id: id.to_string(),
            content: content.to_string(),
            status: status.to_string(),
            priority: "high".to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn rejects_empty_oversized_and_invalid_lane_plans_fail_closed() {
        let mut state = AutonomousLoopState::default();
        assert!(
            state
                .set_plan(vec![], vec![], TodoPlan::default(), Some(5), true)
                .is_err()
        );
        assert!(
            state
                .set_plan(
                    vec![sample_todo("t1", "Work", "pending")],
                    vec![],
                    TodoPlan::default(),
                    Some(0),
                    true,
                )
                .is_err()
        );
        assert!(
            state
                .set_plan(
                    vec![sample_todo("t1", "Work", "pending")],
                    vec![],
                    TodoPlan::default(),
                    Some(HARD_MAX_ITERATIONS + 1),
                    true,
                )
                .is_err()
        );

        let too_many: Vec<_> = (0..=MAX_AUTONOMOUS_TODOS)
            .map(|i| sample_todo(&format!("t-{i}"), "Item", "pending"))
            .collect();
        assert!(
            state
                .set_plan(too_many, vec![], TodoPlan::default(), Some(5), true)
                .is_err()
        );

        let mut bad_lane = sample_todo("t2", "Invalid blocker", "pending");
        bad_lane.stage = Some(1);
        bad_lane.group = Some("alpha".to_string());
        bad_lane.lane_after = Some(vec!["missing-todo".to_string()]);
        assert!(
            state
                .set_plan(vec![bad_lane], vec![], TodoPlan::default(), Some(5), true)
                .is_err()
        );
    }

    #[test]
    fn drives_auto_poke_stops_at_budget_and_enforces_approval_barrier() {
        let mut state = AutonomousLoopState::default();
        state
            .set_plan(
                vec![sample_todo("t1", "Implement Core bridge check", "pending")],
                vec![],
                TodoPlan::default(),
                Some(2),
                true,
            )
            .unwrap();

        let step1 = state.evaluate_step(&EvaluateStepRequest {
            assistant_text: "I started working on t1.".to_string(),
            running_background_tasks: vec![],
            running_workers: vec![],
            final_response_delivered: Some(true),
        });
        assert_eq!(step1.action, "continue");
        assert_eq!(step1.decision_kind.as_deref(), Some("incomplete_todos"));
        assert!(step1.follow_up_message.is_some());
        assert_eq!(step1.iteration, 1);

        let step2 = state.evaluate_step(&EvaluateStepRequest {
            assistant_text: "Still working on t1.".to_string(),
            running_background_tasks: vec![],
            running_workers: vec![],
            final_response_delivered: Some(true),
        });
        assert_eq!(step2.action, "continue");
        assert_eq!(step2.iteration, 2);

        let step3 = state.evaluate_step(&EvaluateStepRequest {
            assistant_text: "Attempt 3".to_string(),
            running_background_tasks: vec![],
            running_workers: vec![],
            final_response_delivered: Some(true),
        });
        assert_eq!(step3.action, "budget_exhausted");
        assert_eq!(step3.iteration, 2);

        // Fresh cycle with completed todo -> stop, then verification + Core approval barrier.
        state
            .set_plan(
                vec![sample_todo("t1", "Implement Core bridge check", "completed")],
                vec![],
                TodoPlan::default(),
                Some(5),
                true,
            )
            .unwrap();
        let finished = state.evaluate_step(&EvaluateStepRequest {
            assistant_text: "All done.".to_string(),
            running_background_tasks: vec![],
            running_workers: vec![],
            final_response_delivered: Some(true),
        });
        assert_eq!(finished.action, "stop");

        let v = state.record_verification(true, "ProcessHost verify 10/10 passed");
        assert!(v.verification_passed);

        let paused = state.pause_for_approval("chal-j5-001").unwrap();
        assert!(paused.paused_for_approval);
        let blocked = state.evaluate_step(&EvaluateStepRequest {
            assistant_text: String::new(),
            running_background_tasks: vec![],
            running_workers: vec![],
            final_response_delivered: None,
        });
        assert_eq!(blocked.action, "await_approval");

        // Wrong approval id must fail closed.
        assert!(state.resolve_approval("chal-wrong", true).is_err());

        // Denial keeps resumed=false and approval_granted=false.
        let denied = state.resolve_approval("chal-j5-001", false).unwrap();
        assert!(!denied.resumed);
        assert!(!denied.approval_granted);

        // Re-pause and grant explicitly.
        state.pause_for_approval("chal-j5-002").unwrap();
        let granted = state.resolve_approval("chal-j5-002", true).unwrap();
        assert!(granted.resumed);
        assert!(granted.approval_granted);
        assert!(!granted.paused_for_approval);
    }
}
