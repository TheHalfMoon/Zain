# Z-12: Local Fill-in-the-Middle (FIM) Completion & Inline Edit + Z-11 FIM Probe (`GATE-PERF-07`)

- **Date:** `2026-12-04`
- **Branch:** `build/first-working` (above `45d93418`)
- **Tasks:** `Z-12` (`IN_PROGRESS` pending upstream `F-17` / `Z-11` `DONE`), `Z-11` (`IN_PROGRESS` — `fim` capability probe landed), `GATE-PERF-07` (`MET` in substance; registry held `NOT_MET` per `E-GATE-MET-OPEN-TASK` pending `Z-12 -> DONE`)
- **Hardware / Model:** Native Windows, local Ollama `127.0.0.1:11434/v1`, `qwen2.5-coder:1.5b` (`986 MB`)

---

## 1. Architecture & Security Controls Implemented

1. **Contracts (`packages/contracts/src/editorCompletion.ts`, `settings.ts`, `index.ts`):**
   - Added `GATE_PERF_07_P50_THRESHOLD_MS = 600`, `RECOMMENDED_LOCAL_FIM_MODEL = "qwen2.5-coder:1.5b"`, `EditorFimCompletionInput/Result`, `EditorInlineEditInput/Result`, and `EditorCompletionStatusResult`.
   - Added persisted client settings `localFimCompletionEnabled` (defaults `true`, justified by live measured `p50Ms = 188.3 ms <= 600 ms` on `qwen2.5-coder:1.5b`) and `localFimAllowAboveLatencyThreshold` (defaults `false`).

2. **`Z-11` FIM Capability Probe (`apps/server/src/modelGateway/CapabilityProbeRunner.ts`, `ModelRouteGate.ts`, `CapabilityProbeRunner.test.ts`):**
   - Implemented real `/v1/completions` `fim` probe (`probeLocalFimOnly`) plus `/v1/models` `discoverLocalModelId` (case-insensitive preference for non-embedding `coder` models).
   - Enabled `checkFim: true` in `probeRouteForDisplay` so Settings route probing measures real local FIM readiness instead of assuming support from model names.

3. **Zero-Egress Server Completion & Inline Edit Engine (`apps/server/src/modelGateway/LocalEditorCompletionService.ts`, `LocalEndpointBinding.ts`, `EditorCompletionHttp.ts`, `apps/server/src/server.ts`):**
   - **Z-11 Routing & Localhost Binding:** Refuses non-localhost routes (`NON_LOCALHOST_FIM_REFUSED` on FIM, `ENDPOINT_UNAUTHORIZED` on `local_openai_compatible` inline edit), enforces `data_classes_allowed: ["private-code"]` (`ROUTE_UNAUTHORIZED`), refuses third-party relays (`nararouter` -> `RELAY_REFUSED`), refuses `probe.fim === "fail"` before any `/v1/models` I/O (`FIM_CAPABILITY_UNAUTHORIZED`), enforces per-session token/duration budgets (`BUDGET_EXHAUSTED` `429`), sets `redirect: "error"` on upstream `fetch`, and enforces Windows localhost process-image/session-token verification (`ollama.exe` / `llama-server.exe`).
   - **Performance Reliability (`LocalEndpointBinding.ts` & short-TTL caches):** Queries `Get-Process` before WMI `Get-CimInstance` with `"12 seconds"` subprocess timeout, and caches verified OS binding (`15_000 ms` TTL) + `/v1/models` (`30_000 ms` TTL) strictly when no test `resolveLocalListeningProcess` is injected (never caching refusals, invalidating immediately on HTTP `>= 500` or transport errors).
   - **Workspace Boundary & Sensitive Path Exclusion:** Rejects UNC/network paths (`isNetworkPath`), non-absolute `cwd`, Desktop `$HOME` (`ServerConfig.mode === "desktop"`), and filesystem roots before filesystem calls; `LocalEditorCompletionService.layer` unconditionally fails closed when neither `KnownWorkspaces` nor a valid non-home `ServerConfig.cwd` authorizes a workspace. Canonicalizes `relativePath` via `NodePath.posix.normalize` and blocks `.env*`, keys/certs, `.ssh`, `.git`, `.aws/credentials`, `.docker/config.json`, `.gitignore` (`git check-ignore`), and linear-time `.zainignore` rules (including unanchored root directories and collapsed `/**/` segments).
   - **Redaction, Auto-Pause & Cancellation:** Bounds prompt slices and scrubs secrets via `redactStructuredCredentials`, trims suffix overlap (`trimFimSuffixOverlap`), unwraps markdown code fences (`extractInlineEditReplacement`), auto-disables FIM when rolling `p50 > 600 ms` (`>= 5` samples) unless `allowAboveThreshold: true`, and honors `AbortSignal` (`499 REQUEST_ABORTED`).
   - **HTTP Endpoints:** Mounted `GET /api/editor-ai/status` (`orchestration:read`) and `POST /api/editor-ai/{fim,inline-edit}` (`orchestration:operate`) with `cache-control: private, no-store` and `x-content-type-options: nosniff`.

