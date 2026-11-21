# Q-05 / Q-06 evidence — 2026-11-21

BRANCH = `build/first-working`
HEAD_AT_WORDMARK_BUILD = `93d307e4`

## Artifacts

- Installer: `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`
- Installer SHA256 (wordmark rebuild): `F5087920554E3A00314F437A1DFF29FB14D594814300B22CE211B6DF4EBC4F19`
- Silent install: `/S /D=D:\zain-build\smoke-install` → exit 0
- Harness: `scripts/smoke-fwb01.ts`, `scripts/smoke-desktop-app.ts`
- Screenshots: `D:\zain-build\fwb01-artifacts-wordmark\`

## Q-06 defects closed

| Defect                                                         | Fix                                                       |
| -------------------------------------------------------------- | --------------------------------------------------------- |
| Packaged launch `yield* undefined` on `DesktopClerk.configure` | `Effect.void` no-op (`dfee8ec2`)                          |
| Sidebar brand showed donor **T3** letterform + "Code"          | Zain text wordmark (`d00fbbcc`); rebuilt into installer   |
| Ghostty class `t3-ghostty-input`                               | `zain-ghostty-input`                                      |
| False-positive provider PASS                                   | Require assistant `[data-message-role="assistant"]` token |

## FWB-01 results (installed wordmark build)

| Step                   | Result      | Evidence                                                                                       |
| ---------------------- | ----------- | ---------------------------------------------------------------------------------------------- |
| Install                | PASS        | silent install; `Zain.exe` present                                                             |
| Launch + seeded thread | PASS        | `FWB_DOCUMENT_TITLE=Zain (Beta)`; sidebar brand **Zain**                                       |
| Terminal command       | PASS        | wrote `fwb-terminal-out.txt` in project cwd                                                    |
| Worktree               | PASS        | `.zain/worktrees/fwb-smoke`                                                                    |
| Diff review            | PASS        | dirty file visible in Diff surface                                                             |
| Provider turn          | SKIP / FAIL | Codex/Astra usage limit until ~09:34; `--skip-provider` after quota confirmed via `codex exec` |

## Status

`PARTIAL_SMOKE_NO_CREDENTIALS` is **not** accurate for this machine (credentials exist). Honest status:

**`FEASIBILITY_COMPLETE_WITH_FAILURES`** — core paths pass; live provider turn blocked by OpenAI usage limit (`try again at 9:34 AM`).

After quota resets, re-run without `--skip-provider` for `FIRST_WORKING_BUILD_PASSED`.
