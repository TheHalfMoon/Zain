// @effect-diagnostics nodeBuiltinImport:off
/** Seed and patch the desktop-launch fixture DB for journey runs (adapted from smoke-fwb01). */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const DEFAULT_FIXTURE_DB = NodePath.join(
  import.meta.dirname,
  "../../fixtures/desktop-launch/statev2.sqlite",
);

/** Distinctive AskUserQuestion copy for GATE-REC-01 / Z-21 Increment 7 UI asserts. */
export const SUPERVISED_QUESTION_TEXT =
  "Z-21 supervised restore: which recovery path should stay answerable?";
export const SUPERVISED_OPTION_LABEL = "Durable restore";
export const SUPERVISED_REQUEST_ID = "j13-supervised-request";
export const SUPERVISED_NODE_ID = "j13-supervised-node";
export const SUPERVISED_ITEM_ID = "j13-supervised-item";
export const SUPERVISED_THREAD_ID = "launch-check-thread";

export function patchFixtureDb(
  targetDb: string,
  workspaceRoot: string,
  options?: {
    readonly fixtureDb?: string;
    readonly projectTitle?: string;
    /** Absolute path for launch-check-thread worktree binding (GATE-REC-01 / Z-21). */
    readonly worktreePath?: string;
    /** Branch name paired with worktreePath (e.g. zain/j13-restore). */
    readonly branch?: string;
  },
) {
  const fixtureDb = options?.fixtureDb ?? DEFAULT_FIXTURE_DB;
  const projectTitle = options?.projectTitle ?? "Zain Journey Smoke";
  const worktreePath = options?.worktreePath?.trim() || undefined;
  const branch = options?.branch?.trim() || undefined;
  if ((worktreePath != null) !== (branch != null)) {
    throw new Error("patchFixtureDb: worktreePath and branch must be provided together");
  }
  NodeFS.mkdirSync(NodePath.dirname(targetDb), { recursive: true });
  NodeFS.copyFileSync(fixtureDb, targetDb);
  const db = new NodeSqlite.DatabaseSync(targetDb);
  try {
    db.prepare(
      `UPDATE projection_projects SET workspace_root = ?, title = ? WHERE project_id = ?`,
    ).run(workspaceRoot, projectTitle, "launch-check-project");

    const workspacePosix = workspaceRoot.replaceAll("\\", "/");
    const worktreePosix = worktreePath?.replaceAll("\\", "/");

    const rows = db
      .prepare(`SELECT sequence, payload_json FROM orchestration_events`)
      .all() as Array<{ sequence: number; payload_json: string }>;
    const update = db.prepare(
      `UPDATE orchestration_events SET payload_json = ? WHERE sequence = ?`,
    );
    for (const row of rows) {
      let payload = row.payload_json;
      if (payload.includes("t3-launch-check-workspace") || payload.includes("/tmp/")) {
        payload = payload
          .replaceAll("/tmp/t3-launch-check-workspace", workspacePosix)
          .replaceAll("t3-launch-check-workspace", "zain-journey-smoke-workspace");
      }
      if (worktreePosix != null && branch != null) {
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>;
          // thread.created / thread.updated payloads use top-level id === thread id.
          if (parsed.id === "launch-check-thread" && "worktreePath" in parsed) {
            parsed.worktreePath = worktreePosix;
            parsed.branch = branch;
            payload = JSON.stringify(parsed);
          }
        } catch {
          // leave non-JSON payloads untouched
        }
      }
      if (payload !== row.payload_json) {
        update.run(payload, row.sequence);
      }
    }

    if (worktreePosix != null && branch != null) {
      bindThreadWorktreeOnOpenDb(db, {
        threadId: "launch-check-thread",
        worktreePath: worktreePosix,
        branch,
      });
    }
  } finally {
    db.close();
  }
}

export type ThreadWorktreeBinding = {
  readonly threadId: string;
  readonly worktreePath: string;
  readonly branch: string;
  /** Optional display title override (projection + v2 payload). */
  readonly title?: string;
};

