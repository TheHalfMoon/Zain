# Z-11 evidence — 2026-11-21

DATE = 2026-11-21  
BRANCH = `build/first-working`  
STATUS = **DONE_UNREVIEWED** (acceptance largely met; remaining gaps listed below — not founder-reviewed)

## Verdict

Typed route registry, pre-session authorization gate, local OpenAI-compatible capability probe runner, Settings list of routes via `modelGateway.listRoutes`, a Settings **Probe** action via `modelGateway.probeRoute` (local routes only; hosted/unknown fail closed), **persisted** founder-configured routes under `<stateDir>/model-routes.json` (load on startup; save on mutate; empty → seed provisional defaults once; corrupt → fail closed / reset), a **hosted effective-endpoint pre-session check** that refuses OpenCode third-party relays (`nararouter`) and non-allowlisted remotes before network, **per-route session token/time budgets** that refuse further turns when exhausted, **localhost process-image / per-session-token binding** that refuses a spoofed listener with the wrong image (fail closed; missing listener refused), and a **local-model capability report harness** with a **SCALED** set of **12** fixture tasks (contract asks for 20; path to 20 documented). Unauthorized routes fail closed before `providerSessions.open`. Probes and the report harness fail closed on network/error. No paid services; unit tests and default report runs use a mock HTTP server (Ollama not required). Optional `--base-url` for a real local OpenAI-compatible runtime.

## Inventory (existing provider / route / registry surfaces)

| Area                           | Location                                                                                                                          | Role vs Z-11                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Provider instance registry     | `apps/server/src/provider/ProviderRegistry.ts`, `ProviderInstanceRegistry.ts`                                                     | Lists installed drivers/models; no data-class routing                               |
| Model manifest / catalog       | `apps/server/src/provider/ModelManifest.ts`, `packages/contracts/src/model.ts` (`ModelCapabilities` = UI option descriptors only) | Name/slug catalogs; **not** measured probe capabilities                             |
| OpenCode worker (tool loop)    | `packages/provider-opencode` (`OpenCodeRuntime`, driver, `openai-compatible` package settings with `baseURL`)                     | Intended carriage for raw OpenAI-compatible local/remote endpoints                  |
| Hosted agents                  | Codex / Claude / ACP / Grok / etc. under `apps/server/src/provider/` + `packages/provider-*`                                      | Own T3 adapters; pre-session effective-URL check still thin                         |
| Orchestration adapter registry | `apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts`                                                                     | Maps instance → adapter; not capability/data-class gateway                          |
| Managed policy pins            | `apps/server/src/policy/managedProviders.ts`                                                                                      | Admin allow/pin of drivers; not data-class route auth                               |
| Capability probes today        | e.g. `ClaudeCapabilitiesProbe`, OpenCode `versionProbe`                                                                           | Health / workspace / version — **not** GATE-MODEL tool_calls / fim / latency probes |
| Data-class hooks               | Spec: `06-MODELS-CONTEXT-AND-REVIEW.md` §2; runtime gate now in `ModelRouteGate`                                                  | Project floor `private-code`; authorize before session open                         |

## What landed

### Increment 1 (c44f4502)

| Item                                                                                                                               | Path                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Typed route records (local OpenAI-compatible + hosted agent)                                                                       | `apps/server/src/modelGateway/ModelRouteRegistry.ts`      |
| Fields: `data_classes_allowed`, probe results (`tool_calls`, `json_schema`, `context_tokens`, `fim`, `latency_p50_ms`, `locality`) | same                                                      |
| Fail-closed `authorizeRoute` / `ModelRouteRegistry.authorize`                                                                      | same                                                      |
| Unit tests (unknown data class; tool_calls required but probe fail/unprobed; public-only hosted refuses private-code)              | `apps/server/src/modelGateway/ModelRouteRegistry.test.ts` |
| Contract status                                                                                                                    | `11-TASK-CONTRACTS.md` Z-11 → `IN_PROGRESS`               |

### Increment 2 (0c193ad0)

| Item                                                                                                                        | Path                                                                |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Project data-class classification (floor `private-code`) + typed `ModelRouteAuthorizationError`                             | `apps/server/src/modelGateway/ModelRouteGate.ts`                    |
| `authorizeBeforeNetwork` called in turn start **before** `providerSessions.open`                                            | `apps/server/src/orchestration-v2/ProviderTurnStartService.ts`      |
| Refusal reason settled onto the turn error item (client-visible message) + server `model-gateway.route-refused` warning log | same + gate                                                         |
| Provisional hosted routes allow private-code until founder-configured registry/probes land                                  | `ModelRouteGate.provisionalHostedRoute`                             |
| Unit tests for classification + refuse/allow                                                                                | `apps/server/src/modelGateway/ModelRouteGate.test.ts`               |
| Integration: turn refused when registered route is public-only; `open` never called                                         | `apps/server/src/orchestration-v2/ProviderTurnStartService.test.ts` |

