# F-14 hunk keyboard + identity NSIS rebuild — 2026-11-21

BRANCH = `build/first-working`  
HEAD_NEAR = `2e60d77f`

## Artifact

| Field  | Value                                                              |
| ------ | ------------------------------------------------------------------ |
| Path   | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`                       |
| SHA256 | `3C8EDDE2DE88A084CE2B0B6C0D870F6AB80896858BE6C30F62F1956B5E0758D2` |
| Size   | 160386041 bytes                                                    |
| Target | nsis x64 unsigned                                                  |

## Ships

- DiffPanel hunk expand keyboard (`aef93e4e`)
- DEC-17 residue sweep (`3300c345`)
- `font-zain-*` rename (`2e60d77f`) — mobile primarily; desktop packaging icons already Jade

## Install

```
& D:\zain-build\artifacts\Zain-0.1.6-x64.exe /S /D=D:\zain-build\smoke-install
```

`NSIS_EXIT=0`.
