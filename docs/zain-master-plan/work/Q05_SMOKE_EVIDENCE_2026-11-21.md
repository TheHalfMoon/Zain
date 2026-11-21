# Q-05 / Q-06 evidence — 2026-11-21

BRANCH = `build/first-working`
HEAD_AT_RECORD = see `git log -1`

## Artifacts

- Installer: `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`
- Installer SHA256: `67E12341E42367C1FA4FC5F74925E3231822A681AB5A2F520DEBEB6E8F2FDF72`
- Silent install: `/S /D=D:\zain-build\smoke-install` → exit 0
- Smoke harness: `scripts/smoke-fwb01.ts` + `scripts/smoke-desktop-app.ts`
- Screenshots: `D:\zain-build\fwb01-artifacts\`

## Q-06 defects closed

| Defect                                                         | Fix                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------ |
| Packaged launch `yield* undefined` on `DesktopClerk.configure` | Restore no-op `Effect.void` (`dfee8ec2`)                           |
| Smoke temp paths still used `t3`                               | Renamed to `zain`                                                  |
| Sidebar brand rendered donor **T3** letterform SVG + "Code"    | Replaced `ZainWordmark` with Zain text mark; removed "Code" suffix |
| Ghostty input class `t3-ghostty-input`                         | Renamed to `zain-ghostty-input`                                    |
| False-positive provider PASS matching user prompt text         | Require token in `[data-message-role="assistant"]`                 |

## FWB-01 results (honest, installed build `dfee8ec2` payload)

| Step                           | Result | Evidence                                                                               |
| ------------------------------ | ------ | -------------------------------------------------------------------------------------- |
| Install unsigned NSIS          | PASS   | silent install exit 0                                                                  |
| Launch desktop + seeded thread | PASS   | `FWB_DOCUMENT_TITLE=Zain (Beta)`; thread message visible                               |
| Terminal command               | PASS   | PowerShell wrote `fwb-terminal-out.txt` in project cwd                                 |
| Create worktree                | PASS   | `git worktree add` under `.zain/worktrees/fwb-smoke`                                   |
| Diff review                    | PASS   | dirty file visible in Diff surface                                                     |
| Real provider turn             | FAIL   | UI showed **Usage limit reached** on **6 Astra Medium**; assistant token never arrived |

## Status

`FEASIBILITY_COMPLETE_WITH_FAILURES` — core app paths pass; provider turn blocked by model usage limit on the selected picker entry (not by missing `~/.codex` credentials).

Codex CLI is installed (`codex-cli 0.163.0`) and `~/.codex/auth.json` is present. No tokens were copied into Zain config.

Codex CLI probe (`codex exec`) also failed with: `You've hit your usage limit... try again at 9:34 AM.` So the declared Codex route is authenticated but quota-blocked right now — not a missing-credential case.

## Identity notes

- Document title: `Zain (Beta)`
- Prior screenshots showed donor **T3** wordmark SVG beside "Code" (read as "T3 Code"); source fix landed; requires desktop rebuild to appear in the installed payload.

## Next

1. Rebuild desktop so brand mark + ghostty class ship in the installer
2. Force Codex route for provider turn (or wait for Astra quota) and re-run provider step
3. Enter R0b: Z-27 checkpoint quarantine, Z-13 external editor, Z-30 harness
