# F-13 — P3 seam walkthrough (S1–S8)

```text
TASK       = F-13
STATUS     = DONE_UNREVIEWED (walkthrough note; independent review still required for DONE)
BRANCH     = build/first-working
HEAD_AT    = 62941204 (tree verified 2026-11-21)
AUTHORITY  = T0 docs only. No product runtime edits.
SOURCES    = R11 §3.1–3.7; R02 §10 seam table; 14_TASK_CATALOG F-13 / C-07..C-12
VOCAB      = Core mediation PRESENT | PARTIAL | ABSENT vs C-07..C-12 product goals
             R11 drift YES | NO | PARTIAL (symbol moved or range shifted; file still present)
```

## Verdict (one screen)

All eight seam **host surfaces exist in this tree**. Product **Core mediation is ABSENT** at every seam (no `CoreBridge`, no live `effect.propose` / `dispatch` / ledger receipt wire from Server adapters). C-01 Inc1–Inc3 library spike code is adjacent substrate for S2/S3/S4b only — not wired into these hosts. R11 donor pin `36d4d711` line ranges have **drifted** on nearly every large file; several symbols renamed or relocated.

| Seam     | Intent (C-*)                   | Host in tree | Core mediation | R11 line drift |
| -------- | ------------------------------ | ------------ | -------------- | -------------- |
| S1       | Runtime policy clamp (C-07)    | PRESENT      | **ABSENT**     | YES            |
| S2       | Provider approvals (C-09)      | PRESENT      | **ABSENT**     | YES            |
| S3       | ACP fs/terminal PEP (C-08)     | PRESENT      | **ABSENT**     | YES            |
| S4 / S4b | EffectWorker + recovery (C-10) | PRESENT      | **ABSENT**     | PARTIAL / YES  |
| S5       | EventSink + compaction (C-11)  | PRESENT      | **ABSENT**     | YES            |
| S6       | MCP access (C-12)              | PRESENT      | **ABSENT**     | YES            |
| S7       | Git destructive ops (C-12)     | PRESENT      | **ABSENT**     | YES            |
| S8       | Terminals (C-12)               | PRESENT      | **ABSENT**     | YES            |

**Missing R11 path:** `apps/server/src/checkpointing/Utils.ts` — **ABSENT**. Prefix now lives at [`CheckpointService.ts:26`](D:/Zain-Dev/apps/server/src/orchestration-v2/CheckpointService.ts) as `refs/zain/orchestration-v2/checkpoints` (not R11’s `refs/zain/checkpoints`).

**PRAGMA `synchronous=NORMAL`:** moved from R11’s `DatabaseStorage.ts` cite to [`Sqlite.ts:28`](D:/Zain-Dev/apps/server/src/persistence/Sqlite.ts).

---

## Cross-cutting: Core mediation baseline

Verified by search under `apps/server/src` and `packages/provider-acp` / `packages/contracts` (`*.ts`): **no** `CoreBridge`, `effect.propose`, `open_dispatches`, `EFFECT_OUTCOME_UNKNOWN`, or `zain.run-receipts` symbols in product TypeScript. Doctor/`crates/core` identity Core and C-01 `EffectSpikeCore` library paths are **not** Server seam mediation.

C-01 inventory ([`C01_INVENTORY_2026-11-21.md`](D:/Zain-Dev/docs/zain-master-plan/work/C01_INVENTORY_2026-11-21.md)) remains the authority for spike-only PARTIAL substrate.

---

## S1 — RuntimePolicy and permission default (C-07)

**Intent.** Before a turn starts, resolve `{runtimeMode, interactionMode, cwd}` (and optional approval/sandbox overrides) from a Core grant; clamp so `full-access` / `bypassPermissions` never appear without Core authority; ship Supervised as the default.

**Primary Zain paths (exist today).**

