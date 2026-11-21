# Z-17 — Zain design language v1 (2026-11-21)

BRANCH = `build/first-working`  
STATUS = **IN_PROGRESS** (Increment 1: inventory + proposed tokens + contrast checker; **GATE-A11Y-01 / GATE-ID-01 not claimed**)

## Contract (read)

`11-TASK-CONTRACTS.md` § Z-17 · `08-UX-JOURNEYS-AND-DESIGN-SYSTEM.md` §3 · backlog F-14 / `GATE-A11Y-01`.

Acceptance (full task): no donor brand asset or donor color token in packaged UI; every **declared** fg/bg pairing meets WCAG 2.2 AA (4.5:1 normal, 3:1 large/UI); tokens are the single source (lint for raw hex outside the token file).

F-14 (downstream): keyboard-complete kept flows, visible focus, screen-reader names on composer/diff; contrast is verified from the token file, not by eye. Terminal screen-reader mode is I-11 (R3).

## Increment 1 deliverables

1. Inventory of Tailwind / CSS token sources in `apps/web` (this file).
2. Proposed Zain tokens with WCAG AA pairings (`scripts/a11y/zain-design-tokens.ts`).
3. Contrast checker (`scripts/a11y/contrast-check.ts`).
4. Thin `--zain-*` CSS layer (`apps/web/src/zain-design-language.css`, imported from `index.css`) — **not** wired to `--primary` / theme roles yet.
5. Contract / backlog status → `IN_PROGRESS`.

### How to run contrast check

```powershell
cd D:\Zain-Dev
node --experimental-strip-types scripts/a11y/contrast-check.ts
node --experimental-strip-types scripts/a11y/contrast-check.ts --json
```

## Inventory — current token sources (`apps/web`)

| Layer                          | Path                                                                           | Role today                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Tailwind 4 entry               | `apps/web/src/index.css` (`@import "tailwindcss"`, `@theme` / `@theme inline`) | Font stacks, dense text sizes (`2xs`…`5xs`), motion/shadow utilities, maps semantic `--color-*` → CSS vars |
| Vite Tailwind plugin           | `apps/web/vite/tailwind.ts`                                                    | `@tailwindcss/vite` only — no custom theme file                                                            |
| Semantic light/dark CSS        | `apps/web/src/index.css` `:root` (~L1113+)                                     | `--background`, `--foreground`, `--primary` (blue `oklch(… 264)`), status, sidebar, terminal, radius       |
| Runtime theme roles            | `packages/shared/src/themePalettes.ts`                                         | `THEME_COLOR_ROLES`, `ZAIN_CODE_*`, built-ins (`zain-chat`, grove, ocean, ember, iris)                     |
| Theme apply / contrast solvers | `apps/web/src/themePalette.ts`                                                 | Maps roles → `--app-theme-*`; applies custom themes; luminance helpers                                     |
| Font preferences               | `apps/web/src/appearanceFonts.ts`                                              | `--font-sans` / `--font-mono` defaults (Inter Variable + SF Mono stack; **not** JetBrains Mono yet)        |
| Context chips                  | `apps/web/src/lib/contextChipAccents.ts`                                       | Extra CSS vars for chip accents                                                                            |
| Tests with contrast asserts    | `apps/web/src/themePalette.test.ts`                                            | Built-in / standard palette pairings (donor-era blues / pinks still present)                               |

### Identity gap (why Z-17)

| Observation                                            | Impact                                                          |
| ------------------------------------------------------ | --------------------------------------------------------------- |
| Default CSS `--primary` is blue (`oklch` hue ~264)     | Reads as generic IDE blue, not Zain Jade                        |
| `ZAIN_CHAT_THEME` is pink/magenta (hue ~325 / 0)       | Donor chat aesthetic; clashes with 08 §3 teal-green brand       |
| `iris` built-in is purple                              | Explicitly avoided for Zain brand (AI cliché)                   |
| Grove is nearest to Jade                               | Useful reference; not the product default                       |
| No first-class **unknown** status token in CSS `:root` | 08 §3 requires violet-gray unknown distinct from success/danger |
| Font mono default ≠ JetBrains Mono                     | License OFL — swap planned; fallbacks already system            |

## Proposed Zain tokens (Increment 1)

