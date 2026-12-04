import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS code_review_runs (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      base_oid TEXT,
      head_oid TEXT NOT NULL,
      route_id TEXT NOT NULL,
      provider_family TEXT NOT NULL,
      model_id TEXT NOT NULL,
      is_local_route INTEGER NOT NULL,
      manifest_json TEXT NOT NULL,
      manifest_sha256 TEXT NOT NULL,
      coverage_json TEXT NOT NULL,
      warnings_json TEXT NOT NULL,
      core_grant_id TEXT,
      core_dispatch_id TEXT,
      findings_digest TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_code_review_runs_project_started
    ON code_review_runs(project_id, started_at DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_code_review_runs_project_status
    ON code_review_runs(project_id, status, started_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS code_review_findings (
      finding_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      path TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL,
      confidence REAL,
      content TEXT NOT NULL,
      existing_code TEXT,
      suggestion_code TEXT,
      anchor_json TEXT NOT NULL,
      rule_json TEXT NOT NULL,
      producer_json TEXT NOT NULL,
      previously_dismissed_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES code_review_runs(run_id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_code_review_findings_run
    ON code_review_findings(run_id, created_at ASC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS code_review_dispositions (
      disposition_id TEXT PRIMARY KEY,
      finding_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      state TEXT NOT NULL,
      reason TEXT,
      note TEXT,
      actor_kind TEXT NOT NULL,
      actor_route_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (finding_id) REFERENCES code_review_findings(finding_id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_code_review_dispositions_finding
    ON code_review_dispositions(finding_id, created_at DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_code_review_dispositions_fp
    ON code_review_dispositions(project_id, fingerprint, state, reason, created_at DESC)
  `;
});
