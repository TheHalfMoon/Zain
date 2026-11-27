# Q-01 import evidence (2026-11-21)

```text
TASK = Q-01 (+ DEC-17 mechanical Zain rename)
BRANCH = build/first-working
DONOR = pingdotgg/t3code
PIN = v0.1.7 / 322f6544dfad0a3c8a0c8cbecf2c7f7874b14268
TREE = c18fd951fa853b3b317dea886dddf3fd48a915a5
DONOR_CHECKOUT = D:\zain-build\donors\t3code
```

## SRC-02 pin verification

Verified before import by `git rev-parse` on the donor checkout:

- HEAD = 322f6544dfad0a3c8a0c8cbecf2c7f7874b14268
- TREE = c18fd951fa853b3b317dea886dddf3fd48a915a5
  Matches docs/zain-master-plan/20-R0A-ADMISSION-RECORD.md §1.

## Import layout

- Existing Tauri shell relocated to `legacy/tauri-desktop` (Cargo workspace member updated).
- T3 apps/packages/scripts/native/assets/… imported into the Zain root.
- Donor docs vendored under `docs/vendor/t3code/` (provenance; donor names retained).
- Donor LICENSE copied to `third_party/t3code/LICENSE`; root `NOTICE` added.
- `.repos` gitlinks and `.git` excluded from the copy (recorded).
- Zain `AGENTS.md` / canonical docs / `crates/` / governance `.github` preserved.

## DEC-17 rename

Founder directive 2026-11-21: all copied sources renamed to Zain.
Mechanical sweeps applied (see `work/q01_mechanical_zain_rename.py` + follow-up passes):

- `@t3tools/*` → `@thehalfmoon/*`
- `T3CODE_*` → `ZAIN_*`
- product/display/protocol/MCP/path identifiers → Zain forms
- directory/file renames for `t3*` / `T3*` product modules
- Provenance preserved under `third_party/t3code` and `docs/vendor/t3code`

## Next

Q-02 coexistence overlays + Q-03 egress stripping + `pnpm install --frozen-lockfile` under the Z-08 build shell, then Q-04 Windows build.

- **Build Learning:** Keep third-party donor attribution (`pingdotgg/t3code`, `third_party/t3code/LICENSE`) isolated in `NOTICE`, admission records, and workflow provenance docs so mechanical product-identity sweeps never erase upstream legal notices or falsify historical build guards.
