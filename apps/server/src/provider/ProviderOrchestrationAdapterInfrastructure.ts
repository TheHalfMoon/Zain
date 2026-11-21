import * as Layer from "effect/Layer";

import * as CodexAdapterV2 from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@thehalfmoon/provider-core/server/ProviderContinuationRequests";

// Q-03 / Q-04: Claude Agent SDK and Cursor SDK are not wired into the R0a runtime graph.
// Reintroduce only behind explicit, license-cleared adapters (F-06 / F-20).
export type ProviderOrchestrationAdapterInfrastructure =
  | CodexAdapterV2.CodexAppServerClientFactory
  | IdAllocator.IdAllocatorV2;

/** Reuse the continuation worker's exact layer reference so memoization shares one queue. */
export const layer = Layer.mergeAll(
  CodexAdapterV2.layerAppServerClientFactory,
  IdAllocator.layer,
  ProviderContinuationRequests.layer,
);
