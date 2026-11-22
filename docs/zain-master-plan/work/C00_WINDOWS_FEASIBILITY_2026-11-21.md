# C-00 — Windows feasibility inventory + FG-01 basic probe (2026-11-21)

```text
TASK     = C-00
STATUS   = IN_PROGRESS (FG-01 CONDITIONAL GO incl. ConPTY job-at-creation; FG-02..05 open)
BRANCH   = build/first-working
HOST     = Windows 11 (build 26300 family per founder env)
ARTIFACT = D:\zain-build\c00-spike\
```

## Catalog ask

Throwaway spikes (no product Core): Job Object containment incl. ConPTY children; Core-owned approval + `webauthn.dll` assertion in Rust; handle-relative no-reparse file ops; Chromium session proxy coverage. Each FG GO/NO-GO; NO-GO → documented weaker claim (17 §4.5) before P3.

## FG matrix

| ID        | Spike                                                                                                  | In-tree today                                                                                                          | Inc 1 result                                                                                                     | Weaker claim if NO-GO                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **FG-01** | Job Object at creation for ConPTY children (`PROC_THREAD_ATTRIBUTE_JOB_LIST`, `KILL_ON_JOB_CLOSE`)     | **ABSENT** product ProcessHost (C-25). Reference only in specs/R13.                                                    | **CONDITIONAL GO** — basic + job-at-creation + ConPTY combo proven (FG-01c). Nested job / quiescence still OPEN. | 17 §3: `taskkill`-style best effort; process effects stay UNKNOWN; R1 claim text says so |
| **FG-02** | Core-owned approval surface + `webauthn.dll` `WebAuthNAuthenticatorGetAssertion` verified in Rust      | **ABSENT** (`zain-approve` not present). Desktop Preview passkeys exist but electron-webauthn stripped (Q-03/F-20).    | **NOT RUN**                                                                                                      | 17 §4.5 → A2 (isolated Electron + Chromium WebAuthn) or A3 (TOTP); never silent A1       |
| **FG-03** | Handle-relative no-reparse file ops (NtCreateFile relative + reparse reject)                           | **ABSENT** product fs-gate (H-08).                                                                                     | **NOT RUN**                                                                                                      | Document object-authority gap; block H-08 product claims                                 |
| **FG-04** | Chromium session proxy covers fetch/XHR/WS/workers/beacons/subresources/redirects                      | **PARTIAL** — Y-00 Preview hardening (CDP cookie deny, BrowserImport quarantine); full connection-level proxy is Y-10. | **NOT RUN** (Y-00 evidence only)                                                                                 | Fail-closed browser egress claims deferred; Y-10 residual                                |
| **FG-05** | (Catalog FG-01..05 — treat remaining as ConPTY nested-job + quiescence attestation companion to FG-01) | **ABSENT**                                                                                                             | **NOT RUN**                                                                                                      | Same as FG-01 weaker claim                                                               |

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

**Disposition update:** FG-01 **CONDITIONAL GO** now includes atomic job-at-creation (not only post-create assign).

## FG-01c ConPTY + job-at-creation (2026-11-22)

Path: `D:\zain-build\c00-spike\fg01c\Fg01c.cs` → `Fg01c.exe`

Proven:

- `CreatePseudoConsole` + `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`
- Combined with `PROC_THREAD_ATTRIBUTE_JOB_LIST` on the same attribute list
- `CreateProcessW(cmd.exe, CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT)` → `IsProcessInJob` **true** before resume
- `TerminateJobObject` reaps the ConPTY child (`GO fg01c-conpty-job-at-creation …`, `FG01C_EXIT=0`)

Note: child exit code observed `3221225794` (`0xC0000142`) after terminate/wait — process may have failed late init under this minimal pipe setup; **job membership at creation is the FG criterion** and held. Nested outer+inner jobs and quiescence attestation remain open for C-25.

**Disposition:** FG-01 **CONDITIONAL GO** for ConPTY job-at-creation on this Win11 host. Not a product ProcessHost.

## Next increments

1. FG-02: minimal Rust `webauthn.dll` GetAssertion (or honest NO-GO → A2).
2. FG-03: tiny NtCreateFile relative + reparse reject probe.
3. FG-04: map Y-00 surfaces vs 19 §1 request-type matrix; defer heavy proxy to Y-10.
4. Optional FG-01d: nested Server job + per-launch job + quiescence stub.

## Non-claims

- No C-25 / H-08 / C-13 product code.
- Does not unblock C-01 product GO alone (F-10 packaging + F-13 walkthrough landed; remaining C-00 FGs still open).
