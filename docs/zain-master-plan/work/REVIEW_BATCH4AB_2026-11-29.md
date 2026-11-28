# IRP-1 Engineering Review — Batch 4AB (`F-07`, `B-06`, `F-20`, `F-06`)

```text
DATE     = 2026-11-29
BATCH    = 4AB (R0b Hardening: B-06, F-07, F-20, F-06; T2)
BRANCH   = build/first-working
RANGE    = c8748832..9e000015 (da1c69b4, ca54bbb1, 9e000015)
```

Panel: `deterministic=ocr-v1.14.4 (delegate preview/rule) + check-zain-product-identity (PASS) + tsc-ratchet (0 errors) + knip:check (PASS); independent-reviewer=research(991d3eb0-40ec-45de-9c0a-a1582378752e)`

Data-path disclosure: `ocr` v1.14.4 ran strictly offline in delegate mode (deterministic file/rule extraction only); independent review ran via host-agent `research` subagent `991d3eb0` over public-repo diff `c8748832..9e000015`.

---

## 1. Per-Task Verdict & Status Transition

| Task   | Scope & Key Verification                                                                                                                                                                                                                                                                                                     | IRP-1 Verdict             | Backlog Status    |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ----------------- |
| `F-07` | Default runtime mode -> Supervised (`approval-required`); `full-access` removed from `SelectableRuntimeMode`, `ServerSettingsPatch`, and UI options; legacy persisted settings/drafts/threads/tasks clamped via `PersistedDefaultRuntimeMode` & client guards (`UI-01` + `composerDraftStore` + `scheduledTasksSettings`).   | `PASS` (after `9e000015`) | `DONE`            |
| `B-06` | G4 path selected and verified: `ZAIN_CLAUDE_SDK_PATH` lazy loader (`claudeSdkLoader.ts`) supports parent root, package dir, or direct `.mjs` entry; `packages/provider-acp-registry/src/server/adapter.ts` handles both `claude-agent-acp` binary and Windows `node.exe` script args (`CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=1`). | `PASS` (after `9e000015`) | `DONE`            |
| `F-20` | Removed `heic-to` (`LGPL-3.0`), `electron-webauthn`, `@clerk/electron-passkeys` / `@cursor/sdk` staging; externalized `@anthropic-ai/claude-agent-sdk`. `LIC-01` (427 `third-party-licenses.json` entries) & `PKG-01` pass across rebuilt `web/dist`, `server/dist`, and `desktop/dist-electron`.                            | `PASS` (diff; see hold)   | `DONE_UNREVIEWED` |
| `F-06` | `claudeHistoryWorker.ts`, `ClaudeProvider.ts`, `ClaudeAdapterV2.ts` load SDK dynamically via `loadClaudeAgentSdk`; `T7` enforced on `claudeResetCredits.ts` (zero `.credentials.json` reads or OAuth token replay); `T8` temp-repo & bundle gates pass.                                                                      | `PASS` (diff; see hold)   | `DONE_UNREVIEWED` |

- **Distribution Hold & Open Prerequisites:** `Q-03` / `Q-04` distribution hold remains active until remaining `Y-00`, `F-05`, `F-22`, and `F-02` strips land and full NSIS installer rebuild runs (`D:` free space currently `< 30 GB` `GATE-RES-01` threshold). `F-20` and `F-06` therefore stay `DONE_UNREVIEWED` pending full NSIS installer verification (and live Claude API-key e2e turn for `F-06`); `GATE-SEC-01` stays `NOT_MET` until per-provider supervised prompt and unsupervised-provider labelling (`OpenCode`/`Pi`) are verified.
- **Initial Review (`c8748832..ca54bbb1`) -> Remediation (`9e000015`):** `991d3eb0` initially returned `FAIL` with 4 must-fixes: (1) `claudeResetCredits.ts` still read `~/.claude/.credentials.json` (`T7`), (2) `isApprovedLicenseExpression` could short-circuit `MIT OR <syntax error>` to `true` (`LIC-01`), (3) `runBundleAndStageContentGate` checked pre-filtered staged dependencies instead of raw `dependencies`/`optionalDependencies`, and (4) legacy `"full-access"` drafts/threads could bypass UI clamping on send/resume (`F-07`). All 4 plus advisories (`claudeSdkLoader` package-dir normalization, Windows `node.exe` ACP arg match, `apps/server/dist` + `apps/desktop/dist-electron` rebuilds) were resolved in `9e000015` and confirmed `Verdict: PASS` (`0` must-fixes; zero TS suppressions).
- **Non-Blocking Follow-Up Advisory:** Pre-existing `apps/web/src/components/chat/ComposerPermissionsSection.browser.test.tsx` (unchanged since `062c3668`) still references removed `"Full access"` labels; queued for UI browser-test cleanup alongside remaining R0b work.

---

## 2. Verification Runs After Final Edit (`9e000015`)

- **Typechecks & Identity / Dead-Code Gates:** `pnpm --dir apps/web exec tsc --noEmit`, `pnpm --dir apps/server exec tsc --noEmit`, `pnpm --dir apps/desktop exec tsc --noEmit`, `node scripts/tsc-ratchet.mjs` (`0` errors), `node scripts/check-zain-product-identity.mjs` (`PASS`), `pnpm run knip:check` (exit `0`).
- **Bundle Rebuilds:** `pnpm --filter @thehalfmoon/web build` (`427` license entries), `pnpm --filter zain build:bundle` (`apps/server/dist`, `47` files including `claudeHistoryWorker-CrCMI-5H.mjs`), `pnpm --dir apps/desktop exec vp pack` (`apps/desktop/dist-electron`).
- **Targeted Vitest (`--maxWorkers=1`):**
  - Root scripts (`--project root`): `scripts/lib/bundleContentGate.test.ts` (`4/4` passed on final `9e000015` build); `scripts/lib/cli-external-packages.test.ts` & `scripts/build-desktop-artifact.test.ts` (`58 passed | 2 skipped` in suite run `task-2742`, unchanged after `claudeResetCredits.ts` comment polish).
  - Server (`apps/server`): `claudeSdkLoader.test.ts`, `claudeResetCredits.test.ts`, `ProviderInstanceRegistry.test.ts`, `ClaudeCapabilitiesProbe.test.ts`, `deferredImports.test.ts`, `AcpRegistryAdapterV2.test.ts` — `6/6` files passed (`62 passed | 3 skipped`).
  - Desktop (`apps/desktop`): `src/preview/Passkeys.test.ts` — `1/1` passed (`5/5`).
  - Web (`apps/web`): `runtimeModeConfig.test.ts`, `composerDraftStore.test.ts`, `scheduledTasksSettings.logic.test.ts`, `imageCompression.test.ts` — `4/4` files passed (`118/118`).

Build Learning: Unbundling `@anthropic-ai/claude-agent-sdk` required guarding secondary Vite build entries (`apps/server/src/claude-history-worker.ts`) in addition to the main server entrypoint, running root Vitest gates with `--project root` + `UV_THREADPOOL_SIZE=16` avoids multi-project Vite startup and concurrent file-I/O contention, and enforcing `T7` requires auditing legacy credential readers such as `claudeResetCredits.ts` rather than only the SDK loader.