| Path                                                                                                                                       | Verified anchors (this tree)                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`apps/server/src/orchestration-v2/RuntimePolicy.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/RuntimePolicy.ts)                       | `RuntimePolicyV2Override` L62–65 (`approvalPolicy`/`sandboxPolicy` as `Schema.Unknown`); `RuntimePolicyV2Shape.resolve` L70–75; service L77; `layer` L81–82; `layerFromProjectStore` resolve L155; override merge L212–217 |
| [`packages/contracts/src/providerPolicy.ts`](D:/Zain-Dev/packages/contracts/src/providerPolicy.ts)                                         | `"danger-full-access"` L21; `RuntimeMode` incl. `"full-access"` L25–30; **`DEFAULT_RUNTIME_MODE = "full-access"` L32**                                                                                                     |
| [`packages/contracts/src/settings.ts`](D:/Zain-Dev/packages/contracts/src/settings.ts)                                                     | import L36; decoding default L1231                                                                                                                                                                                         |
| [`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts) | query `permissionMode` / `canUseTool` L1607–1622; `permissionModeForClaudeRuntimePolicy` L2568–2613 (`bypassPermissions` / `case "full-access"`)                                                                           |
| [`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts)   | `codexRuntimeModeTurnDefaults` L721–756 (`approvalPolicy: "never"` + `dangerFullAccess` for full-access); apply L775–824                                                                                                   |
| [`apps/server/src/orchestration-v2/DispatchModeLimit.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/DispatchModeLimit.ts)               | present (ceiling helper; still treats full-access as a mode)                                                                                                                                                               |
| [`apps/web/src/components/chat/runtimeModeConfig.ts`](D:/Zain-Dev/apps/web/src/components/chat/runtimeModeConfig.ts)                       | `"full-access"` picker entry L27                                                                                                                                                                                           |
| [`apps/web/src/types.ts`](D:/Zain-Dev/apps/web/src/types.ts)                                                                               | local `DEFAULT_RUNTIME_MODE = "full-access"` L30 (does not re-export contracts alone)                                                                                                                                      |
| [`apps/web/src/composerDraftStore.ts`](D:/Zain-Dev/apps/web/src/composerDraftStore.ts)                                                     | uses `DEFAULT_RUNTIME_MODE` L1524+                                                                                                                                                                                         |

**Core mediation gap:** **ABSENT** vs C-07. Resolve is local ProjectStore/ceiling layering only; default remains `full-access`; Claude still maps full-access → `bypassPermissions`.

**R11 drift:** **YES**. Override/shape moved ~L34→L62; Claude permissionMode ~L1481→L1607 and `permissionModeForClaude*` ~L2378→L2568; Codex defaults ~L687→L721; settings default ~L1143→L1231.

---

## S2 — Provider approval callbacks (C-09)

**Intent.** Every Claude `canUseTool`, Codex approval request, and ACP `session/request_permission` decision goes through Core `effect.propose` + `dispatch` before the human prompt, with a decision receipt; `runtime-request.respond` carries the receipt.

**Primary Zain paths.**

