# Q-02 identity / coexistence inventory (2026-11-21)

```text
TASK = Q-02
DEPENDS = Q-01 (imported + DEC-17 renamed)
BRANCH = build/first-working
```

## Path classes

| Path class        | Site                                      | Zain behaviour                                                       |
| ----------------- | ----------------------------------------- | -------------------------------------------------------------------- |
| App home          | `DesktopStatePaths.resolveDesktopBaseDir` | Default `~/.zain-ide` (never `~/.t3`); override via `ZAIN_HOME` only |
| State dir         | `resolveDesktopStateDir`                  | `userdata` or `dev` under the Zain base                              |
| Electron userData | `DesktopUserData`                         | Profiles `zain-dev` / `zain-v2`; app data under `…/zain`             |
| CLI shim          | `DesktopCliShim`                          | Writes `zain.cmd` / `zain`; sets `ZAIN_HOME`; marker is Zain-owned   |
| Protocol          | `ElectronProtocol`                        | `zain://` / `zain-dev://`                                            |
| App ID            | `DesktopEnvironment`                      | `io.github.thehalfmoon.zain` / `.dev`                                |
| Server OTLP       | `apps/server/src/config.ts`               | `zain-server` / namespace `zain` / tag `zain/config/ServerConfig`    |
| Ambient donor env | `DesktopConfig.stripDonorAmbientEnv`      | Drops `T3CODE_*`, `T3_*`, `ORCA_*` before config resolution          |

## Coexistence rules

1. Zain never reads or writes `~/.t3` or `%APPDATA%\T3*` as its own state.
2. Ambient `T3CODE_HOME` does not become Zain home (`ZAIN_HOME` only).
3. Protocol / single-instance / product names are Zain after DEC-17.
4. Donor provenance stays in `third_party/t3code` and `docs/vendor/t3code` only.

## Tests

- `apps/desktop/src/app/DesktopStatePaths.test.ts` (Q-02 path oracle)
- Minimal node oracle executed 2026-11-21: PASS (default `\.zain-ide`, no `.t3`)

## Remaining before Q-02 DONE

- Full desktop unit run after `pnpm install --frozen-lockfile`
- Synthetic T3 profile fixture proving no cross-read (FWB-02..04) once install exists

- **Build Learning:** Coexistence overlays must wire `stripDonorAmbientEnv` directly into production startup and child-process spawn paths (`DesktopConfig` + `DesktopBackendConfiguration`), not only test layers, and eliminate residual `T3` CLI namespaces/commands (`DesktopCliCommand`, `DesktopBackendPool`, `binCli`).
