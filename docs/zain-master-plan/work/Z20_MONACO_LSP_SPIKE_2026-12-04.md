# Z-20 / GATE-IDE-01 IDE-Parity Spike Report (`2026-12-04`)

- **Gate:** `GATE-IDE-01` (blocks `F-17` and `I-03`)
- **Decision Reference:** `docs/zain-master-plan/05-ARCHITECTURE-AND-DECISIONS.md` (`ADR-Z03`)
- **Host Measurement Environment:** Windows (`D:\Zain-Dev`), Chromium headless via Playwright (`vitest/playwright`), Vite+ `vp build` (`rolldown`), `pnpm@12.14.0`

---

## 1. Decision Summary

**SELECTED: Option B — `monaco-editor@0.57.0` + built-in `monaco.lsp` / thin JSON-RPC `MonacoLspBridge` (`apps/web/src/components/editor/lspBridgeTypes.ts`).**

**REJECTED:**

- **Option A (`@codingame/monaco-vscode-api@37.6.0` + `monaco-languageclient@11.0.3`)** — high dependency closure overhead (base + 7 `@codingame/monaco-vscode-*-service-override` packages), process-wide singleton workbench service initialization conflicting with T3/Zain's multi-surface React file preview architecture, and lockstep VS Code commit coupling.
- **Option C (`Code-OSS` fork)** — desk estimate only (per `Z-20` contract & `ADR-Z03`): multi-hour full Chromium/Electron native builds requiring 16-24 GB RAM and >25 GB build disk, ~300+ MB packaged distribution overhead, continuous upstream rebase tax, and unnecessary reopening of `ADR-001` T3 donor + Rust Trusted Core authority boundaries.

**`ADR-001` status:** Preserved (not reopened).

---

## 2. Measured Data & Comparison Matrix

| Metric / Criterion                                  | Option B: `monaco-editor@0.57.0` + Thin `MonacoLspBridge` (Measured)                                                                                                                                                                                                                                                    | Option A: `monaco-vscode-api@37.6.0` + `monaco-languageclient@11.0.3` (Measured Closure / Architecture)                                                                                                     | Option C: `Code-OSS` Fork (Sourced Desk Estimate)                                                         |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **Status in Z-20**                                  | **Measured on founder hardware & integrated (`F-17`)**                                                                                                                                                                                                                                                                  | Registry metadata & dependency closure audit (`npm view`)                                                                                                                                                   | Desk estimate only (no clone/build per `Z-20`)                                                            |
| **NPM Registry Footprint**                          | `101,674,083 B` unpacked; MIT license; **2 direct runtime deps** (`dompurify@3.4.15`, `marked@14.0.0`); built-in `monaco.lsp` (`@vscode/monaco-lsp-client`)                                                                                                                                                             | `49,334,874 B` (`monaco-vscode-api`) + `329,427 B` (`monaco-languageclient`) + **7 required service overrides** (`base`, `host`, `files`, `layout`, `extensions`, `environment`, `quickaccess` at `37.6.0`) | Full upstream VS Code tree + Electron source/headers; >25 GB build workspace + 16-24 GB RAM recommended   |
| **Initial Chat Boot Bundle Cost**                   | **0 KB** on initial route (`lazy(() => import("../editor/MonacoFileEditor"))` code-split in `FilePreviewPanel.tsx`)                                                                                                                                                                                                     | Global singleton workbench service registry typically eager-initialized before language providers                                                                                                           | Replaces entire Electron renderer shell (~300+ MB packaged footprint)                                     |
| **Production Chunk Sizes (`vp build`)**             | `MonacoFileEditor`: `1,262.20 kB` raw / `321.93 kB` gz (+ CSS `86.92 kB` raw / `13.74 kB` gz)<br>`editor.api`: `2,735.52 kB` raw / `706.16 kB` gz (+ `codicon.ttf` `153.22 kB`)<br>Workers (`?worker` CSP-local): `editor` `303.89 kB`, `json` `433.24 kB`, `html` `743.49 kB`, `css` `1,078.39 kB`, `ts` `6,927.91 kB` | Ships overlapping VS Code workbench UI, extension host, textmate/grammar services, and multiple extra web worker bundles                                                                                    | Full workbench JS/native Electron shell                                                                   |
| **5 MB Open + Edit + Save (`EDIT-01 <= 1,000 ms`)** | **`335.4 ms`** measured in Playwright Chromium on final post-fix tree (`284.9 ms` initial run; `5,242,896 B` TS model with `largeFileOptimizations: true`; `runAtomCommand(writeFile)` mocked in headless harness so figure isolates Monaco model/editor/coordinator latency)                                           | Not measured separately; carries full workbench service-override bootstrap tax before model open                                                                                                            | Native VS Code text buffer (~sub-second), dominated by full Electron window launch                        |
| **Large-File Protection (`> 50 MB`)**               | `MAX_MONACO_EDITABLE_BYTES = 50 MB` degrades cleanly to read-only banner (`monaco-readonly-50mb-banner`) when full buffer exceeds 50 MB (`WorkspaceFileSystem` caps initial disk reads at 1 MB and routes truncated >1 MB reads to `WorkspaceLargeTextPreview`)                                                         | Requires custom VFS provider wrapping upstream text file model service                                                                                                                                      | Native large-file read-only handling                                                                      |
| **Electron CSP Compatibility**                      | **100% compatible** with strict CSP (`ElectronProtocol.ts`: `worker-src 'self' blob:`, zero `unsafe-eval`, zero CDN loads)                                                                                                                                                                                              | Often requires additional worker/webview origin exemptions or service-override shims                                                                                                                        | Full Electron host owns protocol                                                                          |
| **Open VSX Theme & Grammar Compatibility**          | TextMate themes supported directly via existing Open VSX theme importer (`apps/web/src/openVsxThemes.ts`); full VS Code workbench extension API intentionally excluded per `ADR-Z03`                                                                                                                                    | Targets Open VSX web-extension host emulation, pulling heavy workbench service overrides                                                                                                                    | Native VS Code extension host (conflicts with Zain Core extension hash-pinning / capability architecture) |
| **R2 LSP Path (`I-01` / `I-03`)**                   | Direct JSON-RPC bridge (`MonacoLspBridge`) + built-in `monaco-editor` `monaco.lsp` mapping server stdio diagnostics/hover/completion/definition to `monaco.editor.setModelMarkers` & `monaco.languages.*`                                                                                                               | Heavier `monaco-languageclient` wrapper tied to `vscode-api` service overrides                                                                                                                              | Rebuilds VS Code extension/language client stack                                                          |

