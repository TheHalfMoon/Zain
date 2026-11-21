# DEC-17 identity residue sweep (focused) — 2026-11-21

```text
TASK     = DEC-17 focused product-surface residue sweep
BRANCH   = build/first-working
SCOPE    = apps/, packages/, scripts/ (+ identity-gate surface assets/README.md)
EXCLUDES = THIRD_PARTY/, NOTICE, docs/, vendor trees; intentional fixture allowlists
```

## Search tokens

`t3code`, `T3CODE`, `wepld`, `WePLD`, `t3://` (product), `RelayT3` (user-facing).

## Fixes landed

| Surface                                                          | Change                                                                                       |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `assets/README.md`                                               | Removed literal `…/t3code/…` provenance path (was failing `check-zain-product-identity.mjs`) |
| `packages/contracts/src/relay.ts`                                | Dropped user-facing `RelayT3*` rename comment                                                |
| `apps/server/.../providerCompatibility*` + `model-manifest.json` | `t3CodeRange` → `zainVersionRange`; param `t3CodeVersion` → `zainVersion`                    |
| `apps/server/.../AnalyticsService.test.ts`                       | Incomplete Q-03 rename: `t3CodeVersion` → `zainVersion`                                      |
| `apps/mobile/.../brandAssets.ts` + `BrandMark.tsx`               | `T3_CODE_BRAND_MARK_SOURCE` → `ZAIN_BRAND_MARK_SOURCE`                                       |

## Gate

`node scripts/check-zain-product-identity.mjs` → **PASS** (not weakened).

## Intentional / deferred exceptions (still open for GATE-ID-01)

Wire / MCP / env strip-list residues are now a **reviewed allowlist** in
`scripts/check-zain-product-identity.mjs` (`REVIEWED_WIRE_ALLOWLIST`) with
interop reasons and a negative test for new product-surface leaks. The
allowlist is **intentional** — GATE-ID-01 stays **NOT_MET** until founder
accepts it or burn-down removes entries.

| Class                                                                                                                                                                              | Why kept this sweep                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `DesktopConfig` `DONOR_ENV_PREFIXES` (`"T3"+"CODE_"`, `T3_`, `ORCA_`)                                                                                                              | **Allowlisted** — Q-02 strip-list coexistence; must match ambient donor env names without embedding contiguous `T3CODE_` |
| Orchestration / provider wire: `T3_CODE_*` symbols, `<t3_code_*>` / `t3_code_*` context keys, MCP `clientInfo.name: "t3_code"`, MCP server id aliases in `zainMcpToolPresentation` | **Allowlisted** — provider-wire / MCP handshake interoperability until coordinated rename tranche                        |
| `apps/server/.../orchestration-v2/testkit/fixtures/**` + record scripts                                                                                                            | **Allowlisted** — intentional replay fixtures mirroring provider wire                                                    |
| `scripts/check-zain-product-identity.{mjs,test.mjs}`                                                                                                                               | Gate self-allowlist                                                                                                      |
| CSS utility names like `font-t3-bold`                                                                                                                                              | **Cleared** in Z-17 Increment 5 → `font-zain-*` (`apps/mobile`); `apps/web` had no `font-t3-*` utilities                 |
| Donor **T3** in Android splash + blueprint/nightly tracked rasters                                                                                                                 | **Cleared** in Z-17 Increment 6 (provisional channel solids + `icons:export:android`); mac ictool fidelity still open    |
| `dist-electron` maps                                                                                                                                                               | Build artifacts (not source); regenerate on next desktop build                                                           |

No `wepld` / `WePLD` / product `t3://` hits in apps|packages|scripts source after this sweep.
No NSIS rebuild in this slice.
