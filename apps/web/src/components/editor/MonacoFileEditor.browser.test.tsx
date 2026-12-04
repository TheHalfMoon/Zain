import { EnvironmentId, ProjectId, type CodeReviewFinding } from "@thehalfmoon/contracts";
import { AsyncResult } from "effect/reactivity";
import * as monaco from "monaco-editor";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { MonacoFileEditorHandle } from "./MonacoFileEditor";

const state = vi.hoisted(() => ({
  optimistic: null as string | null,
  writeFile: vi.fn(),
}));

vi.mock(import("@thehalfmoon/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  setProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    _relativePath: string,
    contents: string,
  ) => {
    state.optimistic = contents;
  },
  getUnsavedProjectFileQueryData: () => null,
  confirmProjectFileQueryData: () => true,
}));

import MonacoFileEditor from "./MonacoFileEditor";

const environmentId = EnvironmentId.make("monaco-test-env");

function buildLargeTsBuffer(targetBytes: number): string {
  const sampleLine = "export const sampleValue = 42; // Zain Monaco EDIT-01 benchmark line\n";
  const repeatCount = Math.ceil(targetBytes / sampleLine.length);
  return sampleLine.repeat(repeatCount);
}

describe("MonacoFileEditor (Z-20 / F-17 / EDIT-01)", () => {
  it("mounts under CSP-clean workers, saves edits, and beats the 1000ms EDIT-01 5MB benchmark", async () => {
    state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
    state.optimistic = null;

    const container = document.createElement("div");
    container.style.width = "800px";
    container.style.height = "420px";
    const handleRef: { current: MonacoFileEditorHandle | null } = { current: null };

    await using _screen = await render(
      <MonacoFileEditor
        environmentId={environmentId}
        cwd="/workspace"
        relativePath="src/example.ts"
        contents={"const a = 1;\n"}
        resolvedTheme="dark"
        wordWrap={false}
        revealLine={null}
        revealRequestId={0}
        onPendingChange={vi.fn()}
        onEditorReadyForTest={(next) => {
          handleRef.current = next;
        }}
      />,
      { container, router: false },
    );

    expect(handleRef.current).not.toBeNull();
    expect(
      typeof (globalThis as { MonacoEnvironment?: { getWorker?: unknown } }).MonacoEnvironment
        ?.getWorker,
    ).toBe("function");

    handleRef.current?.applyTextEditForBenchmark("const a = 2;\n");
    handleRef.current?.flushSave();

    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(1));
    expect(state.writeFile).toHaveBeenCalledWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "src/example.ts",
        contents: "const a = 2;\n",
      },
    });

    // EDIT-01: 5 MB buffer open, edit, and save flush must complete <= 1000 ms.
    state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
    const fiveMbText = buildLargeTsBuffer(5 * 1024 * 1024);
    const benchContainer = document.createElement("div");
    benchContainer.style.width = "900px";
    benchContainer.style.height = "500px";
    const benchHandleRef: { current: MonacoFileEditorHandle | null } = { current: null };

    // oxlint-disable-next-line zain/no-wall-clock-in-tests -- EDIT-01 qualifies Chromium Monaco 5 MB open+edit+save latency against the 1000 ms budget.
    const benchStart = performance.now();
    await using _benchScreen = await render(
      <MonacoFileEditor
        environmentId={environmentId}
        cwd="/workspace"
        relativePath="src/large-benchmark.ts"
        contents={fiveMbText}
        byteLength={fiveMbText.length}
        resolvedTheme="dark"
        wordWrap={false}
        revealLine={null}
        revealRequestId={0}
        onPendingChange={vi.fn()}
        onEditorReadyForTest={(next) => {
          benchHandleRef.current = next;
        }}
      />,
      { container: benchContainer, router: false },
    );
    expect(benchHandleRef.current).not.toBeNull();
    const updatedLargeText = `// edited header\n${fiveMbText}`;
    benchHandleRef.current?.applyTextEditForBenchmark(updatedLargeText);
    benchHandleRef.current?.flushSave();
    await vi.waitFor(() => expect(state.writeFile).toHaveBeenCalledTimes(1));
    // oxlint-disable-next-line zain/no-wall-clock-in-tests -- paired end measurement for EDIT-01 latency gate.
    const elapsedMs = Math.round((performance.now() - benchStart) * 100) / 100;

    console.info(`Z20_MONACO_5MB_EDIT01_MS=${elapsedMs}; bytes=${fiveMbText.length}`);
    expect(elapsedMs).toBeLessThanOrEqual(1000);
  });

  it("enforces read-only mode with banner when file exceeds 50 MB", async () => {
    state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
    const container = document.createElement("div");
    container.style.width = "700px";
    container.style.height = "360px";
    const handleRef: { current: MonacoFileEditorHandle | null } = { current: null };

    await using screen = await render(
      <MonacoFileEditor
        environmentId={environmentId}
        cwd="/workspace"
        relativePath="src/huge.ts"
        contents={"export const truncatedHead = true;\n"}
        byteLength={52 * 1024 * 1024}
        resolvedTheme="light"
        wordWrap={false}
        revealLine={null}
        revealRequestId={0}
        onPendingChange={vi.fn()}
        onEditorReadyForTest={(next) => {
          handleRef.current = next;
        }}
      />,
      { container, router: false },
    );

    const banner = screen.getByTestId("monaco-readonly-50mb-banner");
    await expect.element(banner).toBeVisible();
    expect(handleRef.current?.isReadOnly()).toBe(true);
    handleRef.current?.applyTextEditForBenchmark("mutated");
    handleRef.current?.flushSave();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it("binds Code Review markers to the model and re-anchors line numbers on edits", async () => {
    state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
    const sourceLines = [
      "export function demo() {",
      "  const step1 = 1;",
      "  const step2 = 2;",
      "  const beforeLine = 3;",
      "  const riskyTarget = unsafeCall();",
      "  const afterLine = 4;",
      "  return riskyTarget;",
      "}",
      "",
    ];
    const initialSource = sourceLines.join("\n");

    const finding: CodeReviewFinding = {
      findingId: "finding-monaco-1",
      runId: "run-monaco-1",
      projectId: ProjectId.make("proj-monaco"),
      fingerprint: "fp-monaco-1",
      path: "src/reviewTarget.ts",
      startLine: 5,
      endLine: 5,
      category: "security",
      severity: "critical",
      confidence: 0.96,
      content: "Avoid `unsafeCall()` [OWASP](https://owasp.org)",
      anchor: {
        blobOid: "blob-1",
        startLine: 5,
        endLine: 5,
        targetLines: ["  const riskyTarget = unsafeCall();"],
        contextBefore: ["  const step2 = 2;", "  const beforeLine = 3;"],
        contextAfter: ["  const afterLine = 4;", "  return riskyTarget;"],
      },
      rule: { source: "project", pattern: "src/**/*.ts" },
      producer: {
        mode: "delegated",
        routeId: "local:ollama",
        modelId: "qwen2.5-coder:14b",
        groupId: "g1",
      },
      state: "OPEN",
      previouslyDismissedId: null,
      createdAt: "2026-12-04T00:00:00.000Z" as CodeReviewFinding["createdAt"],
    };

    const container = document.createElement("div");
    container.style.width = "700px";
    container.style.height = "360px";
    const handleRef: { current: MonacoFileEditorHandle | null } = { current: null };

    await using _screen = await render(
      <MonacoFileEditor
        environmentId={environmentId}
        cwd="/workspace"
        relativePath="src/reviewTarget.ts"
        contents={initialSource}
        resolvedTheme="dark"
        wordWrap={false}
        revealLine={5}
        revealRequestId={1}
        findings={[finding]}
        onPendingChange={vi.fn()}
        onEditorReadyForTest={(next) => {
          handleRef.current = next;
        }}
      />,
      { container, router: false },
    );

    const initialMarkers = monaco.editor.getModelMarkers({ owner: "zain-code-review" });
    expect(initialMarkers.length).toBe(1);
    expect(initialMarkers[0]?.startLineNumber).toBe(5);

    const shiftedLines = ["// header 1", "// header 2", "// header 3", ...sourceLines];
    handleRef.current?.applyTextEditForBenchmark(shiftedLines.join("\n"));

    await vi.waitFor(() => {
      const movedMarkers = monaco.editor.getModelMarkers({ owner: "zain-code-review" });
      expect(movedMarkers[0]?.startLineNumber).toBe(8);
    });
    expect(handleRef.current?.getMarkerPositions()).toEqual([
      { findingCode: "finding-monaco-1", startLine: 8, endLine: 8 },
    ]);
  });

  it("relocates shifted findings on clean open, ignores stale echo during typing, and preserves buffer on theme toggle", async () => {
    state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
    const shiftedInitial = [
      "// disk line 1",
      "// disk line 2",
      "export function cleanOpenTarget() {",
      "  const beforeLine = 3;",
      "  const riskyTarget = unsafeCall();",
      "  const afterLine = 4;",
      "  return riskyTarget;",
      "}",
      "",
    ].join("\n");

    const diskShiftedFinding: CodeReviewFinding = {
      findingId: "finding-disk-shift",
      runId: "run-disk-shift",
      projectId: ProjectId.make("proj-monaco"),
      fingerprint: "fp-disk-shift",
      path: "src/cleanShift.ts",
      startLine: 3,
      endLine: 3,
      category: "security",
      severity: "high",
      confidence: 0.9,
      content: "Relocate on clean open.",
      anchor: {
        blobOid: "blob-old",
        startLine: 3,
        endLine: 3,
        targetLines: ["  const riskyTarget = unsafeCall();"],
        contextBefore: ["  const beforeLine = 3;"],
        contextAfter: ["  const afterLine = 4;"],
      },
      rule: { source: "project", pattern: "src/**/*.ts" },
      producer: {
        mode: "delegated",
        routeId: "local:ollama",
        modelId: "qwen2.5-coder:14b",
        groupId: "g1",
      },
      state: "OPEN",
      previouslyDismissedId: null,
      createdAt: "2026-12-04T00:00:00.000Z" as CodeReviewFinding["createdAt"],
    };

    const container = document.createElement("div");
    container.style.width = "700px";
    container.style.height = "360px";
    const handleRef: { current: MonacoFileEditorHandle | null } = { current: null };

    await using screen = await render(
      <MonacoFileEditor
        key="src/cleanShift.ts"
        environmentId={environmentId}
        cwd="/workspace"
        relativePath="src/cleanShift.ts"
        contents={shiftedInitial}
        resolvedTheme="dark"
        wordWrap={false}
        revealLine={null}
        revealRequestId={0}
        findings={[diskShiftedFinding]}
        onPendingChange={vi.fn()}
        onEditorReadyForTest={(next) => {
          handleRef.current = next;
        }}
      />,
      { container, router: false },
    );

    // [P2]: Clean open (!isDirty) immediately relocates finding from line 3 to line 5.
    expect(handleRef.current?.getMarkerPositions()).toEqual([
      { findingCode: "finding-disk-shift", startLine: 5, endLine: 5 },
    ]);

    // [P1] + [P2]: Rapid edit followed by stale parent prop echo + resolvedTheme toggle preserves edited buffer without remounting.
    const firstHandle = handleRef.current;
    handleRef.current?.applyTextEditForBenchmark("const typed = 123;\n");
    await screen.rerender(
      <MonacoFileEditor
        key="src/cleanShift.ts"
        environmentId={environmentId}
        cwd="/workspace"
        relativePath="src/cleanShift.ts"
        contents={"const typed = 12;\n"}
        resolvedTheme="light"
        wordWrap={true}
        revealLine={null}
        revealRequestId={0}
        findings={[diskShiftedFinding]}
        onPendingChange={vi.fn()}
        onEditorReadyForTest={(next) => {
          handleRef.current = next;
        }}
      />,
    );
    expect(handleRef.current).toBe(firstHandle);
    expect(handleRef.current?.getValue()).toBe("const typed = 123;\n");
  });
});
