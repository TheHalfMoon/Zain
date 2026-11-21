# Y-00 — Preview hardening inventory (2026-11-21)

```text
TASK     = Y-00
STATUS   = IN_PROGRESS (inventory only; not DONE)
BRANCH   = build/first-working
DATE     = 2026-11-21
BLOCKS   = F-16 A9 full PASS (surface open is PARTIAL without Y-00)
```

## Contract (canonical)

| Field      | Value                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------ |
| Catalog    | `specs/008-wepld-v3-unified-replan/14_TASK_CATALOG.md` row **Y-00**                                                |
| Backlog    | `docs/zain-master-plan/registry/zain-task-backlog.csv`                                                             |
| Title      | Strip T3/Orca browser-cookie import; isolate agent partition; disable eval outside Preview; relay method allowlist |
| Source     | R17 §5 / WB0; R11 strip table (BrowserImport, CdpRelay, agent partition, evaluate)                                 |
| Acceptance | **No code path reads user browser stores**                                                                         |
| Tests      | **BRW-AT-04**, **BRW-AT-14**, **BRW-G01** (`23_ACCEPTANCE_TEST_REGISTRY.md` §8)                                    |
| Reqs       | PR-28, SEC-20                                                                                                      |
| Dep        | Q-05 (founder separate-user smoke) — still `NOT_STARTED`; does **not** block code inventory / strip work           |
| Tier       | T2                                                                                                                 |

Q-15 (R11) expands acceptance: no ChromiumKeys/Cookies/DPAPI/Keychain/libsecret readers; import IPC absent; CdpRelay agent lane denies `Storage.getCookies`, `Network.getAllCookies`, `Browser.grantPermissions`; `preview_evaluate` off outside Preview/Test; agent partition ephemeral.

## Inventory verdict

**Code is not mostly correct.** Cookie-store import is still wired end-to-end; agent-lane partition naming from R17 is absent; `preview_evaluate` stays in the always-on MCP standard toolkit; page-session CDP methods are forwarded without a cookie-method deny list. This pass records inventory only — **no DONE claim**.

---

## 1. Browser-cookie import (STRIP — still present)

| Surface                             | Path / evidence                                                                                                                                                                                                            | Status vs Y-00                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Chromium / Firefox / Safari readers | `apps/desktop/src/preview/BrowserImport/**` (18 files incl. `ChromiumKeys.ts`, `ChromiumCookies.ts`, `FirefoxCookies.ts`, `SafariCookies.ts`, `CookieDatabase.ts`)                                                         | **LIVE** — decrypts user browser stores |
| Linux cookie key helper             | `native/browser-secret/{main,test}.c` + `apps/desktop/scripts/build-browser-secret.mjs` (vite `pack` / `dev` / `watch` invoke it)                                                                                          | **LIVE**                                |
| Effect service + main wiring        | `BrowserImport.ts`; `apps/desktop/src/main.ts` imports + `Layer.provideMerge(BrowserImport.layer…)`                                                                                                                        | **LIVE**                                |
| IPC                                 | `PREVIEW_IMPORT_SOURCES_CHANNEL` / `PREVIEW_IMPORT_COOKIES_CHANNEL` in `ipc/channels.ts`; handlers in `ipc/methods/preview.ts` (`listBrowserImportSources`, `importBrowserCookies`); registered in `DesktopIpcHandlers.ts` | **LIVE**                                |
| Preload                             | `preload.ts` → `listBrowserImportSources`                                                                                                                                                                                  | **LIVE**                                |
| Contracts                           | `packages/contracts/src/browserImport.ts` (+ exports in `index.ts`, `ipc.ts`)                                                                                                                                              | **LIVE**                                |
| Settings UI                         | `apps/web/.../BrowserImportWizard.tsx`, `browserImportWizard.logic*`, `IntegrationsSettings.tsx` import wizard                                                                                                             | **LIVE**                                |

**BRW-G01** (grep/import gate for cookie-store readers): would **fail** today — readers are in tree and callable.

Import writes into the **Preview partition** for the target profile (`importBrowserCookies` → `resolvePartitionScope` → `browserImport.importCookies` → `getSession`), so imported sessions become agent-reachable once Preview and Agent share that partition.

---

## 2. Partition / session isolation

| Behavior                          | Implementation                                                                                                                                                                                    | Status vs Y-00 / BRW-AT-04                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Partition prefixes                | `persist:zain-preview-` (persistent) and `zain-preview-ephemeral-` (ephemeral) in `BrowserSession.ts`                                                                                             | Present for Preview/incognito                                                                          |
| Scope derivation                  | SHA-256 of scope; optional `profile-` marker (`namespace: "profile"`)                                                                                                                             | Environment + profile based                                                                            |
| IPC scope                         | `resolvePartitionScope` in `ipc/methods/preview.ts`: default profile → `{ scope: environmentId, persistent: true }`; named profile → JSON `[env, profileId]`; **incognito** → `persistent: false` | Ephemeral only for incognito profile id                                                                |
| Agent lane name                   | R17 wants `zain-agent-<run>` ephemeral (optional named `persist:zain-agent-…`)                                                                                                                    | **ABSENT** — no `zain-agent-` prefix                                                                   |
| Agent vs Preview cookie isolation | Same `BrowserSession` / environment-profile partitions for guest Preview                                                                                                                          | **GAP** for BRW-AT-04: cookie set in Preview is readable wherever Agent attaches to the same partition |