| Path                                                                                                     | Verified anchors                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`ClaudeAdapterV2.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts)         | `canUseToolEffect` L9863; `canUseTool` wrapper L10128–10129; still wired into query options                                                                                               |
| [`CodexAdapterV2.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts)           | `item/commandExecution/requestApproval` L5302; `item/fileChange/requestApproval` L5373; `item/permissions/requestApproval` L5445; `execCommandApproval` L5585; `applyPatchApproval` L5654 |
| [`packages/provider-acp/src/server/adapter.ts`](D:/Zain-Dev/packages/provider-acp/src/server/adapter.ts) | deny `terminal/create` L6266; `writeTextFile` L6348–6352; `nativeMethod: "session/request_permission"` L6385                                                                              |
| [`RuntimeRequestService.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/RuntimeRequestService.ts)      | `respond` L52 / impl L78–118                                                                                                                                                              |

**Core mediation gap:** **ABSENT** at these hosts (human/UI / local policy path). C-01 Inc2 library models Codex approval propose→dispatch→report only — **not** called from `CodexAdapterV2`.

**R11 drift:** **YES**. Claude `canUseToolEffect` ~L9265→L9863; Codex approvals ~L5039–5396→L5302–5654; ACP permission ~L5983→L6385; terminal/create / writeTextFile ~L5876/5959→L6266/6348.

---

## S3 — ACP client policy: fs/terminal PEP (C-08)

**Intent.** ACP client fs/terminal effects are a true PEP: disposition derives from a Core grant; execution (or delegated Rust execution) runs only after grant; every effect has a ledger receipt.

**Primary Zain paths.**

| Path                                                                                                               | Verified anchors                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/provider-acp/src/server/clientPolicy.ts`](D:/Zain-Dev/packages/provider-acp/src/server/clientPolicy.ts) | `AcpRuntimePolicy` L7; `AcpPermissionDisposition` L14; symlink-aware canonicalize L40–68; `acpPermissionDisposition` L192; `acpMcpToolApprovalElicitationDisposition` L202; `acpClientExecuteDisposition` L218; `AcpApprovalGrantInput` / `AcpClientPolicyGrants` / `makeAcpClientPolicyGrants` L224–236 |
| [`adapter.ts`](D:/Zain-Dev/packages/provider-acp/src/server/adapter.ts)                                            | `terminal/create` deny L6266; `writeTextFile(..., policy.cwd)` L6348–6352                                                                                                                                                                                                                                |
| [`clientTerminals.ts`](D:/Zain-Dev/packages/provider-acp/src/server/clientTerminals.ts)                            | present (PTY helper for ACP client terminals)                                                                                                                                                                                                                                                            |

**Core mediation gap:** **ABSENT** at the PEP hosts — disposition is local `RuntimeMode` / sandboxPolicy. C-01 Inc1 library models `acp.fs.write` receipts only.

**R11 drift:** **PARTIAL**. `clientPolicy.ts` grant helpers still ~L192–236 (stable); adapter call sites drifted as in S2.

---

## S4 / S4b — EffectWorker and recovery (C-10)

**Intent.** At `OrchestrationEffectExecutorV2.execute`, revalidate Core grant before side effects and record outcome receipts (including `EFFECT_OUTCOME_UNKNOWN` on crash). On process loss, consult `core.open_dispatches` before cancel/requeue; never auto-continue before Core reconciliation.

**Primary Zain paths.**

