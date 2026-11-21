# C-01 Increment 3 — run process-loss / kill -9 shape harness (library-level).
# See docs/zain-master-plan/work/C01_G3_INC3_PROCESS_LOSS_2026-11-21.md for go/no-go DRAFT.
$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $PSScriptRoot)
Write-Host "C-01 Inc3: EffectSpikeCore process-loss → EFFECT_OUTCOME_UNKNOWN"
cargo test -p zain-core --test effect_spike_g3_inc1 --test effect_spike_g3_inc2 --test effect_spike_g3_inc3
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "PASS — see work/C01_G3_INC3_PROCESS_LOSS_2026-11-21.md (go/no-go DRAFT; C-01 still IN_PROGRESS)"
