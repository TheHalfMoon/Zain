# C-00 — Windows feasibility inventory + FG-01 basic probe (2026-11-21)

```text
TASK     = C-00
STATUS   = IN_PROGRESS (FG-01/02/03 CONDITIONAL GO incl. NtCreateFile-relative; FG-04 NO-GO→Y-10; interactive GetAssertion open)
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
| **FG-02** | Core-owned approval surface + `webauthn.dll` `WebAuthNAuthenticatorGetAssertion` verified in Rust      | **ABSENT** (`zain-approve` not present). Desktop Preview passkeys exist but electron-webauthn stripped (Q-03/F-20).    | **CONDITIONAL GO** — dll+UVPA present; **GetAssertion NOT RUN** (interactive)                                    | 17 §4.5 → A2/A3 if GetAssertion NO-GO; never silent A1                                   |
| **FG-03** | Handle-relative no-reparse file ops (NtCreateFile relative + reparse reject)                           | **ABSENT** product fs-gate (H-08).                                                                                     | **CONDITIONAL GO** — NtCreateFile-relative + reparse/final-path (FG-03b); product H-08 still ABSENT              | Block H-08 product until helper ships                                                    |
| **FG-04** | Chromium session proxy covers fetch/XHR/WS/workers/beacons/subresources/redirects                      | **PARTIAL** — Y-00 Preview hardening (CDP cookie deny, BrowserImport quarantine); full connection-level proxy is Y-10. | **NO-GO** for full proxy → Y-10                                                                                  | Fail-closed browser egress claims deferred; Y-10 residual                                |
| **FG-05** | (Catalog FG-01..05 — treat remaining as ConPTY nested-job + quiescence attestation companion to FG-01) | **ABSENT**                                                                                                             | **NOT RUN**                                                                                                      | Same as FG-01 weaker claim                                                               |

## FG-01 basic probe (2026-11-21)

Path: `D:\zain-build\c00-spike\fg01\Fg01.cs` → `Fg01.exe`

What was proven on this host:

- `CreateJobObject` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` via `SetInformationJobObject`
- Spawn `cmd.exe` child, **post-create** `AssignProcessToJobObject`, `TerminateJobObject` → child exits
- Result line: `GO fg01-basic-job-kill-on-close childExit=1` · `FG01_EXIT=0`

What was **not** proven after Inc1 basic (see FG-01b for item 1):

1. ~~`CREATE_SUSPENDED` + `PROC_THREAD_ATTRIBUTE_JOB_LIST`~~ → **proven in FG-01b**
2. ~~ConPTY-spawned children inherit / stay inside the nested job~~ → **proven in FG-01c** (membership at creation)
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

## FG-03 reparse / final-path reject (2026-11-22)

Path: `D:\zain-build\c00-spike\fg03\` (`Fg03.cs`, junction fixture under `root\linkout` → `escape-target`)

Proven:

- Hold root directory handle; `GetFinalPathNameByHandle` baseline
- In-root file open stays under root (`PASS in-root open`)
- Following a junction **escapes** the root (`escaped=True`)
- `FILE_FLAG_OPEN_REPARSE_POINT` opens the link node without following (`reparseOpenFinal` under root)
- Policy: reject any open whose final path escapes the grant (`GO fg03-reject-escaped-reparse-follow`, `FG03_EXIT=0`)

**Not proven:** `NtCreateFile` relative to a held root handle (`FILE_OPEN_REPARSE_POINT` + no-follow walk) — still required for H-08 / full FG-03. This probe validates the **final-path authority check** half only.

**Disposition:** FG-03 **CONDITIONAL GO (policy half)** — superseded/extended by FG-03b below.

## FG-03b NtCreateFile relative-to-root (2026-11-22)

Path: `D:\zain-build\c00-spike\fg03b\Fg03b.exe` (reuses `fg03\root` junction fixture)

Proven:

- Hold root via `CreateFileW` (backup semantics)
- `NtCreateFile` with `OBJECT_ATTRIBUTES.RootDirectory` + relative `inner\file.txt` → final path under root (`PASS`)
- Relative `linkout` **without** `FILE_OPEN_REPARSE_POINT` follows junction and **escapes**
- Relative `linkout` **with** `FILE_OPEN_REPARSE_POINT` opens link node under root
- `GO fg03b-ntcreatefile-relative-root` · `FG03B_EXIT=0`

**Still not product H-08:** no ADS/device/8.3/case/mount rejection suite; no atomic rename helper; not wired as sole write path.

**Disposition:** FG-03 **CONDITIONAL GO** for relative-handle + reparse-aware open on this Win11 host.

## FG-04 Chromium session proxy (2026-11-22)

Map vs 19 §1 / Y-00 (`work/Y00_PREVIEW_HARDENING_2026-11-21.md`):

| Request class                                                                 | Y-00 / in-tree today                                      | Full C-00/Y-10 proxy                    |
| ----------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------- |
| Cookie CDP reads                                                              | **Denied** in CdpRelay (Inc1)                             | N/A (deny, not proxy)                   |
| Browser cookie import                                                         | **Quarantined** default-off (Inc2); readers still in tree | Strip remains Y-00 residual             |
| Agent partition isolation                                                     | **GAP** (BRW-AT-04 FAIL posture)                          | Required for honest agent egress claims |
| fetch/XHR/WS/workers/beacons/subresources/redirects via Server loopback proxy | **ABSENT** (Y-10)                                         | Required for FG-04 GO                   |

**Disposition:** FG-04 **NO-GO** for connection-level session proxy on this pass. Weaker claim: defer to **Y-10**; do not assert SEC-20 product coverage from Y-00 alone. Y-00 Inc1–2 remain valuable Preview hardening, not a substitute.

## FG-02 webauthn.dll / UVPA (2026-11-22)

Path: `D:\zain-build\c00-spike\fg02\Fg02.exe`

Proven:

- `webauthn.dll` loads (`apiVersion=4`… observed **9**)
- `WebAuthNIsUserVerifyingPlatformAuthenticatorAvailable` → **available=1**, `hr=0`

**Not proven:** `WebAuthNAuthenticatorGetAssertion` with Core-owned window + canonical binding (needs interactive user presence / founder machine gesture). No Rust `zain-approve` surface yet.

**Disposition:** FG-02 **CONDITIONAL GO** for platform WebAuthn **substrate**. A1 product claim still blocked until interactive GetAssertion + Core-owned surface. Do **not** silently claim A1.

## Next increments

1. FG-02b: interactive `WebAuthNAuthenticatorGetAssertion` (founder UP) or honest NO-GO → A2.
2. Optional FG-01d: nested Server job + per-launch job + quiescence stub.
3. Y-10 when browser egress productization starts.
4. Consider C-00 DONE_UNREVIEWED once FG-02b dispositioned and weaker claims for FG-04 recorded in 17/claim templates.

## Non-claims

- No C-25 / H-08 / C-13 product code.
- Does not unblock C-01 product GO alone (F-10 packaging + F-13 walkthrough landed; remaining C-00 FGs still open).
