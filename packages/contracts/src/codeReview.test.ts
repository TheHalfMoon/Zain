import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  CodeReviewDisposeInput,
  CodeReviewFinding,
  CodeReviewRunRecord,
  CodeReviewStartInput,
  ReviewSnapshotManifest,
} from "./codeReview.ts";

const decodeManifest = Schema.decodeUnknownSync(ReviewSnapshotManifest);
const encodeManifest = Schema.encodeSync(ReviewSnapshotManifest);
const decodeFinding = Schema.decodeUnknownSync(CodeReviewFinding);
const encodeFinding = Schema.encodeSync(CodeReviewFinding);
const decodeRun = Schema.decodeUnknownSync(CodeReviewRunRecord);
const decodeStart = Schema.decodeUnknownSync(CodeReviewStartInput);
const decodeDispose = Schema.decodeUnknownSync(CodeReviewDisposeInput);

describe("codeReview contracts", () => {
  it("round-trips ReviewSnapshotManifest, CodeReviewFinding, and CodeReviewRunRecord", () => {
    const manifest = decodeManifest({
      schema: "zain.review-manifest/v1",
      snapshotId: "snap-1",
      projectId: "proj-1",
      baseOid: "0123456789abcdef0123456789abcdef01234567",
      headOid: "fedcba9876543210fedcba9876543210fedcba98",
      entries: [
        {
          path: "src/app.ts",
          blobOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          mode: "100644",
          bytes: 42,
          lineCount: 3,
          isSymlink: false,
          sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          ruleGroupId: "grp-1",
        },
      ],
      groups: [
        {
          groupId: "grp-1",
          title: "TypeScript files",
          paths: ["src/app.ts"],
          ruleSource: "project",
          rulePattern: "**/*.ts",
          ruleText: "Check error handling",
        },
      ],
      ruleConfigSha256: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      secretHits: [{ path: ".env", kind: "path_glob", detail: "Excluded default secret path" }],
      totalBytes: 42,
      manifestSha256: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    });
    assert.deepStrictEqual(encodeManifest(manifest), manifest);

    const finding = decodeFinding({
      findingId: "finding-1",
      runId: "run-1",
      projectId: "proj-1",
      fingerprint: "fprint-1",
      path: "src/app.ts",
      startLine: 1,
      endLine: 2,
      category: "bug",
      severity: "high",
      confidence: 0.9,
      content: "Potential off-by-one",
      existingCode: "i <= n",
      suggestionCode: "i < n",
      anchor: {
        blobOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        startLine: 1,
        endLine: 2,
        targetLines: ["for (let i = 0; i <= n; i++) {"],
        contextBefore: [],
        contextAfter: ["}"],
      },
      rule: { source: "project", pattern: "**/*.ts" },
      producer: {
        mode: "delegated",
        routeId: "hosted:claude",
        modelId: "claude-opus-4-6",
        groupId: "grp-1",
      },
      state: "OPEN",
      previouslyDismissedId: null,
      createdAt: "2026-12-04T08:00:00.000Z",
    });
    assert.deepStrictEqual(encodeFinding(finding), finding);

    const run = decodeRun({
      runId: "run-1",
      projectId: "proj-1",
      mode: "delegated",
      status: "partial",
      baseOid: null,
      headOid: manifest.headOid,
      routeId: "hosted:claude",
      providerFamily: "claudeAgent",
      modelId: "claude-opus-4-6",
      isLocalRoute: false,
      manifest,
      coverage: {
        selected: 2,
        completed: 1,
        failed: 1,
        waived: 0,
        completedGroupIds: ["grp-1"],
        failedGroupIds: ["grp-2"],
      },
      warnings: [
        { code: "INVALID_PATH", path: "../../etc/passwd", detail: "Path traversal rejected" },
      ],
      coreGrantId: "grant-1",
      coreDispatchId: "dispatch-1",
      findingsDigest: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      startedAt: "2026-12-04T08:00:00.000Z",
      endedAt: "2026-12-04T08:00:05.000Z",
    });
    assert.strictEqual(run.status, "partial");

    const start = decodeStart({
      projectId: "proj-1",
      workspaceRoot: "D:/repo",
      driverKind: "claudeAgent",
      modelId: "claude-opus-4-6",
    });
    assert.strictEqual(start.driverKind, "claudeAgent");

    const dispose = decodeDispose({
      state: "DISMISSED",
      reason: "false_positive",
      note: "Intentional inclusive loop",
      actor: { kind: "agent", routeId: "hosted:claude" },
    });
    assert.strictEqual(dispose.reason, "false_positive");
  });
});
