# C-00 — Windows feasibility inventory + FG-01 basic probe (2026-11-21)

```text
TASK     = C-00
STATUS   = IN_PROGRESS (Inc 1 inventory + FG-01 basic + FG-01b job-at-creation)
BRANCH   = build/first-working
HOST     = Windows 11 (build 26300 family per founder env)
ARTIFACT = D:\zain-build\c00-spike\
```

## Catalog ask

Throwaway spikes (no product Core): Job Object containment incl. ConPTY children; Core-owned approval + `webauthn.dll` assertion in Rust; handle-relative no-reparse file ops; Chromium session proxy coverage. Each FG GO/NO-GO; NO-GO → documented weaker claim (17 §4.5) before P3.

## FG matrix

| ID        | Spike                                                                                                  | In-tree today                                                                                                          | Inc 1 result                                                                         | Weaker claim if NO-GO                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| **FG-01** | Job Object at creation for ConPTY children (`PROC_THREAD_ATTRIBUTE_JOB_LIST`, `KILL_ON_JOB_CLOSE`)     | **ABSENT** product ProcessHost (C-25). Reference only in specs/R13.                                                    | **CONDITIONAL GO** — basic + job-at-creation proven. **ConPTY children still OPEN.** | 17 §3: `taskkill`-style best effort; process effects stay UNKNOWN; R1 claim text says so |
| **FG-02** | Core-owned approval surface + `webauthn.dll` `WebAuthNAuthenticatorGetAssertion` verified in Rust      | **ABSENT** (`zain-approve` not present). Desktop Preview passkeys exist but electron-webauthn stripped (Q-03/F-20).    | **NOT RUN**                                                                          | 17 §4.5 → A2 (isolated Electron + Chromium WebAuthn) or A3 (TOTP); never silent A1       |
| **FG-03** | Handle-relative no-reparse file ops (NtCreateFile relative + reparse reject)                           | **ABSENT** product fs-gate (H-08).                                                                                     | **NOT RUN**                                                                          | Document object-authority gap; block H-08 product claims                                 |
| **FG-04** | Chromium session proxy covers fetch/XHR/WS/workers/beacons/subresources/redirects                      | **PARTIAL** — Y-00 Preview hardening (CDP cookie deny, BrowserImport quarantine); full connection-level proxy is Y-10. | **NOT RUN** (Y-00 evidence only)                                                     | Fail-closed browser egress claims deferred; Y-10 residual                                |
| **FG-05** | (Catalog FG-01..05 — treat remaining as ConPTY nested-job + quiescence attestation companion to FG-01) | **ABSENT**                                                                                                             | **NOT RUN**                                                                          | Same as FG-01 weaker claim                                                               |

## FG-01 basic probe (2026-11-21)

Path: `D:\zain-build\c00-spike\fg01\Fg01.cs` → `Fg01.exe`

What was proven on this host:

- `CreateJobObject` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` via `SetInformationJobObject`
- Spawn `cmd.exe` child, **post-create** `AssignProcessToJobObject`, `TerminateJobObject` → child exits
- Result line: `GO fg01-basic-job-kill-on-close childExit=1` · `FG01_EXIT=0`

What was **not** proven after Inc1 basic (see FG-01b for item 1):

1. ~~`CREATE_SUSPENDED` + `PROC_THREAD_ATTRIBUTE_JOB_LIST`~~ → **proven in FG-01b**
2. ConPTY-spawned children inherit / stay inside the nested job
3. Nested outer Server job + per-launch job
4. Quiescence attestation before retry

**Disposition (Inc1):** FG-01 **CONDITIONAL GO** for basic Job Object kill-on-close on Win11 Home/dev build.

## FG-01b job-at-creation probe (2026-11-22)

Path: `D:\zain-build\c00-spike\fg01b\Fg01b.cs` → `Fg01b.exe`

Proven on this host:

- `CreateJobObject` + `KILL_ON_JOB_CLOSE`
- `InitializeProcThreadAttributeList` + `UpdateProcThreadAttribute(PROC_THREAD_ATTRIBUTE_JOB_LIST)`
- `CreateProcessW(..., CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT)`
- `IsProcessInJob` **true before** `ResumeThread`
- `TerminateJobObject` → child exits (`GO fg01b-job-at-creation … attribute=PROC_THREAD_ATTRIBUTE_JOB_LIST`, `FG01B_EXIT=0`)

Still open for full FG-01:

1. ConPTY-spawned children inherit / stay inside the nested job
2. Nested outer Server job + per-launch job
3. Quiescence attestation before retry

**Disposition update:** FG-01 **CONDITIONAL GO** now includes atomic job-at-creation (not only post-create assign). ConPTY path remains **OPEN**.

## Next increments

1. FG-01c: ConPTY + `PROC_THREAD_ATTRIBUTE_JOB_LIST` throwaway (still no product ProcessHost).
2. FG-02: minimal Rust `webauthn.dll` GetAssertion against a platform authenticator (or honest NO-GO → A2).
3. FG-03: tiny NtCreateFile relative + reparse reject probe.
4. FG-04: map Y-00 surfaces vs 19 §1 request-type matrix; defer heavy proxy to Y-10.

## Non-claims

- No C-25 / H-08 / C-13 product code.
- Does not unblock C-01 product GO alone (F-10 packaging + F-13 walkthrough landed; remaining C-00 FGs still open).
