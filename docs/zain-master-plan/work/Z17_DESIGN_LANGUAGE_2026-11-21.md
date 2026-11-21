# Z-17 — Zain design language v1 (2026-11-21)

BRANCH = `build/first-working`  
STATUS = **IN_PROGRESS** (Increment 7 demoted iris from default picker; JetBrains Mono OFL **BLOCKED**; **GATE-A11Y-01 / GATE-ID-01 still NOT_MET**)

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

### How to run raw-hex lint (Increment 3)

```powershell
cd D:\Zain-Dev
node --experimental-strip-types scripts/a11y/no-raw-theme-hex.ts
node --experimental-strip-types scripts/a11y/no-raw-theme-hex.ts --json
# Optional wider scan (apps/web/src, not just components):
node --experimental-strip-types scripts/a11y/no-raw-theme-hex.ts --all-src
```

## Inventory — current token sources (`apps/web`)

| Layer                          | Path                                                                           | Role today                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Tailwind 4 entry               | `apps/web/src/index.css` (`@import "tailwindcss"`, `@theme` / `@theme inline`) | Font stacks, dense text sizes (`2xs`…`5xs`), motion/shadow utilities, maps semantic `--color-*` → CSS vars |
| Vite Tailwind plugin           | `apps/web/vite/tailwind.ts`                                                    | `@tailwindcss/vite` only — no custom theme file                                                            |
| Semantic light/dark CSS        | `apps/web/src/index.css` `:root` (~L1115+)                                     | `--background` / `--foreground` / `--primary` / `--ring` / status / unknown → `--zain-*` (Increment 2)     |
| Runtime theme roles            | `packages/shared/src/themePalettes.ts`                                         | `THEME_COLOR_ROLES`, Jade `ZAIN_CODE_*` + `ZAIN_CHAT_THEME`; picker grove/ocean/ember; iris legacy/hidden  |
| Theme apply / contrast solvers | `apps/web/src/themePalette.ts`                                                 | Maps roles → `--app-theme-*`; applies custom themes; luminance helpers                                     |
| Font preferences               | `apps/web/src/appearanceFonts.ts`                                              | `--font-sans` / `--font-mono` defaults (Inter Variable + SF Mono; JetBrains Mono OFL **BLOCKED**)          |
| Context chips                  | `apps/web/src/lib/contextChipAccents.ts`                                       | Extra CSS vars for chip accents                                                                            |
| Tests with contrast asserts    | `apps/web/src/themePalette.test.ts`                                            | Built-in / standard palette pairings                                                                       |

### JetBrains Mono OFL — BLOCKED (2026-11-21)

| Check                                                            | Result                                                                                                                |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Already vendored under `apps/web` / `public/fonts` / source tree | **No** — only `JetBrainsIcons.tsx` (product glyphs) and terminal Nerd Font Symbols; no JetBrains Mono `.woff2`/`.ttf` |
| Free OFL without paid services                                   | **Yes** — SIL OFL-1.1 (design tokens already declare `licenses["JetBrains Mono"] = "OFL-1.1"`)                        |
| Can land without network download                                | **No** — not in lockfile / `node_modules` / checkout                                                                  |
| Founder network download policy                                  | **Blocks** — `16-OPUS-IMPLEMENTATION-HANDOFF.md` §7: do not download files without founder approval                   |

**BLOCKED.** Do not invent a substitute face or claim JetBrains Mono as the shipped default until files exist.

**Exact next step (founder):** Approve one network fetch of JetBrains Mono OFL-1.1, then:

1. Prefer pinned npm `@fontsource/jetbrains-mono` (mirrors Inter via `@fontsource-variable/inter`) **or** official `JetBrains/JetBrainsMono` release woff2 + `OFL.txt`.
2. Vendor under `apps/web/public/fonts/jetbrains-mono/` (or fontsource import in `main.tsx`) + OFL notice in `third-party-licenses.config.json`.
3. Set `DEFAULT_CODE_FONT_STACK` / `index.css` `--font-mono` to `"JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace`.
4. Re-check appearance settings probe + commit.

### Identity gap (why Z-17)

