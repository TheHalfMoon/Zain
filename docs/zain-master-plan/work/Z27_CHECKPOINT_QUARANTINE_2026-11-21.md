# Z-27 evidence — 2026-11-21

BRANCH = `build/first-working`

## Change

Before `git clean -fd` in `restoreCheckpoint`, untracked non-ignored files are moved to
`{git-common-dir}/zain-checkpoint-quarantine/<stamp>/` with `manifest.json`.

Also renamed temp index prefix `t3-checkpoint-index-` → `zain-checkpoint-index-`.

## Tests

`vp test run src/vcs/GitVcsDriver.test.ts -t restore` → 3 passed (includes new quarantine test).

## Remaining for full Z-27

- UI: show quarantined paths + restore-from-quarantine action
- Enforce free-space 10% cap (bytes cap 2 GiB implemented)
- Optional mirror into `ServerConfig.stateDir` per Z-27 wording
