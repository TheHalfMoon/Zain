# Session handoff — 2026-11-21 / 2026-11-22

BRANCH = `build/first-working`
HEAD = tip after F-10 NSIS prove + C-00 FG-01b (see git log)

## Verdict

**GATE-A11Y-01 MET · F-14/F-13 DONE_UNREVIEWED · F-10 DONE_UNREVIEWED (packaging) · C-00 IN_PROGRESS.**  
`zain-core.exe` ships beside `server.asar` on NSIS `31DE1055…`. FG-01 CONDITIONAL GO (basic + job-at-creation); ConPTY / FG-02..05 open. C-01 product still NO-GO.

## Installer

`D:\zain-build\artifacts\Zain-0.1.6-x64.exe`  
SHA256 `31DE10554CAF948A6DAD7EB971B5BC089662EA94CE4DF4B6156D4C563F28C248`  
Smoke: `resources/zain-core/zain-core.exe` + `resources/server.asar` present.

## Founder blockers

1. Z-09 admin
2. JetBrains Mono OFL
3. T3 pin for Z-14
4. DEC-17 wire allowlist → GATE-ID-01
5. DONE_UNREVIEWED review

## Next agent-eligible

1. C-00 FG-01c ConPTY job inheritance
2. C-00 FG-02 WebAuthn (or honest A2 NO-GO) / FG-03 fs-gate / FG-04 proxy map
3. Y-00 residuals
4. C-01 product wire only after C-00 disposition

No publish without founder approval.
