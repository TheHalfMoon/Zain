import { DEFAULT_CLIENT_SETTINGS, EnvironmentId } from "@thehalfmoon/contracts";
import { AsyncResult } from "effect/reactivity";
import * as monaco from "monaco-editor";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { render, stubGlobal } from "../../../test/render";
import { ModelGatewaySettingsSection } from "../settings/ModelGatewaySettings";
import {
  clearEditorCompletionTelemetryForTest,
  setEditorCompletionTelemetryForTest,
} from "./editorCompletionClient";
import MonacoFileEditor, { type MonacoFileEditorHandle } from "./MonacoFileEditor";

const state = vi.hoisted(() => ({
  writeFile: vi.fn(),
  listRoutes: vi.fn(async () => ({
    _tag: "Success" as const,
    value: { routes: [], source: "live" as const },
  })),
}));

vi.mock(import("@thehalfmoon/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.listRoutes) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  setProjectFileQueryData: () => undefined,
  getUnsavedProjectFileQueryData: () => null,
  confirmProjectFileQueryData: () => true,
}));

const environmentId = EnvironmentId.make("z12-browser-env");
const originalFetch = globalThis.fetch.bind(globalThis);

function usingTelemetryCleanup(): Disposable {
  return {
    [Symbol.dispose]() {
      clearEditorCompletionTelemetryForTest();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

function toRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function decodeInitBody(init?: RequestInit): string {
  if (!init?.body) return "";
  if (typeof init.body === "string") return init.body;
  if (ArrayBuffer.isView(init.body)) return new TextDecoder().decode(init.body);
  if (init.body instanceof ArrayBuffer) return new TextDecoder().decode(init.body);
  return "";
}

describe("MonacoLocalFimAndInlineEdit (Z-12 Browser)", () => {
  it("skips FIM fetch when disabled, and debounces + aborts superseded FIM requests when enabled", async () => {
    using _cleanup = usingTelemetryCleanup();
    state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));

    const fimCalls: Array<{
      readonly signal: AbortSignal | null | undefined;
      readonly body: string;
    }> = [];
    let releaseFirstFim: (() => void) | null = null;
    let secondCallResolved = false;

    using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = toRequestUrl(input);
      if (url.endsWith("/api/editor-ai/fim")) {
        const callIndex = fimCalls.length + 1;
        const body = decodeInitBody(init);
        fimCalls.push({ signal: init?.signal, body });
        if (callIndex === 1) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
            releaseFirstFim = resolve;
          });
        } else {
          secondCallResolved = true;
        }
        return new Response(
          JSON.stringify({
            suggestion: "42;",
            skippedReason: null,
            latencyMs: 120,
            p50Ms: 120,
            p95Ms: 120,
            sampleCount: 1,
            autoDisabled: false,
            autoDisabledReason: null,
            routeId: "local:openai-compatible:default",
            model: "qwen2.5-coder:1.5b",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return await originalFetch(input, init);
    });

    const container = document.createElement("div");
    container.style.width = "820px";
    container.style.height = "380px";
    const handleRef: { current: MonacoFileEditorHandle | null } = { current: null };

    await using screen = await render(
      <MonacoFileEditor
        environmentId={environmentId}
        cwd="/workspace"
        relativePath="src/fim.ts"
        contents={"const x = "}
        resolvedTheme="dark"
        wordWrap={false}
        revealLine={null}
        revealRequestId={0}
        localFimEnabled={false}
        onPendingChange={vi.fn()}
        onEditorReadyForTest={(next) => {
          handleRef.current = next;
        }}
      />,
      { container, router: false },
    );

    const editor = monaco.editor.getEditors()[0]!;
    expect(editor).toBeDefined();
    editor.focus();
    editor.setPosition({ lineNumber: 1, column: 11 });
    editor.trigger("keyboard", "type", { text: "1" });
    await editor.getAction("editor.action.inlineSuggest.trigger")?.run();
    expect(handleRef.current?.getValue()).toBe("const x = 1");
    expect(fimCalls.length).toBe(0);

    // Enable local FIM and verify debounced FIM fetch fires cleanly and aborts on superseding edit.
    await screen.rerender(
      <MonacoFileEditor
        environmentId={environmentId}
        cwd="/workspace"
        relativePath="src/fim.ts"
        contents={"const x = "}
        resolvedTheme="dark"
        wordWrap={false}
        revealLine={null}
        revealRequestId={0}
        localFimEnabled={true}
        onPendingChange={vi.fn()}
        onEditorReadyForTest={(next) => {
          handleRef.current = next;
        }}
      />,
    );

    editor.focus();
    editor.trigger("keyboard", "type", { text: "2" });
    await vi.waitFor(() => expect(fimCalls.length).toBe(1), { timeout: 2_500 });
    expect(fimCalls[0]!.signal?.aborted).toBe(false);
    expect(JSON.parse(fimCalls[0]!.body)).toMatchObject({ prefix: "const x = 12" });

    // Typing again while request 1 is still pending must abort request 1's AbortSignal.
    editor.trigger("keyboard", "type", { text: "3" });
    await vi.waitFor(() => expect(fimCalls[0]!.signal?.aborted).toBe(true), { timeout: 2_000 });
    await vi.waitFor(() => expect(secondCallResolved).toBe(true), { timeout: 2_500 });
    await vi.waitFor(
      () => {
        const ghostText = Array.from(
          container.querySelectorAll(".ghost-text-decoration, .ghost-text-decoration-preview"),
        )
          .map((node) => node.textContent ?? "")
          .join("");
        expect(ghostText).toContain("42;");
      },
      { timeout: 2_500 },
    );
    expect(handleRef.current?.getValue()).toBe("const x = 123");
    if (releaseFirstFim) {
      (releaseFirstFim as () => void)();
    }
  });

  it("displays FIM telemetry and GATE-PERF-07 override switch in ModelGatewaySettingsSection", async () => {
    using _cleanup = usingTelemetryCleanup();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      localFimCompletionEnabled: true,
      localFimAllowAboveLatencyThreshold: false,
    });
    setEditorCompletionTelemetryForTest({
      routeId: "local:openai-compatible:default",
      baseUrl: "http://127.0.0.1:11434/v1",
      recommendedModel: "qwen2.5-coder:1.5b",
      fimProbe: "pass",
      thresholdP50Ms: 600,
      p50Ms: 740,
      p95Ms: 980,
      sampleCount: 10,
      autoDisabled: true,
      autoDisabledReason: "Local FIM p50 latency (740 ms) exceeds GATE-PERF-07 threshold (600 ms).",
      loaded: true,
    });

    using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = toRequestUrl(input);
      if (url.endsWith("/api/editor-ai/status")) {
        return new Response(
          JSON.stringify({
            routeId: "local:openai-compatible:default",
            baseUrl: "http://127.0.0.1:11434/v1",
            recommendedModel: "qwen2.5-coder:1.5b",
            fimProbe: "pass",
            thresholdP50Ms: 600,
            p50Ms: 740,
            p95Ms: 980,
            sampleCount: 10,
            autoDisabled: true,
            autoDisabledReason:
              "Local FIM p50 latency (740 ms) exceeds GATE-PERF-07 threshold (600 ms).",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return await originalFetch(input, init);
    });

    await using screen = await render(
      <ModelGatewaySettingsSection environmentId={environmentId} />,
      {
        router: false,
      },
    );

    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("p50 740ms / p95 980ms (10 samples)");
    });
    expect(screen.container.textContent).toContain("Override GATE-PERF-07 latency pause");

    const fimSwitch = page.getByRole("switch", { name: "Enable local FIM tab completion" }).first();
    const overrideSwitch = page
      .getByRole("switch", { name: "Allow local FIM above 600ms p50 threshold" })
      .first();
    await expect.element(fimSwitch).toBeVisible();
    await expect.element(overrideSwitch).toBeVisible();
    await expect.element(overrideSwitch).toHaveAttribute("aria-checked", "false");

    await userEvent.click(overrideSwitch);
    await expect.element(overrideSwitch).toHaveAttribute("aria-checked", "true");
  });

  it("opens inline edit bar, previews diff, keeps buffer intact on Reject, and applies with Monaco undo on Accept", async () => {
    using _cleanup = usingTelemetryCleanup();
    state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));

    using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = toRequestUrl(input);
      if (url.endsWith("/api/editor-ai/inline-edit")) {
        return new Response(
          JSON.stringify({
            replacement: "  return name.toUpperCase();",
            latencyMs: 95,
            routeId: "local:openai-compatible:default",
            model: "qwen2.5-coder:1.5b",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return await originalFetch(input, init);
    });

    const originalText = "export function greet(name: string) {\n  return name;\n}\n";
    const container = document.createElement("div");
    container.style.width = "820px";
    container.style.height = "400px";
    const handleRef: { current: MonacoFileEditorHandle | null } = { current: null };

    await using _screen = await render(
      <MonacoFileEditor
        environmentId={environmentId}
        cwd="/workspace"
        relativePath="src/greet.ts"
        contents={originalText}
        resolvedTheme="dark"
        wordWrap={false}
        revealLine={null}
        revealRequestId={0}
        localFimEnabled={false}
        onPendingChange={vi.fn()}
        onEditorReadyForTest={(next) => {
          handleRef.current = next;
        }}
      />,
      { container, router: false },
    );

    const editor = monaco.editor.getEditors()[0]!;
    expect(editor).toBeDefined();

    // Select line 2 and open Ctrl+K inline edit bar, then Reject -> buffer must stay untouched.
    editor.setSelection(new monaco.Range(2, 1, 2, 15));
    handleRef.current?.openInlineEdit();

    const inputEl = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('[aria-label="Inline edit instruction"]');
      if (!el) throw new Error("Inline edit bar not open yet");
      return el;
    });
    await userEvent.fill(inputEl, "uppercase name");
    const submitBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="inline-edit-submit"]',
    )!;
    await userEvent.click(submitBtn);

    const diffEl = await vi.waitFor(() => {
      const el = document.querySelector('[data-testid="inline-edit-diff-preview"]');
      if (!el) throw new Error("Diff preview not rendered yet");
      return el;
    });
    expect(diffEl.textContent).toContain("-   return name;");
    expect(diffEl.textContent).toContain("+   return name.toUpperCase();");

    await userEvent.click(document.querySelector('[data-testid="inline-edit-reject"]')!);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="monaco-inline-edit-bar"]')).toBeNull();
    });
    expect(handleRef.current?.getValue()).toBe(originalText);

    // Re-open, Accept, verify replacement applied cleanly, then Undo restores originalText.
    editor.setSelection(new monaco.Range(2, 1, 2, 15));
    handleRef.current?.openInlineEdit();
    const input2 = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('[aria-label="Inline edit instruction"]');
      if (!el) throw new Error("Inline edit bar not re-opened");
      return el;
    });
    await userEvent.fill(input2, "uppercase name");
    await userEvent.click(document.querySelector('[data-testid="inline-edit-submit"]')!);
    const acceptBtn = await vi.waitFor(() => {
      const el = document.querySelector('[data-testid="inline-edit-accept"]');
      if (!el) throw new Error("Accept button not rendered yet");
      return el;
    });
    await userEvent.click(acceptBtn);

    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="monaco-inline-edit-bar"]')).toBeNull();
      expect(handleRef.current?.getValue()).toContain("return name.toUpperCase();");
    });

    editor.trigger("test", "undo", null);
    await vi.waitFor(() => {
      expect(handleRef.current?.getValue()).toBe(originalText);
    });
  });
});