---

## 3. Qualification Evidence Executed

1. **Browser Benchmark & Functional Suite (`apps/web/src/components/editor/MonacoFileEditor.browser.test.tsx`):**
   - `Z20_MONACO_5MB_EDIT01_MS=335.4; bytes=5242896` (`<= 1,000 ms` `EDIT-01` gate passed in headless Playwright Chromium).
   - Verified local `?worker` worker registration under CSP-safe `MonacoEnvironment`.
   - Verified `> 50 MB` read-only enforcement banner (`monaco-readonly-50mb-banner`).
   - Verified `K-05` Code Review marker placement, clean-open disk-shift relocation, live edit anchor relocation (`relocateFindingInBuffer`), stale-echo preservation during rapid typing, and theme toggle without model teardown.
2. **Production Bundle & Third-Party Notices (`apps/web` `vp build`):**
   - `WEB_BUILD_EXIT=0`, chunk cycle guard passed, `apps/web/dist/third-party-licenses.json` includes `monaco-editor@0.57.0` MIT license and full Microsoft `ThirdPartyNotices.txt` (`apps/web/src/components/editor/ThirdPartyNotices.monaco.txt`, 63,030 chars).

---

## 4. Next Architecture Seam (`I-01` / `I-03` in R2)

- Keep `apps/web/src/components/editor/MonacoFileEditor.tsx` decoupled behind `MonacoLspBridge` (`apps/web/src/components/editor/lspBridgeTypes.ts`).
- When R2 adds stdio LSP processes (`tsserver`, `pyright`, `rust-analyzer`) mediated through the Server sandbox, wire `didOpen` / `didChange` / `didSave` / `didClose`, hover, definition, and diagnostics using `monaco-editor`'s native `monaco.lsp` / `languages.*` APIs without adding `@codingame/monaco-vscode-api`.