| Observation                                            | Impact                                                                  |
| ------------------------------------------------------ | ----------------------------------------------------------------------- |
| Default CSS `--primary` was blue (`oklch` hue ~264)    | **Fixed Increment 2** → `--zain-brand` Jade                             |
| `ZAIN_CHAT_THEME` was pink/magenta                     | **Fixed Increment 2** → Jade hex from token file                        |
| `iris` built-in is purple                              | **Inc 7** — demoted to legacy/hidden (not in default picker)            |
| Grove is nearest to Jade                               | Still available as built-in                                             |
| No first-class **unknown** status token in CSS `:root` | **Fixed Increment 2** → `--unknown*` + guest mapped away from fuchsia   |
| Font mono default ≠ JetBrains Mono                     | **BLOCKED** — OFL free, but download needs founder approval (see above) |
| Icon Composer `text.svg` was T3 letterforms            | **Increment 3** — quarantined; provisional Z mark                       |
| Packaged Windows ICO still showed donor **T3**         | **Increment 4** — Jade + Z binaries promoted into packaging paths       |
| `apps/web/public` favicons matched blueprint/dev       | **Increment 3–4** — synced to Jade `assets/prod/Zain-black-web-*`       |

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

## Increment 2 deliverables

1. `apps/web/src/index.css` `:root` / `.dark` — `--primary`, `--background`, `--foreground`, `--ring`, status, `--guest` → Jade / unknown; `--unknown*` added.
2. `packages/shared/src/themePalettes.ts` — `ZAIN_CHAT_THEME` + `ZAIN_CODE_*` Jade; grove/ocean/ember/iris preserved; iris not default.
3. `apps/web/src/themePalette.ts` — standard painted overrides use Jade canvases.
4. Composer zain-chat dark hardcodes + stage art — pink → green-jade.
5. Fonts — JetBrains Mono **BLOCKED** (founder network approval); Inter + SF Mono kept; see BLOCKED section above.
6. Contrast-check re-run (declared pairings unchanged) — must stay green.

## Increment 3 deliverables (this slice)

1. Lint: `scripts/a11y/no-raw-theme-hex.ts` — fails on raw `#hex` / `oklch(` in `apps/web/src/components/**` outside token allowlist (`zain-design-tokens.ts`, `zain-design-language.css`, `index.css`, `themePalette.ts`, `themePalettes.ts`, `themePreview.ts`, tests).
2. Easy theme-role fixes: ComposerSurface / ComposerBanner use `--app-theme-*` mixes (no zain-chat raw hex); ThemePreviewCircles reads Jade preview from shared `themePreview.ts`; ProviderAccentColorPicker fallback → Jade (`#0d6b5c`) with line escape.
3. Documented intentional exceptions (18 files / 311 hits) — glyph brand catalogs, ANSI tables, Office/PDF preview paints, color pickers, probe colors. Reasons live in the script + table below.
4. Donor brand assets: quarantined T3 `text.svg` / `logo.svg` under `docs/vendor/t3code/brand-assets/` + `PROVENANCE.md`; live layers replaced with provisional **Z** mark; `apps/web/public` favicons synced to Zain production assets; `assets/README.md` no longer calls the mark “T3”. NOTICE / third_party licenses untouched.
5. Gates remain **NOT_MET** (PNG/ICO redraw via Icon Composer still required; exceptions remain; F-14 keyboard walkthrough open).

### Raw-hex lint result (Increment 3)

| Metric                          | Count |
| ------------------------------- | ----- |
| Unlisted violations (must be 0) | **0** |
| Documented exception hits       | 311   |
| Exception files                 | 18    |
| Total hits in components scan   | 311   |
| Gate claim                      | none  |

### Intentional exceptions (remaining)

| Path                                          | Reason                                  |
| --------------------------------------------- | --------------------------------------- |
| `components/chat/PierreEntryIcon.tsx`         | Pierre file-type icon brand palette     |
| `components/JetBrainsIcons.tsx`               | JetBrains product glyph fills           |
| `components/Icons.tsx`                        | Third-party service glyph fills         |
| `components/ThreadTerminalDrawer.tsx`         | xterm.js ANSI 16-color tables           |
| `components/usage/usageProviders.ts`          | Provider brand swatches                 |
| `components/usage/UsageLimitsPooled.tsx`      | Hash-derived account avatar oklch       |
| `components/ui/qr-code.tsx`                   | Absolute black/white QR modules         |
| `components/ui/color-picker.tsx`              | HSV continuum stops                     |
| `components/settings/ThemeColorPicker.tsx`    | Custom theme color input / oklch detect |
| `components/settings/themeInspector.ts`       | Unique CSS-var probe colors             |
| `components/settings/ThemeWireframe.tsx`      | Decorative wireframe demo dots          |
| `components/chat/ProviderInstanceIcon.tsx`    | Provider glyph fallback fills           |
| `components/chat/TraitsSpeed.tsx`             | Claude provider brand accent            |
| `components/files/office/*` + `pdfViewer.css` | Office/PDF preview paints               |

