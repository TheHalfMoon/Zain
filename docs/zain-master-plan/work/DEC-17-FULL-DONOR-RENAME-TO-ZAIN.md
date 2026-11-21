# DEC-17 — Full donor rename to Zain (founder directive)

```text
DATE       = 2026-11-21
DECISION   = DEC-17
STATUS     = DECIDED (founder, in chat, this session)
SCOPE      = Every admitted copied/transplanted source tree used as Zain product code
```

## Decision

All copied sources must be renamed to **Zain** — every product code path and identifier — before the transplanted tree is treated as Zain product source.

Donor brand, package, CLI, env, protocol, MCP, path, crate, service-tag, and display-name identifiers must not remain in product code, packaging metadata, or user-facing surfaces after import.

## Binding rules

1. **Product surface = Zain only.** Mechanical identity sweep applies to every admitted donor transplant (T3 Code, and any later ADAPT/INTEGRATE copy that becomes Zain product code).
2. **Provenance preserved, not product identity.** Verbatim `LICENSE` / copyright / NOTICE / third-party attribution stay under `THIRD_PARTY/<donor>/` and root `NOTICE`. Those are the only places donor product names may remain as legal provenance.
3. **Q-01 hash equality still proven.** Import records the upstream pin tree hash first (SRC-02). The Zain rename is a deliberate post-import MODIFY layer, not a silent rewrite of the admission pin.
4. **Existing Zain Rust Core.** Legacy `wepld-*` crate/binary names migrate to `zain-*` / `zain` / `zain-core` per `ZAIN_NAMING_MIGRATION.md` (N-04 / F-10) — same rule: product identifiers are Zain.
5. **Never Zain-LLM.** Do not share packages, prefixes, app IDs, or release channels with `TheHalfMoon/Zain-LLM`.
6. **Working IDs (until N-05 public clearance).** Use `io.github.thehalfmoon.zain`, npm scope `@thehalfmoon/*`, env `ZAIN_*`, data dirs `%APPDATA%\Zain` / `~/.zain-ide` / project `.zainide/`, protocol `zain://`, MCP `zain`, headers `x-zain-*`, git refs `refs/zain/checkpoints/*`.

## Canonical rename targets (from R11 §4 + ZAIN_NAMING_MIGRATION)

| Donor / legacy | Zain |
|---|---|
| `@t3tools/*` | `@thehalfmoon/*` |
| `T3CODE_*` | `ZAIN_*` |
| `t3code` / `t3code-dev` / `T3 Code` | `zain` / `zain-dev` / `Zain` |
| `T3Tools.T3Code` | `io.github.thehalfmoon.zain` |
| `t3://` / `t3code://` | `zain://` |
| MCP `t3-code`, tools `t3_*` | MCP `zain`, tools `zain_*` |
| `x-t3-*` | `x-zain-*` |
| `~/.t3`, `t3.json` | `~/.zain-ide`, `.zainide/` project file |
| `refs/t3/checkpoints/*` | `refs/zain/checkpoints/*` |
| `oxlint-plugin-t3code` | `oxlint-plugin-zain` |
| CLI `t3` | CLI `zain` |
| `wepld-*` crates / `wepld` binary | `zain-*` / `zain` + `zain-core` |

## Effect on task order

- Accelerates the F-03 donor-identifier gate into the R0a import path (after Q-01 pin evidence).
- Does **not** waive N-01 trademark clearance before public distribution.
- Does **not** waive NOTICE/LICENSE retention or LIC-* gates.

## Evidence of this decision

Founder message in the autonomous implementation session (2026-11-21):

> all copied sources must be re named to zain, every code , every sorce.