### Increment 3 (cb76bac2)

| Item                                                                                                    | Path                                                         |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Local OpenAI-compatible probe runner (`tool_calls`; optional `json_schema`); short timeout; fail closed | `apps/server/src/modelGateway/CapabilityProbeRunner.ts`      |
| `ModelRouteRegistry.recordProbe` merges measured fields into route probe records                        | `apps/server/src/modelGateway/ModelRouteRegistry.ts`         |
| Unit tests: mock HTTP server + stubbed fetch (no Ollama / no paid APIs)                                 | `apps/server/src/modelGateway/CapabilityProbeRunner.test.ts` |

### Increment 4 (c5d772d5)

| Item                                                                                        | Path                                                                          |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Contract + WS RPC `modelGateway.listRoutes` (provisional / in-memory registry)              | `packages/contracts/src/modelGateway.ts`, `rpc.ts`; `apps/server/src/ws.ts`   |
| Shared in-memory registry + `listRoutesForDisplay` / `toModelRouteSummary`                  | `apps/server/src/modelGateway/ModelRouteGate.ts`                              |
| Settings → Providers → **Model gateway** list (probe + `data_classes_allowed`; no edit yet) | `apps/web/src/components/settings/ModelGatewaySettings.tsx`                   |
| Client command `serverEnvironment.listModelGatewayRoutes`                                   | `packages/client-runtime/src/state/server.ts`                                 |
| Focused tests (list display + RPC registration + settings format helpers)                   | `ModelRouteGate.test.ts`, `rpc.test.ts`, `ModelGatewaySettings.logic.test.ts` |

### Increment 5 (4035ee86)

| Item                                                                                                     | Path                                                                          |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Contract + WS RPC `modelGateway.probeRoute` (local only; hosted/unknown → `ModelGatewayProbeRouteError`) | `packages/contracts/src/modelGateway.ts`, `rpc.ts`; `apps/server/src/ws.ts`   |
| `probeRouteForDisplay` / `resolveRouteForProbe` (upsert provisional local, call CapabilityProbeRunner)   | `apps/server/src/modelGateway/ModelRouteGate.ts`                              |
| Settings **Probe** button per local route; refreshes `listRoutes` after probe                            | `apps/web/src/components/settings/ModelGatewaySettings.tsx`                   |
| Client command `serverEnvironment.probeModelGatewayRoute`                                                | `packages/client-runtime/src/state/server.ts`                                 |
| Auth operate scope + instrumentation                                                                     | `RpcAuthorization.ts`, `RpcInstrumentation.ts`                                |
| Tests: mock fetch handler + RPC registration + `canProbeModelRoute`                                      | `ModelRouteGate.test.ts`, `rpc.test.ts`, `ModelGatewaySettings.logic.test.ts` |

### Increment 6 (0d7f253c)

| Item                                                                                        | Path                                                         |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Persist routes at `<stateDir>/model-routes.json` with Effect Schema validation              | `apps/server/src/modelGateway/ModelRoutePersistence.ts`      |
| Empty/missing → seed provisional local + hosted:codex once; corrupt → fail closed / re-seed | same                                                         |
| Load into `sharedModelRouteRegistry` on server startup (`model-gateway.hydrate`)            | `apps/server/src/serverRuntimeStartup.ts`                    |
| Save on mutate (`upsert` / `remove` / `replaceAll` / `recordProbe` via `setOnMutate`)       | `ModelRouteRegistry.ts` + persistence binder                 |
| Unit tests: load/save round-trip; corrupt JSON + schema-invalid reset                       | `apps/server/src/modelGateway/ModelRoutePersistence.test.ts` |

### Increment 7 (31d4d030)

| Item                                                                                                                  | Path                                                        |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `HostedEffectiveEndpoint`: resolve effective model base URL from route + provider config (no network)                 | `apps/server/src/modelGateway/HostedEffectiveEndpoint.ts`   |
| Authorize against localhost/loopback + founder-configured registry patterns; refuse `nararouter` relay id/host always | same                                                        |
| Wire into `authorizeBeforeNetworkWithRegistry` after data-class check (optional `providerConfig` on gate input)       | `apps/server/src/modelGateway/ModelRouteGate.ts`            |
| Unit tests: fake OpenCode relay / Zen configs refused with `fetchCalls === 0`; localhost + founder remote allowed     | `HostedEffectiveEndpoint.test.ts`, `ModelRouteGate.test.ts` |

### Increment 8 (a456352c)