## Increment 4 deliverables (this slice)

1. Inventory of electron-builder / desktop icon wiring (Windows stages `assets/prod/Zain-black-windows.ico` → `apps/desktop/resources/icon.ico`; Linux/mac stage `black-universal-1024.png` / `black-macos-1024.png`; unpackaged source-tree lookup via `DesktopAssets`).
2. Confirmed Increment 3 SVG Z mark was live but **binaries still rendered donor T3** in `Zain-black-windows.ico` / web favicons / 1024 PNGs.
3. Promoted Jade-branded provisional mark (`#0D6B5C` tile + white **Z** from `assets/prod/logo.svg`) into official packaging paths + `apps/desktop/resources/icon.{ico,png}` + `icons/256x256.png` / `512x512.png`; synced `apps/web/public` favicons.
4. Fixed unpackaged prod ICO lookup: `DesktopAssets` `t3-black-windows.ico` → `Zain-black-windows.ico`.
5. **GATE-ID-01 remains NOT_MET** — installer/AUMID/CLI identity scan still owns the gate; macOS Icon Composer `icons:export` / tray polish and remaining UI donor scrub still open. No NSIS rebuild in this slice (path wiring + assets only).

### Packaging icon inventory (Increment 4)

| Role                         | Path                                                       | After Increment 4                           |
| ---------------------------- | ---------------------------------------------------------- | ------------------------------------------- |
| electron-builder Windows ICO | `assets/prod/Zain-black-windows.ico` → staged `icon.ico`   | Jade + Z (no T3)                            |
| Desktop resources (runtime)  | `apps/desktop/resources/icon.ico`, `icon.png`              | Same Jade + Z                               |
| Linux hicolor source         | `apps/desktop/resources/icons/256x256.png` (+ 512)         | Jade + Z                                    |
| Linux/AppImage PNG           | `assets/prod/black-universal-1024.png`                     | Jade + Z                                    |
| macOS PNG (provisional)      | `assets/prod/black-macos-1024.png`                         | Jade + Z (safe-area inset; not ictool)      |
| Web / public favicons        | `assets/prod/Zain-black-web-*`, `apps/web/public/favicon*` | Jade + Z                                    |
| Icon Composer text layer     | `assets/prod/app-icon.icon/Assets/text.svg`                | Provisional Z (Inc 3); mac export still due |
| Unpackaged DesktopAssets ICO | `assets/prod/Zain-black-windows.ico`                       | Wired (was stale `t3-black-windows.ico`)    |

### Donor brand residue still open

| Item                                                                        | Status                                                             |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Production Windows/Linux/web packaged icon binaries                         | **Done Increment 4** — Jade + Z; donor T3 removed from those paths |
| macOS Icon Composer `icons:export` / native shadow / tray polish            | **Gap** — provisional PNG only; full ictool pass still on macOS    |
| Dev / nightly channel ICOs (`blueprint-windows.ico`, `nightly-windows.ico`) | **Done Increment 6** — provisional channel solid + Z (not ictool)  |
| Android splash / foreground / monochrome mark                               | **Done Increment 6** — regenerated from Z `text.svg`               |
| Built-in optional themes ocean/ember donor hues; iris purple                | ocean/ember optional picker; **iris legacy/hidden (Inc 7)**        |
| JetBrains Mono OFL vendor                                                   | **BLOCKED** — founder download approval                            |
| Full component hex sweep beyond exceptions                                  | Partial — lint enforces; exceptions budgeted                       |

## Verified this increment