| Path                                                                                                                  | Verified anchors                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`EffectWorker.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/EffectWorker.ts)                                     | `OrchestrationEffectExecutorV2` L59–69; `execute` L98; `switch (effect.request.type)` L100 (`provider-runtime.continue` L101, `provider-session.detach` L121, `provider-turn.start` L141, `runtime-request.respond` L389, `checkpoint.capture` L480; steer/restart/interrupt/cleanups in same switch) |
| [`EffectOutbox.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/EffectOutbox.ts)                                     | `REPLAY_SAFE_*` L125; `PROCESS_BOUND_*` L138; `cancelUnsettled` L210 / impl L439; `reconcileAfterProcessLoss` interface L220, impl L487–510 (process-bound → cancelled; replay-safe → requeued)                                                                                                       |
| [`ProviderRuntimeRecoveryService.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts) | `reconcile`/`recover` L72–76; `reconcileProjection` L205; `provider-runtime.continue` enqueue L671 / L812; `reconcile` L733; outbox reconcile L775; `recover` L828                                                                                                                                    |

**Core mediation gap:** **ABSENT**. No pre-exec Core revalidation; process-loss still marks `cancelled` (not UNKNOWN); recovery can enqueue `provider-runtime.continue` without Core `open_dispatches`.

**R11 drift:** **PARTIAL** for EffectWorker switch (L99–560 still in the same neighborhood; file grew). EffectOutbox reconcile impl ~L492→L487 (near). Recovery continue sites shifted (~L624–788 → L671/L812).

---

## S5 — EventSink and ProjectionMaintenance (C-11)

**Intent.** On commit, emit a per-run `zain.run-receipts` link (sequence ↔ Core receipt id); exempt those events from compaction; never rewrite receipt payloads; review durability vs Core FULL sync.

**Primary Zain paths.**

| Path                                                                                                | Verified anchors                                                                                             |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [`EventSink.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/EventSink.ts)                         | commit+publish under `Effect.uninterruptibleMask` L258–284; `applyStoredEvents` L355; `writeEffect` L410+    |
| [`ProjectionMaintenance.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/ProjectionMaintenance.ts) | interface now `pruneEventStore` L24–33 (R11 name `compactEventStore` **renamed**); DELETE events L172 / L214 |
| [`OrchestrationEventStore.ts`](D:/Zain-Dev/apps/server/src/persistence/OrchestrationEventStore.ts)  | prompt-dedupe payload rewrite via `json_remove` / promptSequence ~L298–306                                   |
| [`Sqlite.ts`](D:/Zain-Dev/apps/server/src/persistence/Sqlite.ts)                                    | `PRAGMA synchronous = NORMAL` L28 (R11 cited `DatabaseStorage.ts`)                                           |
| [`DatabaseStorage.ts`](D:/Zain-Dev/apps/server/src/persistence/DatabaseStorage.ts)                  | compaction scheduler calling `pruneEventStore` L101–120 — **no** synchronous pragma here                     |

**Core mediation gap:** **ABSENT**. No `zain.run-receipts` event type or compaction exemption for Core links.

**R11 drift:** **YES**. Symbol rename `compactEventStore` → `pruneEventStore`; pragma site moved to `Sqlite.ts`; DELETE line ~L344→L172/L214.

---

## S6 — MCP access (C-12)

**Intent.** Outside/inside agent MCP tools and provider-session MCP credentials are scoped by Core grants (not only read-only / runtime-ceiling classes), with receipts.

**Primary Zain paths.**

| Path                                                                                                  | Verified anchors                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`McpToolAccess.ts`](D:/Zain-Dev/apps/server/src/mcp/McpToolAccess.ts)                                | read-only refuse L93–105; wrappers `reads` L121, `readsAsCaller` L127, `actsAsCaller` L130, `writes` L145, `writesWithCapability` L166, `startsThreads` L231; full-access message L285 |
| [`threadAccess.ts`](D:/Zain-Dev/apps/server/src/mcp/threadAccess.ts)                                  | present                                                                                                                                                                                |
| [`OrchestratorMcpService.ts`](D:/Zain-Dev/apps/server/src/mcp/OrchestratorMcpService.ts)              | present (~3.2k lines)                                                                                                                                                                  |
| [`McpHttpServer.ts`](D:/Zain-Dev/apps/server/src/mcp/McpHttpServer.ts)                                | tool set `zain_thread_*` L826+; `name: "Zain"` L1187                                                                                                                                   |
| [`McpSessionRegistry.ts`](D:/Zain-Dev/apps/server/src/mcp/McpSessionRegistry.ts)                      | present                                                                                                                                                                                |
| [`auth/McpOAuth.ts`](D:/Zain-Dev/apps/server/src/auth/McpOAuth.ts)                                    | present                                                                                                                                                                                |
| [`ProviderSessionManager.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/ProviderSessionManager.ts) | `mcpCredentialIdByThread` L222; `issue` L493; `revokeProviderSession` L510                                                                                                             |
| [`WorktreeMcpService.ts`](D:/Zain-Dev/apps/server/src/mcp/WorktreeMcpService.ts)                      | present                                                                                                                                                                                |

**Core mediation gap:** **ABSENT**. Access classes are local MCP invocation scope; credential issue is not bound to a Core grant id.

