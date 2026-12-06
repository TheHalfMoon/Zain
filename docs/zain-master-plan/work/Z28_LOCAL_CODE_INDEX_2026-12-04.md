# Z-28: Local-Only Code Index & GATE-CTX-01 50,000-File Offline Benchmark

- **Date:** `2026-12-04` (completed & verified `2026-12-07`)
- **Branch:** `build/first-working` (above `0b7e3238`)
- **Tasks:** `Z-28` (`IN_PROGRESS`; implementation, tests, `GATE-CTX-01` 50k benchmark, and `IRP-1` Round 2 passed; `DONE` held solely on upstream `F-17, Z-11` reaching `DONE`), `CAP-07` (`BUILT_UNQUALIFIED`), `GATE-CTX-01` (`MET` in substance; registry held `NOT_MET` per `E-GATE-MET-OPEN-TASK` pending `Z-28 -> DONE`)
- **Embeddings Policy (V3 ADR-006):** Embeddings remain explicitly deferred (`embeddingsStatus: "deferred_adr_006"` across contracts, API responses, `X-Zain-Embeddings-Status` HTTP header, prompt context header, and editor modal badge), with zero cloud or local embedding calls.

---

## 1. Architecture & Components Implemented

1. **Shared Contracts (`packages/contracts/src/codeIndex.ts`, `index.ts`, `codeIndex.test.ts`):**
   - Added `GATE_CTX_01_INITIAL_BUILD_MAX_MS = 600_000`, `GATE_CTX_01_INCREMENTAL_UPDATE_MAX_MS = 2_000`, `GATE_CTX_01_QUERY_MEDIAN_MAX_MS = 300`, `CODE_INDEX_LANGUAGES`, `CODE_INDEX_SYMBOL_KINDS`, `CodeIndexEmbeddingsStatus = "deferred_adr_006"`, and typed request/response schemas for `status`, `build`, `update`, `search-text`, `search-symbols`, `file-symbols`, and `retrieve-context`.

