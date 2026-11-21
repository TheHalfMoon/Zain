# Z-17 — Zain design language v1 (2026-11-21)

BRANCH = `build/first-working`  
STATUS = **IN_PROGRESS** (Increment 2: Jade wired into live default theme roles; **GATE-A11Y-01 / GATE-ID-01 not claimed**)

## Contract (read)

`11-TASK-CONTRACTS.md` § Z-17 · `08-UX-JOURNEYS-AND-DESIGN-SYSTEM.md` §3 · backlog F-14 / `GATE-A11Y-01`.

Acceptance (full task): no donor brand asset or donor color token in packaged UI; every **declared** fg/bg pairing meets WCAG 2.2 AA (4.5:1 normal, 3:1 large/UI); tokens are the single source (lint for raw hex outside the token file).

F-14 (downstream): keyboard-complete kept flows, visible focus, screen-reader names on composer/diff; contrast is verified from the token file, not by eye. Terminal screen-reader mode is I-11 (R3).

## Increment 1 deliverables

1. Inventory of Tailwind / CSS token sources in `apps/web` (this file).
2. Proposed Zain tokens with WCAG AA pairings (`scripts/a11y/zain-design-tokens.ts`).
3. Contrast checker (`scripts/a11y/contrast-check.ts`).
4. Thin `--zain-*` CSS layer (`apps/web/src/zain-design-language.css`, imported from `index.css`).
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
| Semantic light/dark CSS        | `apps/web/src/index.css` `:root` (~L1115+)                                     | `--background` / `--foreground` / `--primary` / `--ring` / status / unknown → `--zain-*` (Increment 2)     |
| Runtime theme roles            | `packages/shared/src/themePalettes.ts`                                         | `THEME_COLOR_ROLES`, Jade `ZAIN_CODE_*` + `ZAIN_CHAT_THEME`; built-ins grove/ocean/ember/iris kept         |
| Theme apply / contrast solvers | `apps/web/src/themePalette.ts`                                                 | Maps roles → `--app-theme-*`; applies custom themes; luminance helpers                                     |
| Font preferences               | `apps/web/src/appearanceFonts.ts`                                              | `--font-sans` / `--font-mono` defaults (Inter Variable + SF Mono; JetBrains Mono OFL next)                 |
| Context chips                  | `apps/web/src/lib/contextChipAccents.ts`                                       | Extra CSS vars for chip accents                                                                            |
| Tests with contrast asserts    | `apps/web/src/themePalette.test.ts`                                            | Built-in / standard palette pairings                                                                       |

### Identity gap (why Z-17)

| Observation                                            | Impact                                                                |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| Default CSS `--primary` was blue (`oklch` hue ~264)    | **Fixed Increment 2** → `--zain-brand` Jade                           |
| `ZAIN_CHAT_THEME` was pink/magenta                     | **Fixed Increment 2** → Jade hex from token file                      |
| `iris` built-in is purple                              | Kept optional; **not** product default                                |
| Grove is nearest to Jade                               | Still available as built-in                                           |
| No first-class **unknown** status token in CSS `:root` | **Fixed Increment 2** → `--unknown*` + guest mapped away from fuchsia |
| Font mono default ≠ JetBrains Mono                     | Still gap — Inter kept; OFL JetBrains Mono not vendored yet           |

## Proposed Zain tokens (Increment 1)

Direction from 08 §3: calm high-density developer tool; **Zain Jade** brand + **warm amber** attention; cool-gray neutrals; status scale including **unknown**; Inter + JetBrains Mono; 4 px spacing; radius 4/6/10; motion 120/200 ms ease-out; 2 px focus ring with offset.

**Avoided clichés:** purple-on-white / indigo gradients; warm cream `#F4F1EA` + terracotta; broadsheet hairline newspaper layouts.

Canonical source: `scripts/a11y/zain-design-tokens.ts`  
CSS mirror: `apps/web/src/zain-design-language.css` (wired to semantic roles in Increment 2)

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

## Increment 2 deliverables (this slice)

1. `apps/web/src/index.css` `:root` / `.dark` — `--primary`, `--background`, `--foreground`, `--ring`, status, `--guest` → Jade / unknown; `--unknown*` added.
2. `packages/shared/src/themePalettes.ts` — `ZAIN_CHAT_THEME` + `ZAIN_CODE_*` Jade; grove/ocean/ember/iris preserved; iris not default.
3. `apps/web/src/themePalette.ts` — standard painted overrides use Jade canvases.
4. Composer zain-chat dark hardcodes + stage art — pink → green-jade.
5. Fonts — JetBrains Mono **not** vendored; Inter kept; OFL next step documented in `appearanceFonts.ts` + this evidence.
6. Contrast-check re-run (declared pairings unchanged) — must stay green.

## Verified this increment

| Check                                              | Result                                                                       |
| -------------------------------------------------- | ---------------------------------------------------------------------------- |
| Inventory of web token sources                     | Done                                                                         |
| Proposed tokens + AA pairings authored             | Done (`zain-design-tokens.ts`)                                               |
| `contrast-check.ts` on declared pairings           | **PASS** — 28/28 pairings (light+dark)                                       |
| `--zain-*` mapped to `--primary` / theme roles     | Done (Increment 2)                                                           |
| `ZAIN_CHAT_THEME` / `ZAIN_CODE_*` Jade default     | Done                                                                         |
| Shell / sidebar / chat / diff / terminal recolored | Partial — semantic roles + chat preset; component hex sweep still open       |
| Donor blue / pink accents removed from packaged UI | Partial — default + zain-chat; iris/ocean/ember intentional built-ins remain |
| Raw-hex lint outside token file                    | **Gap**                                                                      |
| App icon / tray redraw                             | **Gap**                                                                      |
| JetBrains Mono shipped + license notice            | **Gap** (OFL-1.1 next; Inter still default)                                  |
| F-14 keyboard / focus walkthrough                  | **Gap** (depends on Z-17 tokens)                                             |
| GATE-A11Y-01 / GATE-ID-01                          | Still **NOT_MET** — not claimed                                              |

## Next increments

1. Component sweep (08 §3 priority): replace remaining raw hex / donor accent classes in components.
2. Lint rule: ban raw `#` / `oklch(` in `apps/web/src/components/**` outside the token source.
3. Vendor JetBrains Mono (OFL-1.1) + notices; set `DEFAULT_CODE_FONT_STACK`.
4. Evidence: light/dark screenshots + contrast-check report attached to `status_evidence`.
5. App icon / tray redraw.

## Honest gate status

- **GATE-A11Y-01**: NOT_MET — token contrast report green; keyboard-only walkthrough + visible focus across kept UI remain F-14; donor assets/hex not fully gone.
- **GATE-ID-01**: NOT_MET — identity scan still owns installer/AUMID/CLI; Z-17 has not removed all donor color tokens from packaged UI.