**R11 drift:** **YES**. Read-only gate ~L70→L93; wrappers shifted; HTTP tool list ~L752→L826; server name L1082→L1187; credential issue ~L437–487→L493–510. Identity already `zain_*` / `Zain` (F-03 progress vs donor `t3_*`).

---

## S7 — Git destructive operations (C-12)

**Intent.** Gate `clean -fd`, checkpoint restore, ref delete, push, worktree add/remove, and workflow PR merge/push through Core with receipts.

**Primary Zain paths.**

| Path                                                                                                         | Verified anchors                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`GitVcsDriver.ts`](D:/Zain-Dev/apps/server/src/vcs/GitVcsDriver.ts)                                         | `pushCurrentBranch` interface L330; `captureCheckpoint` L901; `update-ref` write L1288; `restoreCheckpoint` L1298; **`clean -fd` L1357–1360** (Z-27 quarantine comment L1348); `update-ref -d` L1536 |
| [`GitVcsDriverCore.ts`](D:/Zain-Dev/apps/server/src/vcs/GitVcsDriverCore.ts)                                 | reset sites ~L2479 / L4506–4509; `pushCurrentBranch` L2658+; **`git worktree add` L4222** (createWorktree)                                                                                           |
| [`git/GitManager.ts`](D:/Zain-Dev/apps/server/src/git/GitManager.ts)                                         | present                                                                                                                                                                                              |
| [`git/GitWorkflowService.ts`](D:/Zain-Dev/apps/server/src/git/GitWorkflowService.ts)                         | present                                                                                                                                                                                              |
| [`orchestration-v2/CheckpointService.ts`](D:/Zain-Dev/apps/server/src/orchestration-v2/CheckpointService.ts) | **`CHECKPOINT_REFS_PREFIX = "refs/zain/orchestration-v2/checkpoints"` L26** (replaces missing `checkpointing/Utils.ts`)                                                                              |
| [`checkpointing/CheckpointStore.ts`](D:/Zain-Dev/apps/server/src/checkpointing/CheckpointStore.ts)           | present                                                                                                                                                                                              |

**Core mediation gap:** **ABSENT**. Destructive git runs under Server/VCS drivers with product policy (e.g. Z-27 quarantine) but no Core grant gate.

**R11 drift:** **YES**. capture/restore/clean ~L819/1161/1213 → L901/1298/1360; worktree add ~L3696→L4222; **Utils.ts path ABSENT** (prefix + name changed).

---

## S8 — Terminals (C-12)

**Intent.** Gate T3/Zain-initiated PTY spawn and writes through Core (RPC scope `terminal:operate` remains the product surface).

**Primary Zain paths.**

| Path                                                                                   | Verified anchors                                                                       |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [`terminal/Manager.ts`](D:/Zain-Dev/apps/server/src/terminal/Manager.ts)               | `TerminalManager` L168–236; `ptyAdapter.spawn` L2374; `open` L2960; `write` L3315–3328 |
| [`terminal/NodePtyAdapter.ts`](D:/Zain-Dev/apps/server/src/terminal/NodePtyAdapter.ts) | `nodePty.spawn` L255; `write` L181                                                     |

**Core mediation gap:** **ABSENT**. Local TerminalManager / node-pty only.

**R11 drift:** **YES**. spawn ~L2239→L2374; open ~L2838→L2960; write ~L3126→L3315.

---

## Learning budget / C-01 use

F-13’s job is the owned map before wiring C-01/C-07..C-12. Practical order from R02 §10 + this tree:

1. **S3 + S2 hosts** (already C-01 spike targets) — adapter wire is the first product mediation.
2. **S4 / S4b** — replace cancel-only process-loss with UNKNOWN + `open_dispatches`.
3. **S1** — remove selectable `full-access` / default Supervised once Core grants exist.
4. **S5** — receipt link events + compaction exemption.
5. **S6 / S7 / S8** — C-12 class mediation after CoreBridge (C-06) exists.

