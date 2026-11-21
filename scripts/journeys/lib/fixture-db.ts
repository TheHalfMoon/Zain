// @effect-diagnostics nodeBuiltinImport:off
/** Seed and patch the desktop-launch fixture DB for journey runs (adapted from smoke-fwb01). */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const DEFAULT_FIXTURE_DB = NodePath.join(
  import.meta.dirname,
  "../../fixtures/desktop-launch/statev2.sqlite",
);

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
      db.prepare(
        `UPDATE projection_threads
         SET worktree_path = ?, branch = ?
         WHERE thread_id = ?`,
      ).run(worktreePosix, branch, "launch-check-thread");

      const v2 = db
        .prepare(
          `SELECT thread_id, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?`,
        )
        .get("launch-check-thread") as { thread_id: string; payload_json: string } | undefined;
      if (!v2) {
        throw new Error("orchestration_v2_projection_threads missing launch-check-thread");
      }
      const parsed = JSON.parse(v2.payload_json) as Record<string, unknown>;
      parsed.worktreePath = worktreePosix;
      parsed.branch = branch;
      db.prepare(
        `UPDATE orchestration_v2_projection_threads SET payload_json = ? WHERE thread_id = ?`,
      ).run(JSON.stringify(parsed), "launch-check-thread");
    }
  } finally {
    db.close();
  }
}