function bindThreadWorktreeOnOpenDb(db: NodeSqlite.DatabaseSync, binding: ThreadWorktreeBinding) {
  const worktreePosix = binding.worktreePath.replaceAll("\\", "/");
  const branch = binding.branch.trim();
  const threadId = binding.threadId;
  const title = binding.title?.trim();

  if (title) {
    db.prepare(`UPDATE projection_threads SET title = ? WHERE thread_id = ?`).run(title, threadId);
  }

  db.prepare(
    `UPDATE projection_threads
     SET worktree_path = ?, branch = ?
     WHERE thread_id = ?`,
  ).run(worktreePosix, branch, threadId);

  const shell = db
    .prepare(`SELECT thread_id FROM projection_threads WHERE thread_id = ?`)
    .get(threadId) as { thread_id: string } | undefined;
  if (!shell) {
    throw new Error(`projection_threads missing ${threadId}`);
  }

  const v2 = db
    .prepare(
      `SELECT thread_id, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?`,
    )
    .get(threadId) as { thread_id: string; payload_json: string } | undefined;
  if (!v2) {
    throw new Error(`orchestration_v2_projection_threads missing ${threadId}`);
  }
  const parsed = JSON.parse(v2.payload_json) as Record<string, unknown>;
  parsed.worktreePath = worktreePosix;
  parsed.branch = branch;
  if (title) parsed.title = title;
  db.prepare(
    `UPDATE orchestration_v2_projection_threads SET payload_json = ? WHERE thread_id = ?`,
  ).run(JSON.stringify(parsed), threadId);

  const rows = db
    .prepare(`SELECT sequence, payload_json FROM orchestration_events`)
    .all() as Array<{ sequence: number; payload_json: string }>;
  const update = db.prepare(`UPDATE orchestration_events SET payload_json = ? WHERE sequence = ?`);
  for (const row of rows) {
    try {
      const event = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (event.id === threadId && "worktreePath" in event) {
        event.worktreePath = worktreePosix;
        event.branch = branch;
        if (title) event.title = title;
        update.run(JSON.stringify(event), row.sequence);
      }
    } catch {
      // leave non-JSON payloads untouched
    }
  }
}

/**
 * Bind one or more fixture threads to distinct git worktrees (shell + v2 + events).
 * Used by V1-06 dual-worktree non-interference journeys.
 */
export function bindThreadWorktrees(
  targetDb: string,
  bindings: ReadonlyArray<ThreadWorktreeBinding>,
) {
  if (bindings.length === 0) return;
  if (!NodeFS.existsSync(targetDb)) {
    throw new Error(`bindThreadWorktrees: DB missing at ${targetDb}`);
  }
  const db = new NodeSqlite.DatabaseSync(targetDb);
  try {
    for (const binding of bindings) {
      if (!binding.worktreePath?.trim() || !binding.branch?.trim()) {
        throw new Error(
          `bindThreadWorktrees: worktreePath and branch required for ${binding.threadId}`,
        );
      }
      bindThreadWorktreeOnOpenDb(db, binding);
      console.log(
        `JOURNEY_WORKTREE_BIND thread=${binding.threadId} branch=${binding.branch} path=${binding.worktreePath}`,
      );
    }
  } finally {
    db.close();
  }
}

/**
 * Seed a pending message-capable AskUserQuestion card on launch-check-thread.
 * Post-recovery durable shape (responseCapability.message) so installed UI can
 * re-show/answer after unclean kill without a live provider callback.
 */
