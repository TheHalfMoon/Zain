import {
  AcpRegistryDriver,
  type AcpRegistryDriverEnv,
} from "@thehalfmoon/provider-acp-registry/server";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { FxDriver, type FxDriverEnv } from "@thehalfmoon/provider-fx/server";
import { GrokDriver, type GrokDriverEnv } from "@thehalfmoon/provider-grok/server";
import { OpenCodeDriver, type OpenCodeDriverEnv } from "@thehalfmoon/provider-opencode/server";
import { MuseDriver, type MuseDriverEnv } from "@thehalfmoon/provider-muse/server";
import { PiDriver, type PiDriverEnv } from "@thehalfmoon/provider-pi/server";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@thehalfmoon/provider-core/server/driver";
import { KiroDriver, type KiroDriverEnv } from "@thehalfmoon/provider-kiro/server";

// Q-03 / Q-04: Claude Agent SDK and Cursor SDK are excluded from registration so they are not
// pulled into the R0a packaged graph. User-provided Claude may return later via F-06 / F-20.
export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | CodexDriverEnv
  | FxDriverEnv
  | GrokDriverEnv
  | KiroDriverEnv
  | OpenCodeDriverEnv
  | PiDriverEnv
  | MuseDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  CodexDriver,
  GrokDriver,
  FxDriver,
  OpenCodeDriver,
  AntigravityDriver,
  KiroDriver,
  PiDriver,
  MuseDriver,
  AcpRegistryDriver,
];

export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof CodexDriver>
  | ProviderUsageReaderEnv<typeof GrokDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeDriver>
  | ProviderUsageReaderEnv<typeof AntigravityDriver>
  | ProviderUsageReaderEnv<typeof PiDriver>
  | ProviderUsageReaderEnv<typeof MuseDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  CodexDriver,
  GrokDriver,
  PiDriver,
  OpenCodeDriver,
  MuseDriver,
  AntigravityDriver,
];
