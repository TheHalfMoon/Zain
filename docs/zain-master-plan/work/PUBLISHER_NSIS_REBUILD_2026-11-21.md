# Publisher metadata NSIS rebuild — 2026-11-21

BRANCH = `build/first-working`  
HEAD = `8e01ead8`

## Artifact

| Field  | Value                                                              |
| ------ | ------------------------------------------------------------------ |
| Path   | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`                       |
| SHA256 | `7A479DF96CAD46C51FC1F78944150EB52BDCFBDB081952D749BA8EA8D9A40C5B` |
| Size   | (see artifact)                                                     |

## PE / metadata (post-install)

| Field                             | Value                                              |
| --------------------------------- | -------------------------------------------------- |
| `Zain.exe` CompanyName            | `The Half Moon`                                    |
| `Zain.exe` LegalCopyright         | `Copyright © 2026 The Half Moon`                   |
| `Zain.exe` ProductName            | `Zain`                                             |
| NSIS CompanyName / LegalCopyright | `The Half Moon` / `Copyright © 2026 The Half Moon` |

Source fix: `scripts/build-desktop-artifact.ts` author/maintainer + Linux metainfo developer name.
