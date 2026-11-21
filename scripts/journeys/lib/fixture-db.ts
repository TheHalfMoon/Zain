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
  options?: { readonly fixtureDb?: string; readonly projectTitle?: string },
) {
  const fixtureDb = options?.fixtureDb ?? DEFAULT_FIXTURE_DB;
  const projectTitle = options?.projectTitle ?? "Zain Journey Smoke";
  NodeFS.mkdirSync(NodePath.dirname(targetDb), { recursive: true });
  NodeFS.copyFileSync(fixtureDb, targetDb);
  const db = new NodeSqlite.DatabaseSync(targetDb);
  try {
    db.prepare(
      `UPDATE projection_projects SET workspace_root = ?, title = ? WHERE project_id = ?`,
    ).run(workspaceRoot, projectTitle, "launch-check-project");

    const rows = db
      .prepare(`SELECT sequence, payload_json FROM orchestration_events`)
      .all() as Array<{ sequence: number; payload_json: string }>;
    const update = db.prepare(
      `UPDATE orchestration_events SET payload_json = ? WHERE sequence = ?`,
    );
    for (const row of rows) {
      if (
        !row.payload_json.includes("t3-launch-check-workspace") &&
        !row.payload_json.includes("/tmp/")
      ) {
        continue;
      }
      const patched = row.payload_json
        .replaceAll("/tmp/t3-launch-check-workspace", workspaceRoot.replaceAll("\\", "/"))
        .replaceAll("t3-launch-check-workspace", "zain-journey-smoke-workspace");
      update.run(patched, row.sequence);
    }
  } finally {
    db.close();
  }
}