Do **not** trust R11 line cites without re-opening files; prefer this note’s anchors on `build/first-working`.

---

## Evidence checklist

- [x] Opened/verified primary paths under orchestration-v2, provider-acp, contracts, vcs, terminal, mcp
- [x] Cited real symbols/lines from this tree (not donor pin alone)
- [x] Core mediation graded vs C-07..C-12
- [x] R11 drift called out honestly (including missing `checkpointing/Utils.ts`)
- [x] Independent review (required before backlog `DONE` — IRP-1 `PASS` in `work/REVIEW_F13_2026-11-27.md`)

## 2026-11-27 addendum (@`d0b9ad9c` / `81564729` anchor refresh)

- **Coverage & review reports:** See [`COVERAGE_2026-11-27.md`](./COVERAGE_2026-11-27.md) for the live `S1–S8` matrix reconciled against `EGM_IMPLEMENTATION_REVIEW_2026-11-27.md` §3 and Option A (`81564729`, `ADR-Z01`), and [`REVIEW_F13_2026-11-27.md`](./REVIEW_F13_2026-11-27.md) for the IRP-1 independent review.
- **Anchor updates since `62941204`:**
  - `S1`: `CodexAdapterV2.ts` `codexRuntimeModeTurnDefaults` shifted `L721 -> L722`; `DEFAULT_RUNTIME_MODE = "full-access"` (`packages/contracts/src/providerPolicy.ts:32`) remains local-only (**UNMEDIATED**).
  - `S2`: `CodexAdapterV2.ts` approval handlers shifted to `L5303, L5383, L5464, L5534, L5613, L5691`; `afterCodexApprovalDecision` wired at `L5369, L5450, L5522, L5677, L5754` -> `apps/server/src/coreBridge/codexCoreMediation.ts#L18-L21`, **gated off by default** at `81564729` unless `ZAIN_CORE_MEDIATION_SPIKE="1"` or `ZAIN_REQUIRE_CORE_MEDIATION="1"`; `allowance.has(...)` (`L5313,L5393,L5623,L5701`), `mcpServer/elicitation/request` (`L5534-L5611`), `ClaudeAdapterV2.ts#L9863`, and ACP `adapter.ts#L6368-L6398` remain **UNMEDIATED**.
  - `S3`: `AntigravityClientFiles.ts#L116-L164` retains `writeAntigravityClientTextFile` + `recordAcpFsWriteThroughCore` as `C-01`/`C-08` evidence, unwired from `AntigravityAdapterV2.ts#L252-L261` at `81564729` (matching `AntigravityAcpSupport.ts:132` `writeTextFile: false`; **spike hooks gated off by default**; write confinement labelled `'not confined'` until `H-08`). Symlink tests (file symlinks at `AntigravityAdapterV2.test.ts:379,386`, `AntigravityChildWork.test.ts:207,252`, `AntigravityTurnOutcome.test.ts:189`, and directory symlink at `AntigravityChildWork.test.ts:242`) are **covered by test, not executed on this host** due to unprivileged Windows `EPERM`. Devin `clientTerminals` (`packages/provider-acp-registry/src/server/adapter.ts:299-306`) and `terminal/create` (`adapter.ts:6257`) remain **UNMEDIATED**.
  - `S4/S4b, S5, S6, S7, S8`: Core mediation remains **UNMEDIATED** (`Sqlite.ts:28` `synchronous = NORMAL`; `zainMcpToolPresentation.ts:90-96` retains `"t3_code"` aliases + duplicate `"zain"`).
- **Build Learning:** Keep line-anchor walkthroughs tied to commit SHAs and re-check downstream spike wiring whenever R1 `C-01` experiments touch R0b adapters (`F-13` anchors shifted once `codexCoreMediation` and `AntigravityClientFiles` landed).
