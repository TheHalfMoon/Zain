# Z-11 evidence — 2026-11-21

DATE = 2026-11-21  
BRANCH = `build/first-working`  
STATUS = **IN_PROGRESS** (first verifiable increment only — not done)

## Verdict

Started the capability-based model route registry sketch. No paid services added. Not wired into session start, probe runner, process-image binding, budgets, or Settings UI yet. Do **not** treat Z-11 as complete.

## Inventory (existing provider / route / registry surfaces)

| Area                           | Location                                                                                                                          | Role vs Z-11                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Provider instance registry     | `apps/server/src/provider/ProviderRegistry.ts`, `ProviderInstanceRegistry.ts`                                                     | Lists installed drivers/models; no data-class routing                               |
| Model manifest / catalog       | `apps/server/src/provider/ModelManifest.ts`, `packages/contracts/src/model.ts` (`ModelCapabilities` = UI option descriptors only) | Name/slug catalogs; **not** measured probe capabilities                             |
| OpenCode worker (tool loop)    | `packages/provider-opencode` (`OpenCodeRuntime`, driver, `openai-compatible` package settings with `baseURL`)                     | Intended carriage for raw OpenAI-compatible local/remote endpoints                  |
| Hosted agents                  | Codex / Claude / ACP / Grok / etc. under `apps/server/src/provider/` + `packages/provider-*`                                      | Own T3 adapters; pre-session effective-URL / data-class check **missing**           |
| Orchestration adapter registry | `apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts`                                                                     | Maps instance → adapter; not capability/data-class gateway                          |
| Managed policy pins            | `apps/server/src/policy/managedProviders.ts`                                                                                      | Admin allow/pin of drivers; not data-class route auth                               |
| Capability probes today        | e.g. `ClaudeCapabilitiesProbe`, OpenCode `versionProbe`                                                                           | Health / workspace / version — **not** GATE-MODEL tool_calls / fim / latency probes |
| Data-class hooks               | Spec only: `06-MODELS-CONTEXT-AND-REVIEW.md` §2; `07-SECURITY` / contracts deliverables                                           | **No runtime `data_classes_allowed` enforcement found before this increment**       |

## What landed this increment

| Item                                                                                                                               | Path                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Typed route records (local OpenAI-compatible + hosted agent)                                                                       | `apps/server/src/modelGateway/ModelRouteRegistry.ts`      |
| Fields: `data_classes_allowed`, probe results (`tool_calls`, `json_schema`, `context_tokens`, `fim`, `latency_p50_ms`, `locality`) | same                                                      |
| Fail-closed `authorizeRoute` / `ModelRouteRegistry.authorize`                                                                      | same                                                      |
| Unit tests (unknown data class; tool_calls required but probe fail/unprobed; public-only hosted refuses private-code)              | `apps/server/src/modelGateway/ModelRouteRegistry.test.ts` |
| Contract status                                                                                                                    | `11-TASK-CONTRACTS.md` Z-11 → `IN_PROGRESS`               |

## Tests run

```text
cd apps/server
vp test run src/modelGateway/ModelRouteRegistry.test.ts
# → 1 file, 7 passed
```

## Explicitly not done (remaining Z-11)

- Probe runner against a live local endpoint
- Session-start wiring + routing decision log
- Hosted effective base URL authorization (refuse OpenCode third-party relay / unauthorized routes) with network capture
- Localhost process-image / per-session token binding
- Per-route token and time budgets
- Endpoint settings UI
- Local-model capability report on 20 fixture tasks
- GATE-MODEL-01, GATE-MODEL-02, GATE-J03 evidence