`clearCookies` / `clearCache` exist and can clear known partitions; that does **not** substitute for a dedicated agent partition.

---

## 3. CdpRelay method allowlist (BRW-AT-14)

File: `apps/desktop/src/preview/CdpRelay.ts`

| Layer                   | Behavior                                                                                                                                                       | Gap                                                                                                                                                                                                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser-scoped commands | Deny-by-default (`Not supported for a desktop preview tab`); allowlist via `switch` + `ACKNOWLEDGED`                                                           | `ACKNOWLEDGED` includes **`Browser.grantPermissions`** / `Browser.resetPermissions` as **no-op `{}`** (does not grant Chromium permissions — soft deny). Cookie browser methods (`Network.getAllCookies` etc.) are not explicitly named; they fall to default throw **if** sent without a page session. |
| Page-scoped commands    | `pageCommand` forwards **any** method via `target.send(...)` after two special-cases (`Runtime.runIfWaitingForDebugger`, `Emulation.setFocusEmulationEnabled`) | **GAP**: `Storage.getCookies`, `Network.getAllCookies`, `Runtime.evaluate`, etc. are **not** denied on the page session path. BRW-AT-14 mutant (allowlist open → cookies returned) is the current shape for page CDP.                                                                                   |
| Tests                   | `CdpRelay.test.ts` covers attach/download/screenshot size — **no** cookie-method deny cases                                                                    | BRW-AT-14 not seeded                                                                                                                                                                                                                                                                                    |

---

## 4. `preview_evaluate` outside Preview (lane gate)

| Surface      | Evidence                                                                                                                          | Status                      |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| MCP tool     | `apps/server/src/mcp/toolkits/preview/tools.ts` — `PreviewEvaluateTool` in both `PreviewToolkit` and **`PreviewStandardToolkit`** | Always registered           |
| Handler      | `handlers.ts` — `preview_evaluate` → `invoke("evaluate", …)` with caller access                                                   | No lane / Preview-only gate |
| Registration | `McpHttpServer.ts` — `layerPreviewStandardToolkitRegistration` uses `PreviewStandardToolkit` (includes evaluate)                  | Default-on for MCP clients  |
| Docs intent  | R17 / Q-15: default-**off** outside Preview/Test lanes                                                                            | **GAP**                     |

Guest helper `GuestInput.ts` also uses CDP `Runtime.evaluate` for desktop input injection (product Preview path) — distinct from MCP `preview_evaluate`; keep when gating agent MCP eval.

---

## 5. Related but out of Increment 1

- F-16 A9 (`work/F16_A9_PREVIEW_2026-11-21.md`): surface open PARTIAL; does not prove Y-00.
- Y-01+ (hard blocks, controller unification, egress proxy): later; do not conflate with WB0 strip.
- Full BrowserImport deletion (R11 strip set) is the largest Y-00 chunk — **not** Increment 1.

---

## Gap matrix vs acceptance tests

| Test      | Intent                                 | Current evidence                                         |
| --------- | -------------------------------------- | -------------------------------------------------------- |
| BRW-G01   | No cookie-store readers in build       | **FAIL posture** — BrowserImport + native secret present |
| BRW-AT-04 | Agent cannot read Preview-lane cookies | **FAIL posture** — no agent-only ephemeral partition     |
| BRW-AT-14 | Relay denies `Storage.getCookies`      | **FAIL posture** — page session forwards methods         |

---

## Increment 1 — smallest safe next code step (proposed; not executed this pass)

Code is **not** mostly correct, so Increment 1 is **not** a verification-only pass.

**Do next:** harden `CdpRelay` page-session path with an explicit **deny list** (or closed allowlist) that rejects at least:

- `Storage.getCookies`
- `Network.getAllCookies`
- `Browser.grantPermissions` (keep no-op / hard error; do not forward)

Add unit coverage in `CdpRelay.test.ts` that asserts cookie methods return an error and do not call `target.send` (seed toward **BRW-AT-14**).

**Why this first**

- Additive deny; no Settings/UI/native/installer churn.
- Does not require Q-05.
- Leaves BrowserImport strip (BRW-G01) and agent partition rename (BRW-AT-04) as Increment 2 / 3 where blast radius is higher.

**Explicitly not Increment 1:** deleting `BrowserImport/**`, removing Integrations wizard, tearing out `native/browser-secret`, or claiming F-16 A9 PASS.

---

## Later increments (order)

2. **Strip cookie import** — delete/stop-ship BrowserImport + native secret + IPC + contracts + Settings UI; add BRW-G01 grep gate.
3. **Agent partition** — ephemeral `zain-agent-<run>` (or equivalent) disjoint from Preview `persist:zain-preview-*`; BRW-AT-04 negativetest.
4. **Eval gate** — remove or default-off `preview_evaluate` outside Preview/Test registration paths; keep Preview product evaluate where required.

---

## This pass deliverables

- [x] Contract located (catalog + backlog + R17 WB0 / Q-15)
- [x] Inventory of partition / cookie import / relay / eval
- [x] Increment 1 proposed (CdpRelay cookie-method deny + test)
- [x] Backlog **Y-00 → IN_PROGRESS**
- [ ] Increment 1 code — **not started**
- [ ] BRW-* green — **not claimed**
- [ ] DONE / DONE_UNREVIEWED — **not claimed**
