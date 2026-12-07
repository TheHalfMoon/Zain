# Third-Party Source Provenance — `1jehuang/jcode`

## Upstream Source Identity

- **Project:** Jcode (`jcode-workspace`)
- **Upstream Repository:** `https://github.com/1jehuang/jcode`
- **Pinned Immutable Commit:** `ac93e870127dbe67ce4583a62c7759156e264656`
- **Commit Timestamp:** `2026-12-07T09:08:41Z`
- **Cargo Workspace Package Version / Closest Tag:** Cargo `1.5.0` (tag `v1.4.0`)
- **License:** MIT (`Copyright (c) 2025 Jeremy Huang`) — verbatim copy preserved in [`LICENSE`](file:///D:/Zain-Dev/third_party/jcode/LICENSE)
- **Archived Tarball:** `D:\zain-build\donors\jcode-ac93e870127d.tar.gz` (`185,992,108` bytes)
- **Archive SHA-256:** `c04ff22f820fea3d2733637fea00bee374b5b1dd31efec4c24ffcc7a95a27773`
- **Authorized Local Mirror (outside Zain repo tree):** `D:\zain-build\donors\jcode`

## Usage & Integration Boundaries in Zain

- **Legal Basis:** Express MIT license grant + explicit founder authorization to copy, adapt, integrate, and rename `1jehuang/jcode` source code into Zain while preserving copyright, license, and provenance notices.
- **Namespace Mapping:** Every admitted crate is stripped of product-facing `jcode` naming and relocated under Zain crate names (`crates/engine/zain-*`) with Zain product identity. Upstream author copyright notices and this provenance record remain preserved in `third_party/jcode/` and crate-level attribution headers where derivative code lives.
- **Architectural Admission Boundary:** Selective Option 2 + Option 6 + Option 7 lean domain foundation transplantation (~15–17 pure-Rust crates) into Zain's existing `zain-core` / `apps/server` / `apps/desktop` / `apps/web` stack. Monolithic runtime crates (`jcode-app-core`, `jcode-base`, `jcode-telemetry-core`, `jcode-tui*`, `jcode-update-core`, `jcode-provider-*-runtime`) are explicitly excluded from admission.