4. **Monaco Editor & Settings UI (`apps/web/src/components/editor/*`, `FilePreviewPanel.tsx`, `ModelGatewaySettings.tsx`, `patches/monaco-editor@0.57.0.patch`):**
   - `editorCompletionClient.ts` wraps `/api/editor-ai/*` via `PrimaryEnvironmentHttpLayer` and exposes live telemetry snapshots.
   - `MonacoFileEditor.tsx` wires single-stage `250 ms` debounced & abort-cancelled `registerInlineCompletionsProvider`, `Ctrl/Cmd+K` inline edit command, target-scoped `MonacoInlineEditBar.tsx` diff preview (`Accept` with Monaco `pushUndoStop()` / `Reject`), toolbar status badge & toggle in `FilePreviewPanel.tsx`, and `GATE-PERF-07` override switches in `ModelGatewaySettings.tsx`.
   - `patches/monaco-editor@0.57.0.patch` swallows `isCancellationError` in Monaco's `InlineCompletionsController` 50ms accessibility timer so fast editor teardown/dismissal never leaks unhandled `CancellationError` rejections.

---

## 2. Live `20 × 5` `GATE-PERF-07` Benchmark (`task-23419`)

Executed post-remediation against live local Ollama (`http://127.0.0.1:11434/v1`, `qwen2.5-coder:1.5b`) via `node --experimental-strip-types apps/server/scripts/z12-fim-latency-benchmark.ts --base-url http://127.0.0.1:11434/v1 --model qwen2.5-coder:1.5b --out-dir D:\zain-build\model-gateway`:

| Metric                           | Measured Result                                                       |
| -------------------------------- | --------------------------------------------------------------------- |
| Prompts × Runs (`totalMeasured`) | `20 × 5` = `100` (`nonEmptyCount = 100`)                              |
| Warmup latency (`warmupMs`)      | `1607.4 ms` (cold load + one-time `fim` capability probe)             |
| Min / Mean latency               | `69.3 ms` / `245.9 ms`                                                |
| **Median latency (`p50Ms`)**     | **`188.3 ms`** (`<= 600 ms` `GATE-PERF-07` -> **`MET` in substance**) |
| 95th / Max latency (`p95`/`max`) | `508.7 ms` / `1322.2 ms`                                              |
| `serviceAutoDisabledState`       | `false`                                                               |
| `loopbackRequests`               | `102`                                                                 |
| `nonLoopbackRequests`            | `0`                                                                   |
| `peakExternalOllamaNodeSockets`  | `0`                                                                   |
| Raw artifact paths (off-repo)    | `D:\zain-build\model-gateway\z12-fim-benchmark-2026-12-04.{csv,json}` |
