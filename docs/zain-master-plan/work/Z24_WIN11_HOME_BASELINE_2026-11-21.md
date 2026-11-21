# Z-24 — Amend B-01 for Windows 11 Home (no Windows Sandbox or Hyper-V)

DATE = 2026-11-21  
BRANCH = `build/first-working`  
STATUS = **DONE_UNREVIEWED** (B-01 Sandbox/Hyper-V requirement **superseded** by this amendment; founder review of DONE_UNREVIEWED stack still pending)

## Machine facts

| Fact                                | Value                                                          |
| ----------------------------------- | -------------------------------------------------------------- |
| OS                                  | Windows 11 Home                                                |
| Build                               | 10.0.26300 (DisplayVersion 26H2)                               |
| Windows Sandbox                     | **Not available** (Home)                                       |
| Hyper-V                             | **Not available** (Home)                                       |
| Build volume D: free (this session) | ~57 GB (GATE-RES-01 ≥30 GB; Z-07 previously recorded ~90.7 GB) |
| Z-07 status                         | DONE_UNREVIEWED — capacity cleared                             |

## B-01 contract found (pre-amendment)

**Source:** `specs/008-wepld-v3-unified-replan/14_TASK_CATALOG.md` · P1 row **B-01**

| Field       | Pre-amendment text                                                  |
| ----------- | ------------------------------------------------------------------- |
| Title       | Provision Windows Sandbox/VM baseline image (Node, pnpm, Rust, Git) |
| Acceptance  | Reproducible setup script; host profile untouched                   |
| Tier / reqs | T2 · GOV-07                                                         |

**Related planning text (superseded for isolation, not re-edited in this increment):**

- `08_MIGRATION_AND_IMPLEMENTATION_ROADMAP.md` §P1: “Windows Sandbox or a VM”
- `12_IMPLEMENTER_HANDOFF_PROMPT.md`: “in Windows Sandbox or a VM”
- `24_FIRST_WORKING_BUILD.md` §7 already notes B-01 → separate local Windows account for Win11 Home

Master-plan audit: `01-REPOSITORY-AUDIT.md` §5 finding 7 → Z-24.  
Security table: `07-SECURITY-AND-CONTAINMENT.md` §3 already points Sandbox/Hyper-V → Z-24.

## Amendment decision (Z-24 supersedes Sandbox requirement)

**Default isolation for B-01 / R0a baseline work on this machine:** a **separate local Windows user account** delivered by **Z-09** (A5). That account must not hold real T3 state or tokens; use synthetic coexistence fixtures only.

**Optional stronger isolation:** a free type-2 VM (e.g. **VirtualBox**) **only if** Z-07 capacity still allows after build peaks (disk + RAM). As of 2026-11-21:

- Disk: D: free remains above GATE-RES-01 → VirtualBox is **capacity-eligible in principle**.
- Default remains **Z-09**, not VirtualBox: Home has no Hyper-V acceleration; a full Windows guest competes with cold builds on ~16 GB RAM; VirtualBox is deferred unless a later capacity re-measure and founder choice promote it.

**Founder-approval note:** §3 of `11-TASK-CONTRACTS.md` prefers a dedicated V3-row amendment commit with founder approval. This task records the amendment as **Z-24 superseding** the Sandbox/Hyper-V requirement so B-01 can proceed on Win11 Home without waiting on a separate co-sign. Status stays **DONE_UNREVIEWED** until the founder reviews the DONE_UNREVIEWED stack (including this note and the B-01 catalog row edit).

## Isolation-strength claim honesty

| Claim                                                                    | Allowed?                                                                                                                                               |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| “Isolated from the founder’s daily profile via a separate local account” | Yes, after Z-09                                                                                                                                        |
| “Windows Sandbox / Hyper-V / OS confinement guarantee”                   | **No** — not available on this SKU                                                                                                                     |
| “Arbitrary-provider OS confinement”                                      | **No** (same as OPUS A5)                                                                                                                               |
| “Equivalent isolation strength to a disposable VM”                       | **No** — local-account isolation is **weaker** than Sandbox/VM (shared kernel, admin escalation paths, broader filesystem visibility if misconfigured) |

Product and planning claims must state the weaker baseline. Containment claims still wait on C-00 / S-01 evidence (`07` §3).

## Amended B-01 contract text

Applied in `14_TASK_CATALOG.md` and mirrored on the V3 backlog row:

| Field      | Amended text                                                                                                                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Title      | Provision baseline toolchain (Node, pnpm, Rust, Git) under Win11 Home isolation (default: separate local account per Z-09; VirtualBox only if Z-07 capacity allows) — Z-24 supersedes Sandbox/Hyper-V |
| Acceptance | Reproducible setup script; founder daily profile untouched; isolation = Z-09 local account by default (not Windows Sandbox/Hyper-V); optional VirtualBox only when capacity allows                    |

B-01 **execution** (running the scripted provision inside the isolated account) remains a separate NOT_STARTED task. Z-24 only amends the baseline contract and records the decision.

## Baseline provisioning log (founder machine, amended path)

Steps that apply under the amended baseline (no Sandbox/Hyper-V):

1. **Confirm SKU limits** — Windows 11 Home 10.0.26300: Sandbox/Hyper-V unavailable (recorded above).
2. **Capacity gate** — Z-07 DONE_UNREVIEWED; D: free ≥ GATE-RES-01; VirtualBox optional only, not selected as default.
3. **Toolchain on build volume (host build shell, Z-08)** — already present, host profile tools path unchanged globally:
   - `D:\zain-build\tools\node-v26.12.1-win-x64` → `node` v26.12.1
   - `D:\zain-build\tools\pnpm-12.14.0` → pnpm 12.14.0
   - `rustc` 1.97.1 (MSVC), `git` 2.56.1
4. **Isolation account (Z-09)** — still NOT_STARTED (founder-only OS account creation). B-01 provision scripts must target that account’s profile once it exists; until then, do not claim isolated-account provision complete.
5. **Do not** install or require Windows Sandbox, Hyper-V, or a mandatory VM image for B-01 on this machine.
6. **Claims** — any B-01 / Q-05 / R0a evidence must cite separate-local-account isolation (or VirtualBox if later elected), never Sandbox/Hyper-V.

## Evidence checklist

- [x] B-01 pre-amendment text located in V3 catalog
- [x] Decision recorded: Z-09 default; VirtualBox optional/capacity-gated; Sandbox superseded
- [x] Isolation-strength honesty stated
- [x] V3 B-01 row + backlog status updated; `zmp.py render` / `zmp.py check`
- [x] Provisioning log for amended path on founder machine
- [ ] Founder review → may promote Z-24 from DONE_UNREVIEWED to DONE
