import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  PlanSessionSnapshotSchema,
  computePlanEnforcementDisplay,
  derivePlanCoverageForProvider,
  evaluatePlanWorkerEligibility,
} from "./planMode.ts";

describe("L-02 / L-03 planMode contracts, COV-07 disclosure & N10 worker eligibility", () => {
  it("COV-07: labels UNKNOWN coverage as 'not enforced' and fails mutation control when ignored", () => {
    const unknownDisplay = computePlanEnforcementDisplay({
      state: "ACTIVE",
      coreMediated: true,
      coverageStatus: "UNKNOWN",
    });
    expect(unknownDisplay.enforced).toBe(false);
    expect(unknownDisplay.badgeLabel.toLowerCase()).toContain("not enforced");
    expect(unknownDisplay.modeLabel.toLowerCase()).toContain("not enforced");

    const mediatedDisplay = computePlanEnforcementDisplay({
      state: "ACTIVE",
      coreMediated: true,
      coverageStatus: "MEDIATED_ONLY",
    });
    expect(mediatedDisplay.enforced).toBe(true);
    expect(mediatedDisplay.canApprove).toBe(true);
    expect(mediatedDisplay.badgeLabel).toBe("Core PLAN_READONLY");

    const invalidatedDisplay = computePlanEnforcementDisplay({
      state: "INVALIDATED",
      coreMediated: true,
      coverageStatus: "UNKNOWN",
      violationReason: "PLAN_PROFILE_VIOLATION: src/app.ts changed",
      violatedPaths: ["src/app.ts"],
    });
    expect(invalidatedDisplay.invalidated).toBe(true);
    expect(invalidatedDisplay.canApprove).toBe(false);
    expect(invalidatedDisplay.enforced).toBe(false);

    // COV-07 single-guard mutation control: removing UNKNOWN check falsely marks plan as enforced
    const mutated = computePlanEnforcementDisplay(
      {
        state: "ACTIVE",
        coreMediated: true,
        coverageStatus: "UNKNOWN",
      },
      { mutationIgnoreUnknownCoverageLabel: true },
    );
    expect(mutated.enforced).toBe(true);
    expect(mutated.modeLabel.toLowerCase()).not.toContain("not enforced");
  });

  it("N10: refuses PTY CLI, OpenCode, and Pi workers in Plan Mode with single-guard mutation control", () => {
    for (const bad of [
      { providerKind: "cli", executionTransport: "pty-cli" as const },
      { providerKind: "terminal" },
      { providerKind: "cli_agent" },
      { providerKind: "opencode" },
      { providerKind: "opencode:local" },
      { providerKind: "pi" },
      { providerKind: "pi:remote" },
      { providerKind: "terminal:local" },
      { providerKind: "cli_agent:default" },
      { providerKind: "claude", executionTransport: "pty-cli" as const },
    ]) {
      const res = evaluatePlanWorkerEligibility(bad);
      expect(res.eligible).toBe(false);
      expect(res.reason).toContain("N10");
    }

    for (const good of [
      { providerKind: "claude", executionTransport: "sdk" as const },
      { providerKind: "codex", executionTransport: "app-server" as const },
      { providerKind: "acp", executionTransport: "acp" as const },
    ]) {
      expect(evaluatePlanWorkerEligibility(good).eligible).toBe(true);
    }

    // N10 mutation control
    const bypassed = evaluatePlanWorkerEligibility(
      { providerKind: "cli", executionTransport: "pty-cli" },
      { mutationAllowCliWorkerInPlanMode: true },
    );
    expect(bypassed.eligible).toBe(true);

    expect(derivePlanCoverageForProvider("claude")).toBe("MEDIATED_ONLY");
    expect(derivePlanCoverageForProvider("claude", "pty-cli")).toBe("UNKNOWN");
    expect(derivePlanCoverageForProvider("codex")).toBe("UNKNOWN");
    expect(derivePlanCoverageForProvider("acp")).toBe("UNKNOWN");
  });

  it("round-trips PlanSessionSnapshotSchema cleanly", () => {
    const sample = {
      sessionId: "plan-0123456789abcdef",
      projectId: "proj-1",
      threadId: "thread-1",
      workspaceRoot: "D:/workspace",
      planPath: "D:/workspace/specs/012-plan",
      baseCommit: "deadbeef",
      state: "ACTIVE" as const,
      coverageStatus: "MEDIATED_ONLY" as const,
      fencingEpoch: 2,
      violatedPaths: [],
      ledgerSeq: 12,
      ledgerHash: "a".repeat(64),
    };
    const encode = Schema.encodeSync(Schema.fromJsonString(PlanSessionSnapshotSchema));
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(PlanSessionSnapshotSchema));
    expect(decode(encode(sample))).toEqual(sample);
  });
});