2. **Server Code Index Engine & Effect HTTP API (`apps/server/src/codeIndex/*`, `apps/server/src/server.ts`):**
   - **`CodeIndexProcessExecutor.ts`:** Spawns `rg` and `git` strictly via `effect/process` (`ChildProcess` / `ChildProcessSpawner`, `shell: false`, zero `node:child_process`), passing `PH-07` (`check:process-host-imports` `violations=0`).
   - **`CodeIndexIgnorePolicy.ts`:** Enforces fail-closed workspace root resolution (`isNetworkPath` check both before filesystem inspection and after `realpathSync`), filesystem-root refusal, leaf `lstatSync` symlink/junction blocking with memoizable parent-directory confinement, leading `**/` and `/**/` ignore expansion, linear-time wildcard matching, sensitive credential filename/path exclusion, `.gitignore` + `.zainignore` rules, and `git check-ignore -z --stdin` filtering.
   - **`TreeSitterSymbolExtractor.ts`:** Bundles offline WASM grammar loading via `web-tree-sitter` (`0.27.2`, MIT) and `@repomix/tree-sitter-wasms` (`0.1.17`, Unlicense) using `fs.readFileSync(...)` (externalized in `scripts/lib/cli-external-packages.ts` and `knip.jsonc`), parses all 6 required language families (TypeScript/TSX/JavaScript, Python, Rust, Go, C#) in parallel `node:worker_threads` pools with `Parser` reuse and `tree.delete()`, honors `ZAIN_CODE_INDEX_DISABLE_NETWORK=1` worker poisoning, scrubs credentials on signatures, and distinguishes `oversized` (`> 1 MB <= 2 MB`) parseable files so text search still indexes them as `text_unindexed = 1`.
   - **`RipgrepTextSearch.ts`:** Executes `rg --no-config --no-follow --json` with `--files` enumeration and text matching, rejects unsafe `pathGlob` inputs, passes queries after `-e` and paths after `--` to block flag smuggling, redacts matched lines via `redactStructuredCredentials`, and supports scoped `targetPaths` verification when prefiltered.
   - **`LocalCodeIndexService.ts`:** Per-project isolated SQLite WAL database (`index.sqlite`, schema v2) with `symbols`, `symbols_fts` (`rowid`-keyed $O(k \log N)$ updates/deletes), contentless `file_text_fts` (`tokenize='trigram', content='', contentless_delete=1`), `text_unindexed` fallback tracking (`1 MB - 2 MB` or `> 128 KB`), live `ignoreRulesChanged` + `policyMtimeSignature`/`ignoreMtimeSignature` live policy refresh across reads, recursive `NodeFS.watch` incremental updates (`watchNextUpdate` promise waiter), and token/chunk-budgeted `retrieveContext`.
   - **`CodeIndexHttp.ts` & `server.ts`:** Mounts `GET /api/code-index/status` and `POST /api/code-index/{build,update,search-text,search-symbols,file-symbols,retrieve-context}` with `AuthOrchestrationReadScope` / `AuthOrchestrationOperateScope`, `cache-control: private, no-store`, `x-content-type-options: nosniff`, and `x-zain-embeddings-status: deferred_adr_006`. Memoizes singleton `layerLocalCodeIndex` in `server.ts`.

3. **Agent Prompt, Inline Edit, and Monaco Editor Integration:**
   - **`ProviderTurnStartService.ts`:** Optionally retrieves budgeted workspace context via `LocalCodeIndexService` when a built index exists for `cwd` and prepends it to turn start context without blocking unindexed turns.
   - **`LocalEditorCompletionService.ts`:** Eliminated remaining `node:child_process` usage in favor of `CodeIndexProcessExecutor` and `CodeIndexIgnorePolicy`, and enriches `runInlineEdit` prompts with workspace symbols/snippets from `codeIndexService`.
   - **`apps/web/src/components/editor/*` & `apps/web/src/components/files/*`:** Added `codeIndexClient.ts`, `WorkspaceCodeIndexModal.tsx` (`Ctrl/Cmd+T`, symbol/text/context tabs, rebuild trigger, ADR-006 disclosure badge), target-scoped `DocumentSymbolProvider` across languages and `Ctrl/Cmd+S` incremental updates in `MonacoFileEditor.tsx`, and toolbar/modal wiring (`workspace-code-index-open-button`) in `FilePreviewPanel.tsx` and `fileSurfaceChrome.tsx`.

---

## 2. Offline 50,000-File `GATE-CTX-01` Benchmark Results (`task-24864`)

Executed post-remediation on native Windows (`win32-x64`, `Node v24.19.0`, `13th Gen Intel(R) Core(TM) i5-13420H`, 12 CPUs) against a 50,002-file deterministic fixture with `ZAIN_CODE_INDEX_DISABLE_NETWORK=1`, poisoned network APIs, OS TCP socket monitoring, and `.gitignore` + `.zainignore` secret canaries via `node --experimental-strip-types apps/server/scripts/z28-code-index-benchmark.ts --out-dir D:\zain-build\code-index`:

| Metric                    | Measured Result                                                 | `GATE-CTX-01` Threshold    | Status                  |
| ------------------------- | --------------------------------------------------------------- | -------------------------- | ----------------------- |
| Fixture Scale             | `50,002` candidate files (`47,500` parseable, `67,500` symbols) | `>= 50,000` files          | PASS                    |
| Initial Offline Build     | `41,172.3 ms` (`41.17 s`)                                       | `<= 600,000 ms` (`10 min`) | PASS (`14.6x` headroom) |
| Incremental Update Median | `261.3 ms` (`p95 = 507.5 ms`)                                   | `<= 2,000 ms` (`2 s`)      | PASS (`7.7x` headroom)  |
| Ripgrep Text Query Median | `181.9 ms` (`p95 = 311.6 ms`)                                   | `<= 300 ms`                | PASS (`1.6x` headroom)  |
| Symbol Query Median       | `27.95 ms` (`p95 = 32.8 ms`)                                    | `<= 300 ms`                | PASS (`10.7x` headroom) |
| Ignored Canary Hits       | `0` (`.gitignore` + `.zainignore`)                              | `0`                        | PASS                    |
| Egress / External Sockets | `0` blocked attempts, `0` external TCP sockets                  | `0` egress                 | PASS                    |
| Embeddings Status         | `"deferred_adr_006"`                                            | Deferred per ADR-006       | PASS                    |

---

## 3. Security & Negative Mutation Controls Verified

1. **`disableIgnoreFilterGuard` single-guard control:** `Wave2C10LocalCodeIndex.test.ts` proves `ZAIN_IGNORED_MUTATION_CANARY` returns `0` matches/symbols in strict production mode and surfaces only when `bypassForTest: { disableIgnoreFilterGuard: true }` is set.
2. **`disableWorkspaceBoundaryGuard` single-guard control:** `Wave2C10LocalCodeIndex.test.ts` proves unregistered workspace access fails closed with `403 WORKSPACE_UNAUTHORIZED` in strict production mode and succeeds only when `bypassForTest: { disableWorkspaceBoundaryGuard: true }` is set.
3. **Confinement, Redaction & Auth:** UNC paths rejected (`403 WORKSPACE_INVALID_PATH`) both pre-stat and post-`realpath`, path traversal rejected (`400 INVALID_RELATIVE_PATH`), directory junctions confined, cross-project SQLite isolation verified, inline `sk-proj-...` and `ghp_...` credential prefixes redacted to `<redacted>`, and `/api/code-index/*` enforces 401/403 scope checks.
