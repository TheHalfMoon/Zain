# Z-13 evidence — 2026-11-21

## Finding

Open-in-external-editor is already implemented as COPY from the admitted donor tree:

- `apps/server/src/process/externalLauncher.ts` — `launchEditor`, editor discovery, Windows `.exe` resolution (avoids bare `.cmd` shims where required)
- Wired via `apps/server/src/ws.ts` → `WS_METHODS.shellOpenInEditor`

## Tests

`vp test run src/process/externalLauncher.test.ts` → **12 passed**, 14 skipped.

## Remaining for full Z-13 acceptance

- Journey recording on the **installed** build (diff line / chat file ref / terminal path → editor at file:line)
- Negative escaping cases with `& % ^ "` in filenames on Windows installer smoke