Direction from 08 §3: calm high-density developer tool; **Zain Jade** brand + **warm amber** attention; cool-gray neutrals; status scale including **unknown**; Inter + JetBrains Mono; 4 px spacing; radius 4/6/10; motion 120/200 ms ease-out; 2 px focus ring with offset.

**Avoided clichés:** purple-on-white / indigo gradients; warm cream `#F4F1EA` + terracotta; broadsheet hairline newspaper layouts.

Canonical source: `scripts/a11y/zain-design-tokens.ts`  
CSS mirror (unwired): `apps/web/src/zain-design-language.css`

| Group               | Light                           | Dark                            | Rule                                                 |
| ------------------- | ------------------------------- | ------------------------------- | ---------------------------------------------------- |
| Canvas              | `#F4F7F6`                       | `#0B1210`                       | Cool near-white / near-black (green bias, not cream) |
| Text                | `#1A2421`                       | `#E6EEEC`                       | ≥ 4.5:1 on canvas                                    |
| Text muted          | `#55635E`                       | `#9AABA4`                       | ≥ 4.5:1 on canvas                                    |
| Brand (Jade)        | `#0D6B5C` / fg `#FFFFFF`        | `#3FA894` / fg `#06241F`        | Never used as status                                 |
| Attention (amber)   | `#9A5B00` / fg `#FFFFFF`        | `#E0A84A` / fg `#1A1205`        | Attention only                                       |
| Border / focus (UI) | border `#7A8B85`, focus = brand | border `#5A6B65`, focus = brand | ≥ 3:1 on canvas                                      |
| Unknown             | `#6B6570` on `#EEEBF0`          | `#A39AAD` on `#221F28`          | Violet-gray; not success/danger                      |

Declared pairings (28) live in `DECLARED_PAIRINGS` and are what the checker asserts — not a full cartesian product of every token.

## Verified this increment

| Check                                              | Result                                 |
| -------------------------------------------------- | -------------------------------------- |
| Inventory of web token sources                     | Done (table above)                     |
| Proposed tokens + AA pairings authored             | Done (`zain-design-tokens.ts`)         |
| `contrast-check.ts` on declared pairings           | **PASS** — 28/28 pairings (light+dark) |
| `--zain-*` CSS layer imported                      | Yes; **not** mapped to `--primary`     |
| Shell / sidebar / chat / diff / terminal recolored | **Gap** (Increment 2+)                 |
| Donor blue / pink accents removed from packaged UI | **Gap**                                |
| Raw-hex lint outside token file                    | **Gap**                                |
| App icon / tray redraw                             | **Gap**                                |
| JetBrains Mono shipped + license notice            | **Gap** (OFL-1.1 recorded as intent)   |
| F-14 keyboard / focus walkthrough                  | **Gap** (depends on Z-17 tokens)       |
| GATE-A11Y-01 / GATE-ID-01                          | Still **NOT_MET** — not claimed        |

## Increment 2 files (apply tokens to UI)

Do not expand Increment 1 into a full retheme. Next slice should touch:

1. `packages/shared/src/themePalettes.ts` — new default / replace `ZAIN_CODE_*` accents with Jade; deprecate pink `zain-chat` as product default (keep as optional built-in or retire).
2. `apps/web/src/index.css` `:root` / `.dark` — map `--primary`, `--ring`, status, `--guest` away from blue/fuchsia toward Jade / status scale; add `--unknown*`.
3. `apps/web/src/themePalette.ts` — ensure `getStandardThemeColors` / painted overrides use Zain tokens; focus ring uses brand.
4. `apps/web/src/appearanceFonts.ts` + `@theme --font-mono` — add JetBrains Mono with system fallbacks; record OFL in notices.
5. Component sweep (priority from 08 §3): shell chrome, sidebar, thread/timeline, diff panel, terminal frame, approval prompt, model setup, empty/loading/error states — replace raw hex / donor accent classes.
6. Lint rule: ban raw `#` / `oklch(` in `apps/web/src/components/**` outside the token source (acceptance: single source).
7. Evidence: light/dark screenshots + contrast-check report attached to `status_evidence`.

## Honest gate status

- **GATE-A11Y-01**: NOT_MET — token contrast report started; keyboard-only walkthrough + visible focus across kept UI remain F-14.
- **GATE-ID-01**: NOT_MET — identity scan still owns installer/AUMID/CLI; Z-17 has not removed all donor color tokens from packaged UI.
