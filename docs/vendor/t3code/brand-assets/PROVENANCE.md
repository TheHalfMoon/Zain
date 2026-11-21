# Quarantined T3 / donor brand marks

**Date:** 2026-11-21  
**Task:** Z-17 Increment 3  
**Why:** Packaged Zain UI must not ship donor (T3 Code) wordmarks as product identity. These SVGs are the upstream Icon Composer `text.svg` / `logo.svg` layers that drew the **T3** letterforms. They are retained here for provenance and license continuity — **not** for use in packaged UI.

| File                       | Source path (at quarantine)                    | Notes                                |
| -------------------------- | ---------------------------------------------- | ------------------------------------ |
| `prod-text-t3-mark.svg`    | `assets/prod/app-icon.icon/Assets/text.svg`    | Production Icon Composer text layer  |
| `dev-text-t3-mark.svg`     | `assets/dev/app-icon.icon/Assets/text.svg`     | Development Icon Composer text layer |
| `nightly-text-t3-mark.svg` | `assets/nightly/app-icon.icon/Assets/text.svg` | Nightly Icon Composer text layer     |
| `prod-logo-t3-mark.svg`    | `assets/prod/logo.svg`                         | Black rounded tile + T3 mark         |

Upstream copyright / NOTICE for the T3 Code donor fork remain in repo-root `NOTICE` and `third_party/t3code/`. Do **not** delete those legal notices when scrubbing brand assets.

Live Icon Composer layers were replaced with a provisional **Z** mark in the same paths. Regenerating PNG/ICO via `icons:export` (macOS Icon Composer) is still required before GATE-ID-01 can claim a full redraw.