| Check                                              | Result                                                                                                         |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Inventory of web token sources                     | Done                                                                                                           |
| Proposed tokens + AA pairings authored             | Done (`zain-design-tokens.ts`)                                                                                 |
| `contrast-check.ts` on declared pairings           | **PASS** — 28/28 pairings (light+dark)                                                                         |
| `--zain-*` mapped to `--primary` / theme roles     | Done (Increment 2)                                                                                             |
| `ZAIN_CHAT_THEME` / `ZAIN_CODE_*` Jade default     | Done                                                                                                           |
| Shell / sidebar / chat / diff / terminal recolored | Partial — semantic roles + chat preset; component hex sweep still open                                         |
| Donor blue / pink accents removed from packaged UI | Partial — default + zain-chat; ocean/ember optional; iris demoted (Inc 7)                                      |
| Raw-hex lint outside token file                    | **Done Increment 3** — 0 unlisted / 311 excepted                                                               |
| App icon / tray redraw                             | **Partial** — Inc 4 prod Jade+Z; Inc 6 Android splash + blueprint/nightly provisional Z; mac ictool still open |
| JetBrains Mono shipped + license notice            | **BLOCKED** (OFL free; download needs founder approval; SF Mono still default)                                 |
| F-14 keyboard / focus walkthrough                  | **Gap** (depends on Z-17 tokens)                                                                               |
| GATE-A11Y-01 / GATE-ID-01                          | Still **NOT_MET** — not claimed                                                                                |
| `font-t3-*` → `font-zain-*` mobile utilities       | **Done Increment 5** — 311 renames / 123 files; apps/web had 0                                                 |

## Increment 5 deliverables (this slice)

1. Grep: `font-t3` product CSS utilities — **0** hits in `apps/web` (desktop web uses standard `font-medium` / `font-bold` / weight utilities, not donor-prefixed classes).
2. Live consumers were `apps/mobile` Tailwind/`@utility` classnames (`font-t3-medium|semibold|bold|extrabold`) + TSX call sites.
3. Renamed **311** occurrences across **123** files: `font-t3-*` → `font-zain-*` in `apps/mobile/global.css` + all TSX consumers (including platform variants `android:font-zain-*` / `ios:font-zain-*`).
4. Added missing `@utility font-zain-semibold` (was used as `font-t3-semibold` without a prior `@utility` definition).
5. No dedicated unit tests asserted these classname strings; no NSIS rebuild.
6. **GATE-ID-01 remains NOT_MET** — classname scrub is one identity surface; full installer/AUMID/CLI/UI audit still owns the gate.

### Rename evidence (Increment 5)

| Metric                        | Value                                       |
| ----------------------------- | ------------------------------------------- |
| `font-t3` hits in `apps/web`  | **0** (nothing to rename)                   |
| Pre-rename `font-t3` hits     | **311** (`apps/mobile` CSS + TSX)           |
| Files touched                 | **123**                                     |
| Post-rename `font-t3` in apps | **0**                                       |
| Post-rename `font-zain` hits  | **311** (+ new semibold utility definition) |
| Variants                      | medium, semibold, bold, extrabold           |
| NSIS                          | Not rebuilt (explicit)                      |
| GATE-ID-01                    | **NOT_MET**                                 |

## Increment 6 deliverables (this slice)

1. Confirmed residual donor **T3** still present in Android splash/foreground/mark and in `assets/dev/blueprint-*` / `assets/nightly/nightly-*` rasters (SVG `text.svg` already Z; binaries stale).
2. Regenerated Android launcher/splash from live layers: `pnpm icons:export:android` → `android-icon-foreground.png`, `android-splash-icon-{dev,nightly,prod}.png` now white **Z** (channel backgrounds preserved).
3. Redrew monochrome `android-icon-mark.png` to white **Z** silhouette.
4. Windows provisional channel redraw: blueprint + nightly 1024/ICO/favicon tiles → channel solid (`#347FF8` / `#151443`) + white **Z** (no T3). Loses Icon Composer shadow/grid/sky fidelity until mac `icons:export`.
5. Re-ran identity gate + contrast-check + no-raw-theme-hex — all green under existing scopes; **GATE-ID-01 still NOT_MET**.

### Donor splash / channel evidence (Increment 6)

| Asset class                                             | Before                      | After Increment 6              |
| ------------------------------------------------------- | --------------------------- | ------------------------------ |
| `android-splash-icon-prod.png`                          | Donor **T3** on black       | White **Z** on black           |
| `android-splash-icon-{dev,nightly}.png`                 | Donor **T3** on channel art | White **Z** on channel art     |
| `android-icon-foreground.png` / `android-icon-mark.png` | Donor **T3**                | White **Z**                    |
| `assets/dev/blueprint-*` ICO/PNG/favicon                | Donor **T3** blueprint tile | Blue + **Z** provisional       |
| `assets/nightly/nightly-*` ICO/PNG/favicon              | Donor **T3** night tile     | Night navy + **Z** provisional |
| Prod packaging `Zain-black-*` / desktop resources       | Already Jade + Z (Inc 4)    | Unchanged this slice           |

