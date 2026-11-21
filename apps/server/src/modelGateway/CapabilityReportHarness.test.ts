// @effect-diagnostics nodeBuiltinImport:off - temp report dir for harness tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  CAPABILITY_REPORT_SCALE,
  PATH_TO_20,
  SCALED_CAPABILITY_FIXTURES,
  contractFixtureTargetCount,
  fixturesByRole,
} from "./CapabilityReportFixtures.ts";
import {
  capabilityReportExitCode,
  runCapabilityReport,
  startCapabilityMockServer,
} from "./CapabilityReportHarness.ts";

describe("Z-11 CapabilityReportFixtures", () => {
  it("ships a SCALED set of at least 8 fixtures covering core roles", () => {
    expect(SCALED_CAPABILITY_FIXTURES.length).toBeGreaterThanOrEqual(8);
    expect(SCALED_CAPABILITY_FIXTURES.length).toBe(CAPABILITY_REPORT_SCALE.shipped);
    expect(CAPABILITY_REPORT_SCALE.note).toBe("SCALED");

    const byRole = fixturesByRole();
    expect(byRole.chat.length).toBeGreaterThanOrEqual(2);
    expect(byRole.tool_calls.length).toBeGreaterThanOrEqual(2);
    expect(byRole.json_schema.length).toBeGreaterThanOrEqual(2);
  });

  it("documents a clear path from scaled count to contract target 20", () => {
    expect(contractFixtureTargetCount()).toBe(CAPABILITY_REPORT_SCALE.contractTarget);
    expect(SCALED_CAPABILITY_FIXTURES.length + PATH_TO_20.length).toBe(20);
    expect(PATH_TO_20.length).toBeGreaterThan(0);
  });
});

describe("Z-11 CapabilityReportHarness", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs the scaled fixture set against the mock server and writes CSV/JSON", async () => {
    const outDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "z11-cap-report-"));
    tempDirs.push(outDir);

    const summary = await runCapabilityReport({
      outDir,
      timeoutMs: 1_000,
      runId: "test-run",
    });

    expect(summary.mode).toBe("mock");
    expect(summary.scale).toBe("SCALED");
    expect(summary.fixtureCount).toBe(SCALED_CAPABILITY_FIXTURES.length);
    expect(summary.matched).toBe(summary.fixtureCount);
    expect(summary.mismatched).toBe(0);
    expect(capabilityReportExitCode(summary)).toBe(0);

    expect(NodeFS.existsSync(summary.csvPath)).toBe(true);
    expect(NodeFS.existsSync(summary.jsonPath)).toBe(true);

    const csv = NodeFS.readFileSync(summary.csvPath, "utf8");
    expect(csv).toContain("tool_calls_forced");
    expect(csv).toContain("json_schema_strict");
    expect(csv).toContain("chat_echo");

    const json = JSON.parse(NodeFS.readFileSync(summary.jsonPath, "utf8")) as {
      pathTo20: unknown[];
      fixtureCount: number;
    };
    expect(json.fixtureCount).toBe(12);
    expect(json.pathTo20).toHaveLength(PATH_TO_20.length);
  });

  it("starts a mock server that answers chat/completions", async () => {
    const mock = await startCapabilityMockServer();
    try {
      const response = await fetch(`${mock.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-zain-fixture-behavior": "chat_ok",
        },
        body: JSON.stringify({
          model: "m",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(response.ok).toBe(true);
      const json = (await response.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(json.choices[0]?.message.content.length).toBeGreaterThan(0);
    } finally {
      await mock.close();
    }
  });

  it("fails closed when live base-url is unreachable (no paid fallback)", async () => {
    const outDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "z11-cap-live-"));
    tempDirs.push(outDir);

    const summary = await runCapabilityReport({
      outDir,
      baseUrl: "http://127.0.0.1:9",
      timeoutMs: 80,
      runId: "unreachable",
      fixtures: SCALED_CAPABILITY_FIXTURES.filter((f) => f.expectPass).slice(0, 2),
    });

    expect(summary.mode).toBe("live");
    expect(summary.passCount).toBe(0);
    expect(summary.mismatched).toBeGreaterThan(0);
    expect(capabilityReportExitCode(summary)).toBe(1);
  });
});
