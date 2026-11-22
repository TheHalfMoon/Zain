# C-02 — OS lock + fencing epoch wire (2026-11-22)

```text
TASK     = C-02
STATUS   = IN_PROGRESS (increment)
BRANCH   = build/first-working
```

## Delivered

1. **HandshakeState** holds `FencingEpoch` + `IdReplayGuard`; stale-epoch → `StateError::StaleEpoch`; bump resets cmd-id space.
2. **`mint_fencing_epoch` / `load_fencing_epoch`** — fsynced `fencing_epoch` file under data root.
3. **`ChunkEnvelope` + `ChunkReassembler`** — ProtocolEnvelope `kind: chunk`; Core process still rejects inbound chunks until assembly is product-wired.
4. **Native data-root lock** — Windows `LockFileEx` / Unix `flock` (non-blocking exclusive). Second acquire → `AlreadyLocked`. Lock released on process death; lock file may remain.
5. **`--data-root <path>`** framed mode acquires lock + mints epoch into HandshakeState.
6. **`--effect-spike`** acquires lock + mints epoch; `ping` returns `fencing_epoch`.

## Tests

- `cargo test -p zain-contracts -p zain-core --lib --tests` — green (incl. state_v1 epoch tests, data_root_lock, fencing_epoch_store, protocol_v2_c02_inc1).

## Non-claims

- ProtocolVersion dual V2 deserialize not landed (v1 still rejects version 2).
- Wire `request_id` not yet renamed to `cmd_id`.
- Chunk inbound assembly not handled by Core process.
- Independent review / GATE-REV-01 not claimed.
- T16 fully product-qualified only after Server uses `--data-root` / shared root with CoreBridge.