| Item                                                                                                                    | Path                                                                   |
| ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Route fields `maxTokensPerSession` / `maxDurationMs` with defaults (500k tokens / 30 min)                               | `ModelRouteBudget.ts`, `ModelRouteRegistry.ts`, provisional routes     |
| In-memory `ModelRouteBudgetTracker` (per route+providerInstance session); refuse when tokens or wall time exhausted     | `apps/server/src/modelGateway/ModelRouteBudget.ts`                     |
| Wire budget check into `authorizeBeforeNetworkWithRegistry` after data-class + hosted-endpoint auth (fail closed + log) | `apps/server/src/modelGateway/ModelRouteGate.ts`                       |
| Persist budget fields in `model-routes.json` (optional on load → defaults; always written on save)                      | `ModelRoutePersistence.ts`; optional on `ModelRouteSummary` contracts  |
| Unit tests: under-budget allow; token/time over-budget refuse (tracker + gate)                                          | `ModelRouteBudget.test.ts`, `ModelRouteGate.test.ts`, persistence test |

### Increment 9 (a758c6b5)

| Item                                                                                                              | Path                                                                   |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `LocalEndpointBinding`: resolve localhost listen PID → process image; allowlist or per-session token; fail closed | `apps/server/src/modelGateway/LocalEndpointBinding.ts`                 |
| Route fields `allowedProcessImageNames` / `sessionToken` (defaults for provisional + legacy persistence)          | `ModelRouteRegistry.ts`, `ModelRoutePersistence.ts`, provisional local |
| Wire binding into `authorizeBeforeNetworkWithRegistry` when effective URL is localhost and matches a local route  | `apps/server/src/modelGateway/ModelRouteGate.ts`                       |
| Unit tests: wrong image refused; allowlisted image allowed; missing listener fail-closed; session token OR path   | `LocalEndpointBinding.test.ts`, `ModelRouteGate.test.ts`               |

### Increment 10 (this commit)

| Item                                                                                                                     | Path                                                             |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| SCALED fixture definitions (12 tasks; roles chat / tool_calls / json_schema / latency / fim) + `PATH_TO_20`              | `apps/server/src/modelGateway/CapabilityReportFixtures.ts`       |
| `CapabilityReportHarness` + mock OpenAI-compatible HTTP; writes CSV/JSON under `D:\zain-build\model-gateway\`            | `apps/server/src/modelGateway/CapabilityReportHarness.ts`        |
| CLI: mock by default; optional `--base-url` for live Ollama / llama.cpp (no paid APIs); exit 1 on mismatch (fail closed) | `apps/server/scripts/z11-capability-report.ts`                   |
| Unit tests: scaled count ≥8, path-to-20 → 20, mock report round-trip, unreachable live fail-closed                       | `apps/server/src/modelGateway/CapabilityReportHarness.test.ts`   |
| Sample report (mock run)                                                                                                 | `D:\zain-build\model-gateway\z11-capability-report-*.{csv,json}` |

**Run (mock / CI):**

```text
cd apps/server
node --experimental-strip-types scripts/z11-capability-report.ts --out-dir D:\zain-build\model-gateway
```

**Run (optional live local runtime):**

```text
node --experimental-strip-types scripts/z11-capability-report.ts --base-url http://127.0.0.1:11434/v1
```

## Tests run

```text
cd apps/server
vp test run src/modelGateway/CapabilityReportHarness.test.ts
vp test run src/modelGateway/LocalEndpointBinding.test.ts src/modelGateway/ModelRouteGate.test.ts
vp test run src/modelGateway/ModelRouteBudget.test.ts src/modelGateway/ModelRoutePersistence.test.ts
vp test run src/modelGateway/HostedEffectiveEndpoint.test.ts src/modelGateway/ModelRouteRegistry.test.ts
vp test run src/modelGateway/CapabilityProbeRunner.test.ts
vp test run src/orchestration-v2/ProviderTurnStartService.test.ts -t "Z-11 refuses"
cd packages/contracts
vp test run src/rpc.test.ts -t "modelGateway"
cd apps/web
vp test run src/components/settings/ModelGatewaySettings.logic.test.ts
```

## Remaining gaps (honest — keep DONE_UNREVIEWED until founder review)

- **Full 20 fixtures** — SCALED 12 shipped; implement `PATH_TO_20` in `CapabilityReportFixtures.ts` (8 more: multiturn chat, stream cancel, parallel tools, tool arg schema, array json_schema, extra-keys refuse, multiline FIM, cold/warm latency)
- Live local endpoint probe on a real Ollama / llama.cpp model for GATE-MODEL machine evidence (harness supports `--base-url`; no model installed on founder machine at plan time)
- Required-capability enforcement on turn start (currently `requiredCapabilities: []` in production callers)
- Pass live OpenCode catalog / provider settings into `providerConfig` from turn-start (gate accepts it; production callers still optional)
- Wire `recordTokens` from real turn completion into the shared budget tracker (tracker + gate exist; production usage accounting still thin)
- Founder edit UI of `data_classes_allowed` / budgets (persistence exists; Settings edit not yet)
- GATE-MODEL-01, GATE-MODEL-02, GATE-J03 packaged evidence artifacts
