# Z-13 evidence — 2026-11-21

BRANCH = `build/first-working`
STATUS = **PASS** (unit + installed-path Node journey with fake editor)

## Finding

Open-in-external-editor is already implemented as COPY from the admitted donor tree:

- `apps/server/src/process/externalLauncher.ts` — `launchEditor`, editor discovery, Windows `.exe` resolution (avoids bare `.cmd` shims where required); rejects shell shim launches when args contain control chars / `"` (`ExternalLauncherUnsupportedTargetError`)
- Wired via `apps/server/src/ws.ts` → `WS_METHODS.shellOpenInEditor` (`shell.openInEditor`)
- Client: `shellEnvironment.openInEditor` (`packages/client-runtime/src/state/shellCommands.ts`)

## Unit tests

```powershell
cd D:\Zain-Dev\apps\server
vp test run src/process/externalLauncher.test.ts
```

Result: **12 passed**, 14 skipped (2026-11-21).

Covered in-unit: Windows `.cmd` shim escaping for unicode/`&`/`%`/`^`; reject paths with `"`, CR, LF before shell spawn; `.exe` preference via `resolveSpawnCommand`.

## Installed journey (J13) — fake-editor recorder

UI open-from-diff/chat/terminal on `Zain.exe` is **deferred** (heavy Playwright surface). Instead, J13 verifies the **same production launch path** the installer ships (`ExternalLauncher.launchEditor` → `resolveSpawnCommand` → spawn) against a deterministic `code.exe` that records argv, with a canary `.exe` to prove no extra commands run.

### Artifacts

| Path                                      | Role                                              |
| ----------------------------------------- | ------------------------------------------------- |
| `scripts/journeys/j13-external-editor.ts` | Journey runner                                    |
| `scripts/journeys/lib/fake-editor.ts`     | Compiles fake `code.exe` + `canary.exe` via `csc` |
| `D:\zain-build\journey-j13\run3\`         | Results + argv logs (also run1/run2)              |

### How to run

```powershell
cd D:\Zain-Dev
node --experimental-strip-types scripts/journeys/j13-external-editor.ts `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --artifacts-dir D:\zain-build\journey-j13\run3
```

Defaults: executable `D:\zain-build\smoke-install\Zain.exe`, artifacts `D:\zain-build\journey-j13\run1`.

### Results (run3, 2026-11-21; run1/run2 identical PASS)

```
JOURNEY_STATUS=J13_PASSED
JOURNEY_RESULTS={"installedExe":"PASS","fakeEditorBuild":"PASS","openGotoExe":"PASS","negativeMetaExe":"PASS","negativeQuoteShim":"PASS","resolveSpawnEscape":"PASS"}
EXIT=0
```

| Step                 | Result | Proof                                                                                                                  |
| -------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------- |
| `installedExe`       | PASS   | `D:\zain-build\smoke-install\Zain.exe` exists                                                                          |
| `fakeEditorBuild`    | PASS   | `csc` → `work\bin\code.exe` + `canary.exe`                                                                             |
| `openGotoExe`        | PASS   | argv `["--goto","…\note.ts:12:4"]` in `open-goto-argv.json`                                                            |
| `negativeMetaExe`    | PASS   | Single argv for `R&D (100%) ^draft.ts:3:7`; canary marker absent                                                       |
| `negativeQuoteShim`  | PASS   | `.cmd`-only PATH + `"` in target → `ExternalLauncherUnsupportedTargetError`; canary not fired; fake editor not spawned |
| `resolveSpawnEscape` | PASS   | `resolveSpawnCommand` shell line caret-escapes `& % ^ "` (see `resolve-spawn-escape.txt`)                              |

Recorded escape line:

```
^"C:\tools\vp.cmd^" ^"--goto^" ^"D:\ws\R^&D^ ^(100^%^)\a^^b\^"c.ts:1:1^" ^"^%PATH^%^"
```

## Acceptance mapping

| Criterion                             | Evidence                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------- |
| Editor opens at file:line             | Fake `code.exe` received `--goto` + `path:line:col` via production `launchEditor`      |
| Resolves `.exe` / cmd escaping        | Happy path used `code.exe` (`shell:false`); escape matrix + shim reject cover cmd path |
| Negative `& % ^ "` — no extra command | Meta filename → one argv, canary clean; quote → unsupported target, canary clean       |
| Diff/chat/terminal UI triggers        | Deferred — same RPC/launcher path; UI journey can extend J13 later                     |
| External edit refreshes diff ≤2s      | Out of scope for this increment (needs UI + file watcher)                              |

## Still open (optional follow-ups)

- [ ] Playwright UI: diff line / chat file ref / terminal path → `shell.openInEditor` on installed `Zain.exe`
- [ ] External-edit → workbench diff refresh ≤2s timing gate
