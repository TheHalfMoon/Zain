# Z-09 — Isolated local Windows test account for R0a smoke (A5)

DATE = 2026-11-21  
BRANCH = `build/first-working`  
STATUS = **BLOCKED** — `BLOCKED_PENDING_FOUNDER_ADMIN`  
ACCOUNT_CREATED = **No**

## Why blocked

Z-09 is founder-only OS account creation. This agent session runs as `abdulaziz\shehr` at **Medium** integrity (`S-1-16-8192`). `BUILTIN\Administrators` is present on the token as **deny-only** (UAC-filtered). A non-elevated create probe failed:

```text
New-LocalUser -Name "ZainSmokeProbe" -NoPassword
→ Access denied.
```

Creating a local user requires an **elevated** (Run as administrator) PowerShell. Per Increment 1 rules, the agent does **not** elevate into that path. Founder must run the runbook below in an elevated window.

## Proposed account

| Field        | Value                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| Username     | `ZainSmoke`                                                                                            |
| Type         | Local standard user (Users only; **not** Administrators)                                               |
| Purpose      | R0a / Q-05 / GATE-ISO-01 smoke isolation (OPUS §A5)                                                    |
| Profile      | Own profile under `C:\Users\ZainSmoke` after first interactive logon                                   |
| Do not reuse | `CodexSandboxOffline`, `CodexSandboxOnline` (existing local accounts; may hold provider/sandbox state) |

## Machine context (this session)

| Fact                         | Value                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host user                    | `abdulaziz\shehr`                                                                                                                                       |
| OS                           | Windows 11 Home 10.0.26300                                                                                                                              |
| Elevation                    | Medium IL; Administrators deny-only                                                                                                                     |
| Existing local users         | Administrator (disabled), CodexSandboxOffline, CodexSandboxOnline, Guest (disabled), postgres, Shehr (Microsoft account), WDAGUtilityAccount (disabled) |
| Administrators group members | Administrator, Shehr                                                                                                                                    |

## Founder runbook (elevated PowerShell)

Run **Windows PowerShell** or **PowerShell 7** via **Run as administrator**. Replace the password prompt with a founder-chosen strong password; do **not** commit the password anywhere in the repo.

### 1. Create non-admin local user

```powershell
# Requires elevation. Abort if not elevated:
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw 'Elevate this PowerShell session (Run as administrator) before continuing.' }

$UserName = 'ZainSmoke'
if (Get-LocalUser -Name $UserName -ErrorAction SilentlyContinue) {
  throw "User '$UserName' already exists. Stop and reconcile before recreating."
}

$Password = Read-Host -AsSecureString -Prompt "Password for $UserName"
New-LocalUser -Name $UserName `
  -Password $Password `
  -FullName 'Zain R0a Smoke' `
  -Description 'Isolated non-admin account for Zain R0a / Q-05 smoke (Z-09 / A5). No real T3 or Claude state.' `
  -PasswordNeverExpires `
  -UserMayNotChangePassword:$false `
  -AccountNeverExpires

# Ensure Users membership; explicitly keep out of Administrators
Add-LocalGroupMember -Group 'Users' -Member $UserName -ErrorAction SilentlyContinue
$admins = Get-LocalGroupMember -Group 'Administrators' | Select-Object -ExpandProperty Name
if ($admins -match "(^|\\)$UserName$") {
  Remove-LocalGroupMember -Group 'Administrators' -Member $UserName
}
```

Equivalent `net` form (also requires elevation):

```powershell
net user ZainSmoke * /add /fullname:"Zain R0a Smoke" /comment:"Z-09 isolated R0a smoke account"
net localgroup Users ZainSmoke /add
net localgroup Administrators ZainSmoke /delete
```

(`net localgroup Administrators … /delete` may error if the user was never in Administrators — that is OK.)

### 2. First logon (creates profile)

1. Sign out or use Switch user.
2. Sign in once as `.\ZainSmoke` (local account).
3. Complete or dismiss the first-sign-in OOBE prompts; do **not** sign into Microsoft/T3/Claude/Codex under this profile yet (Z-10 owns the consented provider route).
4. Sign out.

### 3. Acceptance evidence (from the isolated account)

After first logon, in a session as `ZainSmoke`:

```powershell
whoami
whoami /groups
# Expect: BUILTIN\Users present; BUILTIN\Administrators absent (or deny-only only if somehow elevated — must not be).

$profile = $env:USERPROFILE
Get-ChildItem $profile -Force | Select-Object Mode, Length, Name
# Profile must hold no real T3 / Claude / Codex credential stores for founder daily use.
# Spot-check absences (paths may vary; none should contain live tokens):
@(
  "$profile\.t3",
  "$profile\AppData\Roaming\t3-code",
  "$profile\AppData\Roaming\T3 Code",
  "$profile\AppData\Roaming\Claude",
  "$profile\AppData\Roaming\Codex",
  "$env:USERPROFILE\.codex"
) | ForEach-Object { [pscustomobject]@{ Path = $_; Exists = Test-Path $_ } }
```

Paste `whoami /groups` and the profile listing into this work note (or a follow-up evidence file) to close GATE-ISO-01.

### 4. Agent follow-up after founder creates the account (not this increment)

When the account exists:

1. Confirm non-admin + empty-of-real-state profile.
2. Prepare the **synthetic T3 coexistence fixture** under the smoke profile only (contract deliverable).
3. Wire Z-10 provider route into this account without copying tokens into Zain config.
4. Flip Z-09 → `DONE_UNREVIEWED` with evidence; set GATE-ISO-01 → `MET` when criteria hold.

## Increment 1 checklist

- [x] Document exact elevated PowerShell commands to create a local non-admin test user
- [x] Probe confirmed create is Access denied without elevation → no account created
- [x] This work note written
- [x] Backlog status set **BLOCKED** with `BLOCKED_PENDING_FOUNDER_ADMIN`
- [ ] Founder runs elevated runbook → account exists
- [ ] Evidence (`whoami /groups` + profile listing) recorded
- [ ] Synthetic fixture prepared by agent
- [ ] GATE-ISO-01 MET

## Founder action (clear)

1. Open an **elevated** PowerShell on this machine.
2. Run §1 create commands for `ZainSmoke`.
3. Complete §2 first logon.
4. Capture §3 evidence and tell the agent the account is ready (password stays offline).

Until then: **no** Q-05 isolated-account smoke, **no** Z-29 trial-in-isolated-account, and B-01 provision must not claim Z-09 isolation complete.
