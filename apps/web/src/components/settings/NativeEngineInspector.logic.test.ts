import type { NativeEngineSwarmNode } from "@thehalfmoon/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applySwarmStreamDelta,
  computeSwarmDagLevels,
  EMPTY_NATIVE_ENGINE_SNAPSHOT,
  formatContextUtilization,
} from "./NativeEngineInspector.logic";

function buildSwarmNodes(count: number): ReadonlyArray<NativeEngineSwarmNode> {
  return Array.from({ length: count }, (_, i) => ({
    id: `agent-${String(i).padStart(2, "0")}`,
    content: `Execute task slice ${i} with Core verification`,
    status: "pending",
    priority: i % 3 === 0 ? "high" : "medium",
    assignedTo: `worker-${i}`,
    blockedBy: i >= 5 ? [`agent-${String(i - 5).padStart(2, "0")}`] : [],
    fileScope: [`apps/server/src/mod-${i}.ts`],
    updatedAtMs: 1_000,
  }));
}

function nowMs(): number {
  // oxlint-disable-next-line zain/no-wall-clock-in-tests -- Wave J-5 25-agent swarm stream frame-budget benchmark.
  return performance.now();
}

describe("NativeEngineInspector logic", () => {
  it("groups acyclic Swarm DAG nodes into topological stages and isolates cycles", () => {
    const nodes: ReadonlyArray<NativeEngineSwarmNode> = [
      {
        id: "t1",
        content: "Design",
        status: "completed",
        priority: "high",
        blockedBy: [],
        fileScope: [],
      },
      {
        id: "t2",
        content: "Backend",
        status: "in_progress",
        priority: "high",
        blockedBy: ["t1"],
        fileScope: ["apps/server/src/a.ts"],
      },
      {
        id: "t3",
        content: "Frontend",
        status: "pending",
        priority: "medium",
        blockedBy: ["t1"],
        fileScope: ["apps/web/src/b.tsx"],
      },
      {
        id: "t4",
        content: "Verify",
        status: "pending",
        priority: "high",
        blockedBy: ["t2", "t3"],
        fileScope: [],
      },
    ];
    const columns = computeSwarmDagLevels(nodes);
    expect(columns.map((c) => c.nodes.map((n) => n.id))).toEqual([["t1"], ["t2", "t3"], ["t4"]]);
    expect(columns.every((c) => !c.isFallbackCycle)).toBe(true);

    const cyclic: ReadonlyArray<NativeEngineSwarmNode> = [
      { ...nodes[0]!, id: "c1", blockedBy: ["c2"] },
      { ...nodes[0]!, id: "c2", blockedBy: ["c1"] },
    ];
    const cyclicCols = computeSwarmDagLevels(cyclic);
    expect(cyclicCols).toHaveLength(1);
    expect(cyclicCols[0]?.isFallbackCycle).toBe(true);
    expect(cyclicCols[0]?.nodes.map((n) => n.id)).toEqual(["c1", "c2"]);
  });

  it("formats context utilization bounds and fallback empty snapshot safely", () => {
    expect(EMPTY_NATIVE_ENGINE_SNAPSHOT.daemonRunning).toBe(false);
    expect(formatContextUtilization(23_000, 128_000).tone).toBe("default");
    expect(formatContextUtilization(102_400, 128_000).tone).toBe("warning");
    expect(formatContextUtilization(120_000, 128_000).tone).toBe("danger");
    expect(formatContextUtilization(Number.NaN, 0).pct).toBe(0);
  });

  it("streams 25 concurrent swarm agents across 100 updates within 16.67 ms frame budget (0 dropped frames)", () => {
    let nodes = buildSwarmNodes(25);
    const frameTimesMs: number[] = [];
    const totalStart = nowMs();

    for (let tick = 0; tick < 100; tick++) {
      const t0 = nowMs();
      const targetId = `agent-${String(tick % 25).padStart(2, "0")}`;
      const previousRef = nodes[0]!;
      nodes = applySwarmStreamDelta(nodes, [
        {
          id: targetId,
          status: tick >= 50 ? "completed" : "in_progress",
          updatedAtMs: 2_000 + tick,
        },
      ]);
      const levels = computeSwarmDagLevels(nodes);
      expect(levels).toHaveLength(5);
      if (targetId !== "agent-00") {
        expect(nodes[0]).toBe(previousRef);
      }
      frameTimesMs.push(nowMs() - t0);
    }

    const totalMs = nowMs() - totalStart;
    const maxFrameMs = Math.max(...frameTimesMs);
    const droppedFrames = frameTimesMs.filter((ms) => ms >= 16.67).length;

    console.info(
      `WAVE_J5_UI_BENCHMARK: agents=25 ticks=100 total_ms=${totalMs.toFixed(3)} max_frame_ms=${maxFrameMs.toFixed(3)} dropped_frames=${droppedFrames}`,
    );

    expect(droppedFrames).toBe(0);
    expect(maxFrameMs).toBeLessThan(16.67);
  });
});