export function seedPendingSupervisedQuestion(targetDb: string): {
  readonly requestId: string;
  readonly questionText: string;
  readonly optionLabel: string;
} {
  if (!NodeFS.existsSync(targetDb)) {
    throw new Error(`seedPendingSupervisedQuestion: DB missing at ${targetDb}`);
  }
  const now = "2026-11-21T18:00:00.000Z";
  const requestId = SUPERVISED_REQUEST_ID;
  const nodeId = SUPERVISED_NODE_ID;
  const itemId = SUPERVISED_ITEM_ID;
  const threadId = SUPERVISED_THREAD_ID;
  const questionText = SUPERVISED_QUESTION_TEXT;
  const optionLabel = SUPERVISED_OPTION_LABEL;

  const nodePayload = {
    id: nodeId,
    threadId,
    runId: null,
    parentNodeId: null,
    rootNodeId: nodeId,
    kind: "user_input_request",
    status: "waiting",
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: requestId,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  };

  const requestPayload = {
    id: requestId,
    nodeId,
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status: "pending",
    responseCapability: { type: "message" },
    createdAt: now,
    resolvedAt: null,
  };

  const itemPayload = {
    id: itemId,
    threadId,
    runId: null,
    nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 3,
    // Match async message-capable fixture shape (request stays pending; item completed).
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "user_input_request",
    requestId,
    responseMode: "message",
    questions: [
      {
        id: "recovery-path",
        header: "Recovery",
        question: questionText,
        required: true,
        allowCustomAnswer: false,
        options: [
          {
            label: optionLabel,
            description: "Keep the AskUserQuestion card pending after unclean kill",
            value: "durable-restore",
          },
          {
            label: "Discard prompt",
            description: "Should not be required for this journey",
            value: "discard",
          },
        ],
      },
    ],
  };

  const db = new NodeSqlite.DatabaseSync(targetDb);
  try {
    db.prepare(
      `INSERT INTO orchestration_v2_projection_nodes (
         node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status,
         provider_thread_id, provider_turn_id, runtime_request_id, checkpoint_scope_id,
         started_at, completed_at, payload_json
       ) VALUES (?, ?, NULL, NULL, ?, 'user_input_request', 'waiting',
         NULL, NULL, ?, NULL, ?, NULL, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         thread_id = excluded.thread_id,
         kind = excluded.kind,
         status = excluded.status,
         runtime_request_id = excluded.runtime_request_id,
         started_at = excluded.started_at,
         payload_json = excluded.payload_json`,
    ).run(nodeId, threadId, nodeId, requestId, now, JSON.stringify(nodePayload));

    db.prepare(
      `INSERT INTO orchestration_v2_projection_runtime_requests (
         runtime_request_id, thread_id, node_id, provider_turn_id, kind, status,
         created_at, resolved_at, payload_json
       ) VALUES (?, ?, ?, NULL, 'user_input', 'pending', ?, NULL, ?)
       ON CONFLICT(runtime_request_id) DO UPDATE SET
         thread_id = excluded.thread_id,
         node_id = excluded.node_id,
         kind = excluded.kind,
         status = excluded.status,
         created_at = excluded.created_at,
         resolved_at = NULL,
         payload_json = excluded.payload_json`,
    ).run(requestId, threadId, nodeId, now, JSON.stringify(requestPayload));

    db.prepare(
      `INSERT INTO orchestration_v2_projection_turn_items (
         turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
         parent_item_id, ordinal, type, status, updated_at, payload_json
       ) VALUES (?, ?, NULL, ?, NULL, NULL, NULL, 3, 'user_input_request', 'completed', ?, ?)
       ON CONFLICT(turn_item_id) DO UPDATE SET
         thread_id = excluded.thread_id,
         node_id = excluded.node_id,
         ordinal = excluded.ordinal,
         type = excluded.type,
         status = excluded.status,
         updated_at = excluded.updated_at,
         payload_json = excluded.payload_json`,
    ).run(itemId, threadId, nodeId, now, JSON.stringify(itemPayload));

    db.prepare(
      `INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
       VALUES (?, ?, 3)
       ON CONFLICT(thread_id, turn_item_id) DO UPDATE SET ordinal = excluded.ordinal`,
    ).run(threadId, itemId);

    console.log(
      `JOURNEY_SUPERVISED_SEED request=${requestId} question=${JSON.stringify(questionText)}`,
    );
  } finally {
    db.close();
  }

  return { requestId, questionText, optionLabel };
}

/** Assert durable pending supervised request survived kill/relaunch (DB). */
export function assertPendingSupervisedQuestion(dbPath: string, requestId = SUPERVISED_REQUEST_ID) {
  if (!NodeFS.existsSync(dbPath)) {
    throw new Error(`assertPendingSupervisedQuestion: DB missing at ${dbPath}`);
  }
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    const request = db
      .prepare(
        `SELECT status, kind, payload_json FROM orchestration_v2_projection_runtime_requests
         WHERE runtime_request_id = ? LIMIT 1`,
      )
      .get(requestId) as { status: string; kind: string; payload_json: string } | undefined;
    if (!request) throw new Error(`missing runtime request ${requestId}`);
    if (request.kind !== "user_input") {
      throw new Error(`expected user_input kind, got ${request.kind}`);
    }
    if (request.status !== "pending") {
      throw new Error(`expected pending supervised request, got ${request.status}`);
    }
    const payload = JSON.parse(request.payload_json) as {
      responseCapability?: { type?: string };
    };
    if (payload.responseCapability?.type !== "message") {
      throw new Error(
        `expected message responseCapability, got ${JSON.stringify(payload.responseCapability)}`,
      );
    }

    const item = db
      .prepare(
        `SELECT status, type, payload_json FROM orchestration_v2_projection_turn_items
         WHERE turn_item_id = ? LIMIT 1`,
      )
      .get(SUPERVISED_ITEM_ID) as
      | { status: string; type: string; payload_json: string }
      | undefined;
    if (!item || item.type !== "user_input_request") {
      throw new Error(`missing user_input_request turn item ${SUPERVISED_ITEM_ID}`);
    }
    if (item.status === "cancelled" || item.status === "interrupted") {
      throw new Error(`supervised turn item terminalized: ${item.status}`);
    }
    const itemPayload = JSON.parse(item.payload_json) as {
      questions?: Array<{ question?: string }>;
    };
    const question = itemPayload.questions?.[0]?.question;
    if (question !== SUPERVISED_QUESTION_TEXT) {
      throw new Error(`supervised question mismatch: ${question}`);
    }
    console.log(`JOURNEY_SUPERVISED_DB_OK request=${requestId} status=${request.status}`);
  } finally {
    db.close();
  }
}
