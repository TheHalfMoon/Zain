# Z-27 evidence — 2026-11-21

## Delivered

1. Before `git clean -fd`, quarantine untracked non-ignored files to `{git-common-dir}/zain-checkpoint-quarantine/<stamp>/` with `manifest.json`.
2. `listCheckpointQuarantines` + `restoreCheckpointQuarantineEntry` (copy back; path-escape refused).
3. Renamed `t3-checkpoint-index-` → `zain-checkpoint-index-`.
4. Retention prune (14d) + 2 GiB byte cap.
5. Settings → Source Control quarantine UI (`apps/web/src/components/settings/CheckpointQuarantineSettings.tsx` calling `vcs.listCheckpointQuarantines` / `vcs.restoreCheckpointQuarantineEntry`), verified end-to-end on installed Windows NSIS `Zain-0.1.6-x64.exe` (`28E3EAD79D61BB750A0FBD7D1854052E58898379F855D3109CFCF8D11FB7CFE2`) via `scripts/journeys/j18-restore-checkpoint.ts` (`J18_PASSED`).

## Tests & Mutation Control

- `vp test run src/vcs/CheckpointQuarantine.test.ts --maxWorkers=1` → PASS
- `vp test run src/vcs/GitVcsDriver.test.ts -t "quarantines untracked|Z-27 mutation control" --maxWorkers=1` → PASS (guard active preserves `keep-me.txt` in quarantine + lists entry; mutant `__testSkipQuarantineOnRestore: true` runs `git clean -fd` directly, destroying `keep-me.txt` and yielding `[]` in `listCheckpointQuarantines`).
- Installed NSIS `j18-restore-checkpoint.ts` → `J18_PASSED` (`fixtureSeed`, `quarantineOnRestore`, `listQuarantine`, `restoreFromQuarantine`, `launch`, `settingsSourceControl`, `quarantineUi` all PASS).
