# Z-27 evidence — 2026-11-21

## Delivered

1. Before `git clean -fd`, quarantine untracked non-ignored files to `{git-common-dir}/zain-checkpoint-quarantine/<stamp>/` with `manifest.json`.
2. `listCheckpointQuarantines` + `restoreCheckpointQuarantineEntry` (copy back; path-escape refused).
3. Renamed `t3-checkpoint-index-` → `zain-checkpoint-index-`.
4. Retention prune (14d) + 2 GiB byte cap.

## Tests

`vp test run src/vcs/GitVcsDriver.test.ts -t "quarantines untracked"` → PASS (quarantine + list + restore).

## Remaining

- Wire UI surface to call `vcs.listCheckpointQuarantines` / `vcs.restoreCheckpointQuarantineEntry`
- Optional mirror into `ServerConfig.stateDir`
