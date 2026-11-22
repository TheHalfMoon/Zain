# C-01 Increment 5 — effect-spike RPC + mediation helpers (2026-11-22)

```text
TASK     = C-01
INC      = 5
STATUS   = IN_PROGRESS (Core authority IPC for S2/S3 spike landed; live adapter hosts still partial)
BRANCH   = build/first-working
```

## Why

Inc4 proved Health against packaged `zain-core`. Product GO still needs Trusted Core to authorize ACP writes and Codex approvals with durable receipts. Protocol v2 (C-02) is not ready; this increment adds `zain-core --effect-spike <root>` JSONL RPC over the same binary.

## Change

| Path                                              | Role                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------ |
| `crates/core/src/effect_spike_rpc.rs`             | JSONL propose/dispatch/report/reconcile/ping                       |
| `crates/core/src/main.rs`                         | `--effect-spike <root>` entry (default mode remains framed Health) |
| `apps/server/src/coreBridge/EffectSpikeClient.ts` | Persistent JSONL client                                            |
| `apps/server/src/coreBridge/mediateEffect.ts`     | S3 write + S2 approval mediation helpers                           |
| `apps/server/src/coreBridge/coreMediationGate.ts` | Opt-in / fail-closed open gate (`ZAIN_REQUIRE_CORE_MEDIATION`)     |

## Proven

| Case                                              | Result                                                |
| ------------------------------------------------- | ----------------------------------------------------- |
| Manual smoke propose on release `zain-core.exe`   | PASS — receipt line `effect.propose` / `acp.fs.write` |
| `mediateAcpFsWrite` propose→dispatch→write→report | PASS (vp test when Core present)                      |
| `mediateCodexExecApproval` Core receipt           | PASS (vp test when Core present)                      |
| Missing Core fail-closed                          | PASS                                                  |

## Live adapter wire (this increment)

| Seam   | Host                                   | Status                                                                                                                                                            |
| ------ | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S2** | `CodexAdapterV2` `execCommandApproval` | **PARTIAL** — calls `recordCodexApprovalThroughCore` after human decision; soft-skip if Core absent unless `ZAIN_REQUIRE_CORE_MEDIATION=1` (then die/fail-closed) |
| **S3** | ACP `writeTextFile` hosts              | **ABSENT** — helpers ready (`mediateAcpFsWrite`); hosts not yet calling them                                                                                      |

## Explicit non-claims

- Not every Codex approval surface (fileChange/permissions/applyPatch) is mediated yet — only `execCommandApproval`.
- Not C-02 protocol kinds; not C-03 rusqlite ledger; not C-06 full CoreBridge lifecycle.
- Spike propose currently ALLOW-shaped (library policy); A2 approval UX still separate.

## Next

1. Mediate remaining Codex approval handlers + ACP `writeTextFile` hosts via `mediateAcpFsWrite`.
2. OS kill of effect-spike process → reconcile UNKNOWN.
3. Founder go/no-go for C-01 product CONDITIONAL GO.
