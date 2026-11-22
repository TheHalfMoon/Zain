# C-01 Increment 6 — OS kill of live `--effect-spike` → UNKNOWN (2026-11-22)

```text
TASK     = C-01
INC      = 6
STATUS   = IN_PROGRESS (OS kill proven for effect-spike RPC; C-01 not DONE)
BRANCH   = build/first-working
CORE     = D:\zain-build\rust-target\x86_64-pc-windows-msvc\release\zain-core.exe
ROOT     = D:\zain-build\c01-spike-os-kill
```

## Procedure

1. Start `zain-core --effect-spike <root>`
2. `propose_acp_fs_write` → `dispatch`
3. **Kill** the Core process (no `report`)
4. Restart `--effect-spike` on the same root
5. `open_dispatches` shows the open dispatch
6. `reconcile_after_process_loss` → `EFFECT_OUTCOME_UNKNOWN`

## Result

```text
KILLED exit=-1
OPEN: ... dispatch-2 ... acp.fs.write ...
RECONCILE: ... "outcome":"EFFECT_OUTCOME_UNKNOWN" ...
GO os-kill-effect-spike-unknown
```

Receipt seq 3: `effect.report` / `EFFECT_OUTCOME_UNKNOWN`.

## Claims

| Claim                                                                          | Result   |
| ------------------------------------------------------------------------------ | -------- |
| Live OS process loss of `zain-core --effect-spike` between dispatch and report | **PASS** |
| Reopen restores open dispatch from JSONL                                       | **PASS** |
| Reconcile → `EFFECT_OUTCOME_UNKNOWN`                                           | **PASS** |

## Non-claims

- Not kill of framed Health-only mode mid-handshake (different path).
- Not product Server-supervised CoreBridge restart loop (C-06).
- Not founder-final C-01 DONE.
