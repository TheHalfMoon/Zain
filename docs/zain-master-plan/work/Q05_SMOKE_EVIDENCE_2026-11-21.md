# Q-05 / Q-06 evidence — 2026-11-21

BRANCH = `build/first-working`
HEAD_AT_WORDMARK_BUILD = `93d307e4`
HEAD_AT_PROVIDER_PASS = `de05ca24`

## Artifacts

- Installer: `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`
- Installer SHA256 (wordmark rebuild): `F5087920554E3A00314F437A1DFF29FB14D594814300B22CE211B6DF4EBC4F19`
- Silent install: `/S /D=D:\zain-build\smoke-install` → exit 0
- Harness: `scripts/smoke-fwb01.ts`, `scripts/smoke-desktop-app.ts`
- Screenshots (provider pass): `D:\zain-build\fwb01-artifacts-provider2\`

## Q-06 defects closed

| Defect                                                         | Fix                                                       |
| -------------------------------------------------------------- | --------------------------------------------------------- |
| Packaged launch `yield* undefined` on `DesktopClerk.configure` | `Effect.void` no-op (`dfee8ec2`)                          |
| Sidebar brand showed donor **T3** letterform + "Code"          | Zain text wordmark (`d00fbbcc`); rebuilt into installer   |
| Ghostty class `t3-ghostty-input`                               | `zain-ghostty-input`                                      |
| False-positive provider PASS                                   | Require assistant `[data-message-role="assistant"]` token |
| Provider smoke stuck on open model picker                      | Close picker + Ctrl+Enter fallback (`de05ca24`)           |

## FWB-01 results (installed wordmark build + provider)

| Step                   | Result | Evidence                                                 |
| ---------------------- | ------ | -------------------------------------------------------- |
| Install                | PASS   | silent install; `Zain.exe` present                       |
| Launch + seeded thread | PASS   | `FWB_DOCUMENT_TITLE=Zain (Beta)`; sidebar brand **Zain** |
| Terminal command       | PASS   | wrote `fwb-terminal-out.txt` in project cwd              |
| Worktree               | PASS   | `.zain/worktrees/fwb-smoke`                              |
| Diff review            | PASS   | dirty file visible in Diff surface                       |
| Provider turn          | PASS   | assistant message contained `ZAIN_FWB_PROVIDER_*` token  |

## Status

**`FIRST_WORKING_BUILD_PASSED`**

```
FWB_RESULTS={"launch":"PASS","terminal":"PASS","worktree":"PASS","diff":"PASS","provider":"PASS"}
```

Evidence dir: `D:\zain-build\fwb01-artifacts-provider2\`

- **Build Learning:** Smoke harnesses must exercise Zain's own worktree creation path cleanly without forcing telemetry/update overrides, unwrap `Option` values explicitly before Electron protocol CSP setup, and capture cold-cache timing/disk/RAM metrics at run time.
