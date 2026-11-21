# Y-00 — Preview hardening inventory (2026-11-21)

```text
TASK     = Y-00
STATUS   = IN_PROGRESS (Inc1 CdpRelay cookie deny + Inc2 BrowserImport quarantine done; agent partition / eval / full strip still open)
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

| Surface                             | Path / evidence                                                                                                                                                    | Status vs Y-00                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| Chromium / Firefox / Safari readers | `apps/desktop/src/preview/BrowserImport/**` (18 files incl. `ChromiumKeys.ts`, `ChromiumCookies.ts`, `FirefoxCookies.ts`, `SafariCookies.ts`, `CookieDatabase.ts`) | **IN TREE** — product IPC cannot reach without flag |
| Linux cookie key helper             | `native/browser-secret/{main,test}.c` + `apps/desktop/scripts/build-browser-secret.mjs` (vite `pack` / `dev` / `watch` invoke it)                                  | **IN TREE** — only via import path (now gated)      |
| Effect service + main wiring        | `BrowserImport.ts`; `apps/desktop/src/main.ts` imports + `Layer.provideMerge(BrowserImport.layer…)`                                                                | **WIRED** — IPC gated before service use            |
| IPC                                 | `PREVIEW_IMPORT_SOURCES_CHANNEL` / `PREVIEW_IMPORT_COOKIES_CHANNEL`; handlers gated by `ZAIN_ENABLE_BROWSER_IMPORT` (default off)                                  | **QUARANTINED (Inc2)**                              |
| Preload                             | `preload.ts` → `listBrowserImportSources`                                                                                                                          | Still exposed; main handler returns `[]` by default |
| Contracts                           | `packages/contracts/src/browserImport.ts` (+ exports in `index.ts`, `ipc.ts`)                                                                                      | **IN TREE** (full strip later)                      |
| Settings UI                         | `BROWSER_IMPORT_UI_ENABLED=false` hides Import-from; wizard sources retained                                                                                       | **HIDDEN (Inc2)**                                   |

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

| Layer                   | Behavior                                                                                                                                                                                                                                   | Gap                                                                                                                                                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser-scoped commands | Deny-by-default (`Not supported for a desktop preview tab`); allowlist via `switch` + `ACKNOWLEDGED`                                                                                                                                       | `ACKNOWLEDGED` includes **`Browser.grantPermissions`** / `Browser.resetPermissions` as **no-op `{}`** (does not grant Chromium permissions — soft deny). Cookie browser methods (`Network.getAllCookies` etc.) are not explicitly named; they fall to default throw **if** sent without a page session. |
| Page-scoped commands    | `pageCommand` denies cookie-read methods (`Storage.getCookies`, `Network.getAllCookies`, `Network.getCookies`) with `CDP method denied for preview relay: …` before `target.send`; other methods still forward after the two special-cases | **Increment 1 done** for cookie-read deny. Remaining: closed allowlist / eval gating (later).                                                                                                                                                                                                           |
| Tests                   | `CdpRelay.test.ts` — cookie-method deny + non-cookie allow (`Network.enable`)                                                                                                                                                              | BRW-AT-14 seeded (unit); full AT not claimed                                                                                                                                                                                                                                                            |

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

| Test      | Intent                                 | Current evidence                                                    |
| --------- | -------------------------------------- | ------------------------------------------------------------------- |
| BRW-G01   | No cookie-store readers in build       | **PARTIAL** — product IPC/UI quarantined (Inc2); code still in tree |
| BRW-AT-04 | Agent cannot read Preview-lane cookies | **FAIL posture** — no agent-only ephemeral partition                |
| BRW-AT-14 | Relay denies `Storage.getCookies`      | **PARTIAL** — unit deny seeded (Increment 1); AT not green-claimed  |

---

## Increment 1 — CdpRelay cookie-method deny (executed 2026-11-21)

**Status:** **DONE** (code + unit test). Y-00 remains **IN_PROGRESS** (BrowserImport / BRW-G01 and agent partition / BRW-AT-04 still open).

**Change**

- `apps/desktop/src/preview/CdpRelay.ts`: `DENIED_COOKIE_READ` rejects `Storage.getCookies`, `Network.getAllCookies`, `Network.getCookies` on browser- and page-scoped paths with `CDP method denied for preview relay: <method>`; does not call `target.send`.
- `Browser.grantPermissions` remains ACKNOWLEDGED no-op `{}` (soft deny; not forwarded).
- `CdpRelay.test.ts`: positive deny for each cookie-read method; allow path for `Network.enable`.

**Results**

- Unit: `vp test run src/preview/CdpRelay.test.ts` in `apps/desktop` — see commit message / this session log.
- BRW-AT-14 full acceptance: **not claimed** (seeded only).
- BrowserImport strip: **Increment 2 quarantine** (below); full deletion still later.

---

## Increment 2 — BrowserImport / native-secret quarantine (executed 2026-11-21)

**Status:** **DONE** (product-surface quarantine + tests). Y-00 remains **IN_PROGRESS** (full BRW-G01 strip, agent partition / BRW-AT-04, eval gate still open).

**Change (smallest safe; does not delete user browser profiles)**

- `BrowserImportGate.ts`: `ZAIN_ENABLE_BROWSER_IMPORT` default-off; `BrowserImportQuarantinedError` when import IPC is called without the flag.
- `ipc/methods/preview.ts`: `listBrowserImportSources` returns `[]`; `importBrowserCookies` fails closed — native secret / cookie-store readers are not reached from Preview product IPC.
- Settings UI: `BROWSER_IMPORT_UI_ENABLED = false` hides the “Import from” menu in `IntegrationsSettings` (wizard code retained for a later full strip).
- Tests: `BrowserImportGate.test.ts`, `browserImportProductSurface.test.ts`, preview IPC quarantine assert.

**Results**

- BRW-G01 full grep/delete gate: **not claimed** (readers remain in tree; product path quarantined).
- Opt-in for internal recovery: set `ZAIN_ENABLE_BROWSER_IMPORT=1` (UI still hidden until `BROWSER_IMPORT_UI_ENABLED` flipped or strip completes).

---

## Later increments (order)

2. ~~**Strip cookie import**~~ → **Increment 2 quarantine done**; remaining: full delete of BrowserImport + native secret + IPC + contracts + Settings UI + BRW-G01 grep gate.
3. **Agent partition** — ephemeral `zain-agent-<run>` (or equivalent) disjoint from Preview `persist:zain-preview-*`; BRW-AT-04 negativetest.
4. **Eval gate** — remove or default-off `preview_evaluate` outside Preview/Test registration paths; keep Preview product evaluate where required.

---

## This pass deliverables

- [x] Contract located (catalog + backlog + R17 WB0 / Q-15)
- [x] Inventory of partition / cookie import / relay / eval
- [x] Increment 1 proposed (CdpRelay cookie-method deny + test)
- [x] Backlog **Y-00 → IN_PROGRESS**
- [x] Increment 1 code — CdpRelay cookie-read deny + unit test
- [x] Increment 2 — BrowserImport product quarantine (IPC flag + UI hide + tests)
- [ ] BRW-* green — **not claimed** (BRW-AT-14 + BRW-G01 partial only)
- [ ] DONE / DONE_UNREVIEWED — **not claimed** (full strip / agent partition / eval still open)
