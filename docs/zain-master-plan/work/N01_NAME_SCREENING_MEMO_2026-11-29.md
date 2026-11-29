# N-01 Free Name-Screening Memo & Binding Working-Name Rule

**Date:** 2026-11-29
**Task:** `N-01` (P2-N, `R0b`)
**Requirements:** `GOV-11`, `GOV-14`, `FO-8`
**Source Basis:** `specs/008-wepld-v3-unified-replan/research/R19_ZAIN_NAMING_CONFLICTS.md`

---

## 1. Binding Working-Name & Distribution Rule (`FO-8` / `GOV-11` / `GOV-14`)

> **BINDING POLICY:** **"Zain" is an internal working name only. No public distribution, public installer release, or public package/crate registry publication under the name "Zain" is permitted until `N-05` formal trademark clearance completes.**

Development builds and internal desktop/CLI scaffolding retain the placeholder reverse-DNS identifier `io.github.thehalfmoon.zain` until `N-02` / `N-05` assigns cleared public identifiers.

---

## 2. R19 Free Screening Checklist

| Surface                  | Recorded Finding (`R19_ZAIN_NAMING_CONFLICTS.md`)                                                                                                                                                                    | Risk Level      | Status / Next Action                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------- |
| **SAIP (Saudi Arabia)**  | Known regional brand overlap with **Zain Group** / **ZainTECH** across software, telecom, cloud, and AI classes (Nice Classes 9 & 42). Self-search checklist incomplete; requires formal counsel clearance (`N-05`). | **HIGH**        | Uncleared; working-name restriction active                  |
| **WIPO Global Brand DB** | International Classes 9 & 42 unsearched pending counsel clearance (`N-05`).                                                                                                                                          | **HIGH**        | Blocked from public release until `N-05`                    |
| **USPTO (TESS / TSDR)**  | US federal live marks for "ZAIN" in Class 9 / 42 require counsel clearance (`N-05`).                                                                                                                                 | **MEDIUM-HIGH** | Deferred to `N-05` formal filing review                     |
| **EUIPO (eSearch)**      | EU marks in Classes 9 & 42 require counsel clearance (`N-05`).                                                                                                                                                       | **MEDIUM-HIGH** | Deferred to `N-05` formal filing review                     |
| **npm registry**         | Unscoped `zain` (`v1.4.0`) already taken by third-party publisher. Workspace uses `"@thehalfmoon/*"` scope and `"private": true` on all packages including `apps/server/package.json`.                               | **COLLISION**   | Mitigated via `@thehalfmoon/*` + `"private": true` (`N-03`) |
| **PyPI registry**        | `zain` (`v0.1.1`) already taken by an unrelated terminal coding agent using `.zain/`. Config directory isolated to `.zainide/`.                                                                                      | **COLLISION**   | Mitigated; zero PyPI publishing                             |
| **crates.io registry**   | `zain` and `zain-core` checked 404 at R19 screening; crates set `publish = false`.                                                                                                                                   | LOW             | `publish = false` enforced (`N-03` / `ID-02`)               |
| **GitHub org / repo**    | `github.com/zain`, `github.com/zainaI`, `github.com/zain-ai` taken; `github.com/TheHalfMoon/Zain` hosts repo; `zainide` 404 at screening.                                                                            | LOW             | Internal repo only; public slug gated on `N-05`             |
| **RDAP Domains**         | `zain.com`, `zain.ai`, `zain.dev`, `zain.app` registered to third parties; `zainide.*` unregistered at R19 screening.                                                                                                | **HIGH**        | Domain choice & public DNS gated on `N-02` / `N-05`         |
| **Zain-LLM Sister Repo** | `TheHalfMoon/Zain-LLM` (repo `1429686788`) uses `ZAINLLM_` / `zain-llm` identifiers.                                                                                                                                 | ISOLATED        | Enforced zero identifier overlap via `ID-02` (`N-03`)       |

---

## 3. Repository & Installer Metadata Enforcement

The binding working-name restriction ("no public distribution under the name Zain until `N-05` clearance") is recorded in:

- [README.md](../../../README.md) (`Working-Name & Distribution Policy (N-01 / GOV-11 / GOV-14)`)
- [apps/desktop/package.json](../../../apps/desktop/package.json) (`description` and `author`)
- [scripts/build-desktop-artifact.ts](../../../scripts/build-desktop-artifact.ts) (`buildConfig.copyright`)
- [apps/desktop/resources/linux/io.github.thehalfmoon.zain.metainfo.xml](../../../apps/desktop/resources/linux/io.github.thehalfmoon.zain.metainfo.xml) (`<description>` and Halfmoon URLs)
