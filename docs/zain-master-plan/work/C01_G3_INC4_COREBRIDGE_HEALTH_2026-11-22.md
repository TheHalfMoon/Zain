# C-01 Increment 4 — CoreBridge Health fail-closed (2026-11-22)

```text
TASK     = C-01
INC      = 4
STATUS   = IN_PROGRESS (Health probe landed; effect IPC + live S2/S3 still open)
BRANCH   = build/first-working
```

## Why

Inventory A5 was ABSENT: packaging (F-10) ships `zain-core` but Server never spawned it. Founder brief requires product Core wiring once C-00 closeout permits entry. Full C-06 (restart/lifecycle/import guard) remains later; this is the fail-closed Health stub the spike needs.

## Change

| Path                                                | Role                                                                        |
| --------------------------------------------------- | --------------------------------------------------------------------------- |
| `apps/server/src/coreBridge/frameCodec.ts`          | 4-byte BE length-prefixed JSON (matches `crates/contracts`)                 |
| `apps/server/src/coreBridge/resolveZainCorePath.ts` | `ZAIN_CORE_PATH` → `{resources}/zain-core/zain-core[.exe]`                  |
| `apps/server/src/coreBridge/CoreBridge.ts`          | `probeCoreHealth` / `requireCoreHealthy` — spawn, Health request, tear down |

## Proven (tests)

| Case                                            | Expected                               |
| ----------------------------------------------- | -------------------------------------- |
| Missing binary                                  | `CoreBridgeError` `core_missing`       |
| Mock Core returns `version` instead of `health` | `unexpected_response`                  |
| Smoke-install `zain-core.exe` Health            | `status=healthy` when artifact present |

## Explicit non-claims

- Not C-06 complete (no supervised restart loop, no static import guard).
- Not S2/S3 mediation — ACP/Codex adapters still bypass Core.
- Not effect propose/dispatch protocol kinds (C-02 / next Inc).
- Health success ≠ authorization of filesystem or process effects.

## Next Inc

1. Effect-spike IPC through Core (library already in `effect_spike.rs`) or equivalent fail-closed gate.
2. Wire one ACP `writeTextFile` host + one Codex approval path to require Core.
3. Negative: Core crash mid-flight → UNKNOWN / refuse.