### Gate re-run (Increment 6)

| Check                                                              | Result                                                         |
| ------------------------------------------------------------------ | -------------------------------------------------------------- |
| `node scripts/check-zain-product-identity.mjs`                     | **PASS**                                                       |
| `node --experimental-strip-types scripts/a11y/contrast-check.ts`   | **PASS** — 28/28                                               |
| `node --experimental-strip-types scripts/a11y/no-raw-theme-hex.ts` | **PASS** — 0 unlisted / 311 excepted                           |
| GATE-ID-01                                                         | **NOT_MET** (not claimed)                                      |
| GATE-A11Y-01                                                       | **NOT_MET** (contrast half green; F-14 keyboard half separate) |

## Increment 7 deliverables (this slice)

1. Demoted purple `iris` from first-class default theme picker lists (settings `MAINTAINER_THEMES`, command palette, mobile `MOBILE_THEME_OPTIONS`).
2. Added `PICKER_BUILT_IN_THEME_IDS` / `PICKER_BUILT_IN_THEMES` (zain-chat + grove/ocean/ember) and `LEGACY_BUILT_IN_THEME_IDS` / `LEGACY_BUILT_IN_THEMES` (`iris`) in `packages/shared/src/themePalettes.ts`.
3. Kept `iris` resolvable via full `BUILT_IN_THEMES` + reserved ids for tests and stored prefs (documented legacy exception).
4. Default remains Jade / Zain Chat (`zain-chat`) + standard “Zain” card — unchanged.
5. **GATE-ID-01 still NOT_MET** (not claimed).

### Iris demotion evidence (Increment 7)

| Surface                         | Before                               | After Increment 7                            |
| ------------------------------- | ------------------------------------ | -------------------------------------------- |
| Settings maintainer theme cards | zain-chat, grove, ocean, ember, iris | zain-chat, grove, ocean, ember only          |
| Command palette theme cards     | `BUILT_IN_THEMES` (incl. iris)       | `PICKER_BUILT_IN_THEMES` (no iris)           |
| Mobile appearance options       | all built-ins incl. iris             | picker built-ins only; iris still resolvable |
| `getThemeDefinition("iris")`    | works                                | still works (legacy)                         |
| Product default                 | Jade / zain-chat                     | unchanged                                    |
| GATE-ID-01                      | NOT_MET                              | **NOT_MET**                                  |

## Next increments

1. macOS Icon Composer `icons:export` + `icons:check` for shadow-accurate mac/tray and full channel artwork (replace Windows provisional solids).
2. Shrink exception budgets (Pierre/Icons catalogs → data files outside components or CSS vars).
3. **Unblock JetBrains Mono:** founder approves OFL download → vendor + `DEFAULT_CODE_FONT_STACK` (see BLOCKED section).
4. Evidence: light/dark screenshots + contrast-check + no-raw-theme-hex report attached to `status_evidence`.
5. Full GATE-ID-01 identity audit (installer/AUMID/CLI + wire/protocol residue + packaged artifact string scan) before claiming the gate.

## Honest gate status

- **GATE-A11Y-01**: NOT_MET — token contrast report green (**28/28**, A11Y-KF-13 dispositioned PASS); raw-hex lint green under exceptions; F-14 KF-15 packaged Electron still FAIL until NSIS ships shadow-pierce enhance (see `work/GATE_A11Y01_STATUS_2026-11-21.md`).
- **GATE-ID-01**: NOT_MET — product-identity string scan PASS on source tree (including reviewed wire/MCP/`DONOR_ENV_PREFIXES` allowlist in `scripts/check-zain-product-identity.mjs` with interop reasons + negative test). Allowlist is **intentional**, not accidental — gate stays NOT_MET until founder **accepts** it or further burn-down. Packaged metadata checks 1–6 PASS after Half Moon publisher rebuild; remaining blockers: founder allowlist disposition, JetBrains Mono OFL, macOS Icon Composer fidelity. Inc 6/7 cleared Android splash + blueprint/nightly rasters and demoted iris from the default picker.
