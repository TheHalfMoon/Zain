// @effect-diagnostics nodeBuiltinImport:off
/** Shared journey harness types (Z-30). */

export type StepStatus = "PASS" | "FAIL" | "SKIP";

export type ProviderMode = "none" | "replay" | "live";

export interface JourneyResult {
  readonly journey: string;
  readonly status: string;
  readonly results: Record<string, StepStatus>;
  readonly providerMode: ProviderMode;
  readonly workspace?: string;
  readonly worktreePath?: string;
  readonly executable?: string;
  readonly artifactsDir: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly notes?: ReadonlyArray<string>;
}

export interface LaunchContext {
  readonly home: string;
  readonly zainHome: string;
  readonly targetDb: string;
  readonly artifactsDir: string;
  readonly executable: string;
  readonly workspace: string;
  readonly providerMode: ProviderMode;
  readonly repoRoot: string;
}
