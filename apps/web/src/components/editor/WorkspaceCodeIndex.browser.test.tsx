import {
  EnvironmentId,
  ThreadId,
  type CodeIndexLanguage,
  type CodeIndexSymbol,
  type ProjectReadFileResult,
} from "@thehalfmoon/contracts";
import { AsyncResult } from "effect/reactivity";
import * as monaco from "monaco-editor";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import FilePreviewPanel from "../files/FilePreviewPanel";
import MonacoFileEditor from "./MonacoFileEditor";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  optimistic: null as ProjectReadFileResult | null,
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
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.writeFile) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("../files/FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: () => ({
    data: state.file,
    error: null,
    isPending: false,
    readError: null,
    isNotFile: false,
    isFile: true,
    refresh: vi.fn(),
  }),
  getOptimisticProjectFileQueryData: () => state.optimistic,
  getUnsavedProjectFileQueryData: () => null,
  setProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
    contents: string,
  ) => {
    state.optimistic = { relativePath, contents, truncated: false, byteLength: contents.length };
  },
  confirmProjectFileQueryData: () => true,
}));

const environmentId = EnvironmentId.make("z28-browser-env");
const threadRef = { environmentId, threadId: ThreadId.make("z28-thread") };
const originalFetch = globalThis.fetch.bind(globalThis);

function toRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function decodeJsonBody(init?: RequestInit): Record<string, unknown> {
  let raw = "";
  if (typeof init?.body === "string") raw = init.body;
  else if (ArrayBuffer.isView(init?.body)) raw = new TextDecoder().decode(init.body);
  else if (init?.body instanceof ArrayBuffer) raw = new TextDecoder().decode(init.body);
  if (!raw.trim()) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function setupLocalStorage(): Disposable {
  const keys = ["zain.fileExplorerOpen", "zain.renderMarkdown", "zain.codeEditorSurface"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem("zain.fileExplorerOpen", "false");
  localStorage.setItem("zain.renderMarkdown", "false");
  localStorage.setItem("zain.codeEditorSurface", JSON.stringify("monaco"));
  state.optimistic = null;
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  return {
    [Symbol.dispose]() {
      for (const [index, key] of keys.entries()) {
        const prev = previous[index];
        if (prev == null) localStorage.removeItem(key);
        else localStorage.setItem(key, prev);
      }
    },
  };
}

describe("Wave 2C-10: Monaco DocumentSymbolProvider & WorkspaceCodeIndexModal", () => {
  it("registers target-scoped DocumentSymbolProvider across TS, Python, Rust, Go, and C#, triggers Ctrl+S updates, and handles Ctrl+T", async () => {
    using _storage = setupLocalStorage();

    const cases: ReadonlyArray<{
      readonly relativePath: string;
      readonly monacoLang: string;
      readonly indexLang: CodeIndexLanguage;
      readonly code: string;
      readonly symbol: CodeIndexSymbol;
    }> = [
      {
        relativePath: "src/example.ts",
        monacoLang: "typescript",
        indexLang: "typescript",
        code: "export function greetUser(): string {\n  return 'hi';\n}\n",
        symbol: {
          name: "greetUser",
          kind: "function",
          language: "typescript",
          relativePath: "src/example.ts",
          startLine: 1,
          endLine: 3,
          startColumn: 1,
          endColumn: 2,
          signature: "export function greetUser(): string",
          containerName: null,
        },
      },
      {
        relativePath: "py/worker.py",
        monacoLang: "python",
        indexLang: "python",
        code: "def run_worker():\n    return 1\n",
        symbol: {
          name: "run_worker",
          kind: "function",
          language: "python",
          relativePath: "py/worker.py",
          startLine: 1,
          endLine: 2,
          startColumn: 1,
          endColumn: 12,
          signature: "def run_worker():",
          containerName: null,
        },
      },
      {
        relativePath: "rs/engine.rs",
        monacoLang: "rust",
        indexLang: "rust",
        code: "pub fn build_chunk() -> usize { 1 }\n",
        symbol: {
          name: "build_chunk",
          kind: "function",
          language: "rust",
          relativePath: "rs/engine.rs",
          startLine: 1,
          endLine: 1,
          startColumn: 1,
          endColumn: 36,
          signature: "pub fn build_chunk() -> usize",
          containerName: null,
        },
      },
      {
        relativePath: "go/router.go",
        monacoLang: "go",
        indexLang: "go",
        code: "package router\nfunc RouteRequest() {}\n",
        symbol: {
          name: "RouteRequest",
          kind: "function",
          language: "go",
          relativePath: "go/router.go",
          startLine: 2,
          endLine: 2,
          startColumn: 1,
          endColumn: 22,
          signature: "func RouteRequest()",
          containerName: null,
        },
      },
      {
        relativePath: "cs/Program.cs",
        monacoLang: "csharp",
        indexLang: "csharp",
        code: "public class AppHost { }\n",
        symbol: {
          name: "AppHost",
          kind: "class",
          language: "csharp",
          relativePath: "cs/Program.cs",
          startLine: 1,
          endLine: 1,
          startColumn: 1,
          endColumn: 24,
          signature: "public class AppHost",
          containerName: null,
        },
      },
    ];

    const fileSymbolRequests: Array<{ cwd?: string; relativePath?: string }> = [];
    const updateRequests: Array<{ cwd?: string; relativePaths?: ReadonlyArray<string> }> = [];

    using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = toRequestUrl(input);
      if (url.endsWith("/api/code-index/file-symbols")) {
        const body = decodeJsonBody(init) as {
          cwd?: string;
          relativePath?: string;
        };
        fileSymbolRequests.push(body);
        const match = cases.find((item) => item.relativePath === body.relativePath);
        return new Response(
          JSON.stringify({
            relativePath: body.relativePath ?? "",
            language: match?.indexLang ?? null,
            symbols: match ? [match.symbol] : [],
            elapsedMs: 1.5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/code-index/update")) {
        const body = decodeJsonBody(init) as {
          cwd?: string;
          relativePaths?: ReadonlyArray<string>;
        };
        updateRequests.push(body);
        return new Response(
          JSON.stringify({
            cwd: body.cwd ?? "/workspace",
            updatedFileCount: body.relativePaths?.length ?? 0,
            removedFileCount: 0,
            symbolCount: 1,
            elapsedMs: 2.0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return await originalFetch(input, init);
    });

    const registeredProviders: Array<{
      languageId: string;
      provider: monaco.languages.DocumentSymbolProvider;
    }> = [];
    const registerSpy = vi.spyOn(monaco.languages, "registerDocumentSymbolProvider");
    registerSpy.mockImplementation((languageSelector, provider) => {
      const langId =
        typeof languageSelector === "string"
          ? languageSelector
          : Array.isArray(languageSelector)
            ? String(languageSelector[0])
            : typeof languageSelector === "object" &&
                languageSelector !== null &&
                "language" in languageSelector &&
                typeof languageSelector.language === "string"
              ? languageSelector.language
              : "";
      registeredProviders.push({ languageId: langId, provider });
      return { dispose: () => undefined };
    });

    try {
      for (const item of cases) {
        registeredProviders.length = 0;
        const onOpenWorkspaceSymbolSearch = vi.fn();
        const container = document.createElement("div");
        container.style.width = "760px";
        container.style.height = "380px";

        await using _screen = await render(
          <MonacoFileEditor
            key={item.relativePath}
            environmentId={environmentId}
            cwd="/workspace"
            relativePath={item.relativePath}
            contents={item.code}
            resolvedTheme="dark"
            wordWrap={false}
            revealLine={null}
            revealRequestId={0}
            onPendingChange={vi.fn()}
            onOpenWorkspaceSymbolSearch={onOpenWorkspaceSymbolSearch}
          />,
          { container, router: false },
        );

        const reg = await vi.waitFor(() => {
          const found = registeredProviders.find((entry) => entry.languageId === item.monacoLang);
          if (!found) throw new Error(`Missing symbol provider for ${item.monacoLang}`);
          return found;
        });

        const model = monaco.editor
          .getModels()
          .find((candidate) => candidate.uri.path.endsWith(`/${item.relativePath}`));
        expect(model).toBeDefined();

        const tokenSource = new monaco.CancellationTokenSource();
        const symbols = await reg.provider.provideDocumentSymbols(model!, tokenSource.token);
        expect(symbols).toHaveLength(1);
        expect(symbols?.[0]?.name).toBe(item.symbol.name);
        expect(fileSymbolRequests.some((req) => req.relativePath === item.relativePath)).toBe(true);

        // Foreign model URIs must be ignored without firing /api/code-index/file-symbols.
        const countBeforeForeign = fileSymbolRequests.length;
        const foreignModel = monaco.editor.createModel(
          "const ignored = 1;",
          item.monacoLang,
          monaco.Uri.from({ scheme: "zain-workspace", path: "/foreign/repo/other.ts" }),
        );
        try {
          const foreignSymbols = await reg.provider.provideDocumentSymbols(
            foreignModel,
            tokenSource.token,
          );
          expect(foreignSymbols).toEqual([]);
          expect(fileSymbolRequests).toHaveLength(countBeforeForeign);
        } finally {
          tokenSource.dispose();
          foreignModel.dispose();
        }

        if (item.relativePath === "src/example.ts") {
          const editor = monaco.editor.getEditors()[0]!;
          expect(editor).toBeDefined();
          await editor.getAction("zain.openWorkspaceSymbolSearch")?.run();
          expect(onOpenWorkspaceSymbolSearch).toHaveBeenCalledTimes(1);

          await editor.getAction("zain.saveCurrentFile")?.run();
          await vi.waitFor(() =>
            expect(
              updateRequests.some(
                (req) => req.cwd === "/workspace" && req.relativePaths?.includes("src/example.ts"),
              ),
            ).toBe(true),
          );
        }
      }
    } finally {
      registerSpy.mockRestore();
    }
  });

  it("opens WorkspaceCodeIndexModal from FilePreviewPanel toolbar, searches symbols/text/context, rebuilds, and navigates on click", async () => {
    using _storage = setupLocalStorage();

    state.file = {
      relativePath: "src/service.ts",
      contents: "export class UserDirectory {}\n",
      byteLength: 30,
      truncated: false,
    };

    const requests: Array<string> = [];
    const onOpenFile = vi.fn();

    using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = toRequestUrl(input);
      requests.push(url);
      if (url.includes("/api/code-index/status")) {
        return new Response(
          JSON.stringify({
            cwd: "/workspace",
            indexed: true,
            indexingInProgress: false,
            candidateFileCount: 7,
            parseableFileCount: 7,
            indexedFileCount: 7,
            symbolCount: 16,
            watcherActive: true,
            ripgrepAvailable: true,
            lastFullBuildMs: 42.1,
            lastIncrementalUpdateMs: null,
            lastUpdatedAtIso: "2026-12-04T12:00:00.000Z",
            embeddingsStatus: "deferred_adr_006",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/code-index/search-symbols")) {
        const body = decodeJsonBody(init) as { query?: string };
        const q = (body.query ?? "").toLowerCase();
        const allSymbols: Array<CodeIndexSymbol> = [
          {
            name: "UserDirectory",
            kind: "class",
            language: "typescript",
            relativePath: "src/service.ts",
            startLine: 1,
            endLine: 1,
            startColumn: 1,
            endColumn: 28,
            signature: "export class UserDirectory",
            containerName: null,
          },
          {
            name: "LocalRouter",
            kind: "struct",
            language: "go",
            relativePath: "go/router.go",
            startLine: 10,
            endLine: 14,
            startColumn: 1,
            endColumn: 2,
            signature: "type LocalRouter struct",
            containerName: null,
          },
        ];
        return new Response(
          JSON.stringify({
            symbols: allSymbols.filter((s) => !q || s.name.toLowerCase().includes(q)),
            truncated: false,
            elapsedMs: 1.8,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/code-index/search-text")) {
        return new Response(
          JSON.stringify({
            matches: [
              {
                relativePath: "py/worker.py",
                lineNumber: 7,
                columnStart: 5,
                columnEnd: 17,
                lineText: "def process_router(path):",
                submatches: [{ start: 4, end: 16 }],
              },
            ],
            truncated: false,
            elapsedMs: 2.3,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/code-index/retrieve-context")) {
        return new Response(
          JSON.stringify({
            cwd: "/workspace",
            chunks: [
              {
                relativePath: "rs/engine.rs",
                startLine: 12,
                endLine: 20,
                symbolName: "allocate_chunk",
                symbolKind: "function",
                snippet: "pub fn allocate_chunk() -> usize { 1 }",
                estimatedTokens: 140,
                reason: "symbol_match",
              },
            ],
            formattedPromptBlock: "rs/engine.rs:12-20",
            budgetTokensUsed: 140,
            budgetTokensLimit: 4000,
            elapsedMs: 3.1,
            embeddingsStatus: "deferred_adr_006",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/code-index/build")) {
        return new Response(
          JSON.stringify({
            cwd: "/workspace",
            candidateFileCount: 7,
            parseableFileCount: 7,
            indexedFileCount: 7,
            symbolCount: 16,
            skippedUnchangedCount: 0,
            excludedIgnoredCount: 1,
            elapsedMs: 35.0,
            embeddingsStatus: "deferred_adr_006",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/code-index/file-symbols")) {
        return new Response(
          JSON.stringify({
            relativePath: "src/service.ts",
            language: "typescript",
            symbols: [],
            elapsedMs: 1.0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/.well-known/zain/")) {
        return new Response("{}", {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return await originalFetch(input, init);
    });

    const container = document.createElement("div");
    container.style.width = "960px";
    container.style.height = "540px";

    await using _screen = await render(
      <FilePreviewPanel
        environmentId={environmentId}
        cwd="/workspace"
        projectName="Zain"
        relativePath="src/service.ts"
        threadRef={threadRef}
        composerDraftTarget={threadRef}
        keybindings={[]}
        availableEditors={[]}
        openInShortcutEnabled={false}
        revealLine={null}
        revealRequestId={0}
        onOpenFile={onOpenFile}
        onNavigateFolder={vi.fn()}
        folderTrail={undefined}
        onPendingChange={vi.fn()}
        selectedFilePending={false}
        workspaceMutationId={null}
      />,
      { container, router: false },
    );

    const openButton = page.getByTestId("workspace-code-index-open-button");
    await expect.element(openButton).toBeVisible();
    await userEvent.click(openButton);

    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="workspace-code-index-modal"]')).not.toBeNull();
    });
    expect(
      document.querySelector('[data-testid="workspace-code-index-embeddings-badge"]')?.textContent,
    ).toContain("Embeddings: Deferred (ADR-006)");
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="workspace-code-index-status-summary"]')?.textContent,
      ).toContain("7 files, 16 symbols (watcher live)");
    });

    await vi.waitFor(() => {
      const items = document.querySelectorAll('[data-testid="workspace-code-index-result-item"]');
      expect(items.length).toBeGreaterThanOrEqual(2);
    });

    const queryInput = document.querySelector<HTMLInputElement>(
      '[data-testid="workspace-code-index-query-input"]',
    )!;
    await userEvent.fill(queryInput, "Router");

    await userEvent.click(
      document.querySelector<HTMLElement>('[data-testid="workspace-code-index-tab-text"]')!,
    );
    await vi.waitFor(() => {
      const textContent = document.querySelector(
        '[data-testid="workspace-code-index-modal"]',
      )?.textContent;
      expect(textContent).toContain("py/worker.py:7");
    });

    await userEvent.click(
      document.querySelector<HTMLElement>('[data-testid="workspace-code-index-tab-context"]')!,
    );
    await vi.waitFor(() => {
      const modalText = document.querySelector(
        '[data-testid="workspace-code-index-modal"]',
      )?.textContent;
      expect(modalText).toContain("rs/engine.rs:12");
      expect(modalText).toContain("140 / 4000 tokens");
    });

    await userEvent.click(
      document.querySelector<HTMLElement>('[data-testid="workspace-code-index-rebuild-button"]')!,
    );
    await vi.waitFor(() =>
      expect(requests.some((u) => u.endsWith("/api/code-index/build"))).toBe(true),
    );

    await userEvent.click(
      document.querySelector<HTMLElement>('[data-testid="workspace-code-index-tab-symbols"]')!,
    );
    const goResult = await vi.waitFor(() => {
      const buttons = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[data-testid="workspace-code-index-result-item"]',
        ),
      );
      const target = buttons.find((btn) => btn.textContent?.includes("go/router.go:10"));
      if (!target) throw new Error("Expected LocalRouter symbol row");
      return target;
    });
    await userEvent.click(goResult);

    expect(onOpenFile).toHaveBeenCalledWith("go/router.go");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="workspace-code-index-modal"]')).toBeNull();
    });
  });
});
