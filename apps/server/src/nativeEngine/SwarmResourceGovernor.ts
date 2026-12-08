/**
 * Hardware-bounded concurrency governor and RSS/host resource sampler for
 * `NativeEngineSwarmOrchestrator` (Wave 19A).
 */

import type { HostResourcesSnapshot, ResourceTelemetryProcess } from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { HostResources } from "../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";

const DEFAULT_PER_WORKER_MEMORY_BYTES = 256 * 1024 * 1024;
const DEFAULT_RESERVE_MEMORY_BYTES = 1_536 * 1024 * 1024;
const DEFAULT_HARD_MAX_WORKERS = 8;
const MAX_HARD_WORKERS_CEILING = 16;
const DEFAULT_HIGH_CPU_THRESHOLD = 0.85;
const BYTES_PER_MIB = 1024 * 1024;

export interface SwarmConcurrencyOptions {
  readonly perWorkerMemoryBytes?: number | undefined;
  readonly minAvailableMemoryReserveBytes?: number | undefined;
  readonly hardMaxWorkers?: number | undefined;
  readonly highCpuThreshold?: number | undefined;
  readonly requestedMaxWorkers?: number | undefined;
}

export type SwarmThrottleReason =
  | "none"
  | "cpu_pressure"
  | "memory_budget"
  | "requested_cap"
  | "hard_cap"
  | "fallback";

export interface SwarmConcurrencyDecision {
  readonly maxConcurrentWorkers: number;
  readonly cpuCap: number;
  readonly memoryCap: number;
  readonly cpuCount: number;
  readonly cpuUtilization: number | null;
  readonly availableMemoryMb: number;
  readonly totalMemoryMb: number;
  readonly throttledBy: SwarmThrottleReason;
}

export interface SwarmChildProcessSample {
  readonly pid: number;
  readonly name: string;
  readonly residentBytes: number;
  readonly cpuPercent: number;
}

export interface SwarmResourceSample {
  readonly sampledAt: number;
  readonly processRssBytes: number;
  readonly processHeapUsedBytes: number;
  readonly processCpuUserMicros: number;
  readonly processCpuSystemMicros: number;
  readonly childProcessCount: number;
  readonly childProcessResidentBytes: number | null;
  readonly childProcessCpuPercent: number | null;
  readonly childProcesses: ReadonlyArray<SwarmChildProcessSample>;
  readonly hostAvailableMemoryBytes: number | null;
  readonly hostTotalMemoryBytes: number | null;
  readonly hostCpuUtilization: number | null;
  readonly hostCpuCount: number | null;
}

export interface SampleSwarmResourceOptions {
  readonly enginePid?: number | null | undefined;
}

function clampFinitePositiveInt(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.max(1, Math.min(max, Math.floor(value)));
}

function finiteNonNegative(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

export function computeSwarmConcurrencyLimit(
  snapshot: HostResourcesSnapshot | null | undefined,
  options: SwarmConcurrencyOptions = {},
): SwarmConcurrencyDecision {
  const hardMax = clampFinitePositiveInt(
    options.hardMaxWorkers,
    DEFAULT_HARD_MAX_WORKERS,
    MAX_HARD_WORKERS_CEILING,
  );
  const perWorkerBytes = Math.max(
    64 * BYTES_PER_MIB,
    finiteNonNegative(options.perWorkerMemoryBytes, DEFAULT_PER_WORKER_MEMORY_BYTES),
  );
  const reserveBytes = finiteNonNegative(
    options.minAvailableMemoryReserveBytes,
    DEFAULT_RESERVE_MEMORY_BYTES,
  );
  const rawCpuThreshold = options.highCpuThreshold;
  const highCpuThreshold =
    typeof rawCpuThreshold === "number" &&
    Number.isFinite(rawCpuThreshold) &&
    rawCpuThreshold > 0 &&
    rawCpuThreshold <= 1
      ? rawCpuThreshold
      : DEFAULT_HIGH_CPU_THRESHOLD;

  if (
    !snapshot ||
    !Number.isFinite(snapshot.cpuCount) ||
    snapshot.cpuCount < 1 ||
    !Number.isFinite(snapshot.availableMemoryBytes) ||
    snapshot.availableMemoryBytes < 0 ||
    !Number.isFinite(snapshot.totalMemoryBytes) ||
    snapshot.totalMemoryBytes <= 0
  ) {
    return {
      maxConcurrentWorkers: 1,
      cpuCap: 1,
      memoryCap: 1,
      cpuCount: 1,
      cpuUtilization: null,
      availableMemoryMb: 0,
      totalMemoryMb: 0,
      throttledBy: "fallback",
    };
  }

  const cpuCount = Math.max(1, Math.floor(snapshot.cpuCount));
  const cpuUtil =
    snapshot.cpuUtilization !== null &&
    Number.isFinite(snapshot.cpuUtilization) &&
    snapshot.cpuUtilization >= 0
      ? snapshot.cpuUtilization
      : null;

  const baseCpuCap = Math.max(1, Math.min(hardMax, Math.floor(cpuCount / 2) || 1));
  const cpuUnderPressure = cpuUtil !== null && cpuUtil >= highCpuThreshold;
  const cpuCap = cpuUnderPressure ? 1 : baseCpuCap;

  const memoryBudget = Math.max(0, snapshot.availableMemoryBytes - reserveBytes);
  const rawMemoryWorkers = Math.floor(memoryBudget / perWorkerBytes);
  const memoryUnderPressure = rawMemoryWorkers < 1 || memoryBudget < perWorkerBytes;
  const memoryCap = Math.max(1, Math.min(hardMax, rawMemoryWorkers || 1));

  const requestedCap =
    options.requestedMaxWorkers !== undefined
      ? clampFinitePositiveInt(options.requestedMaxWorkers, hardMax, hardMax)
      : hardMax;

  const maxConcurrentWorkers = Math.max(1, Math.min(cpuCap, memoryCap, hardMax, requestedCap));

  let throttledBy: SwarmThrottleReason = "none";
  if (cpuUnderPressure && maxConcurrentWorkers === cpuCap) {
    throttledBy = "cpu_pressure";
  } else if (memoryUnderPressure || (maxConcurrentWorkers === memoryCap && memoryCap < cpuCap)) {
    throttledBy = "memory_budget";
  } else if (
    options.requestedMaxWorkers !== undefined &&
    maxConcurrentWorkers === requestedCap &&
    requestedCap < Math.min(cpuCap, memoryCap)
  ) {
    throttledBy = "requested_cap";
  } else if (maxConcurrentWorkers === hardMax && Math.floor(cpuCount / 2) > hardMax) {
    throttledBy = "hard_cap";
  }

  return {
    maxConcurrentWorkers,
    cpuCap,
    memoryCap,
    cpuCount,
    cpuUtilization: cpuUtil,
    availableMemoryMb: Math.round(snapshot.availableMemoryBytes / BYTES_PER_MIB),
    totalMemoryMb: Math.round(snapshot.totalMemoryBytes / BYTES_PER_MIB),
    throttledBy,
  };
}

export const resolveSwarmConcurrency = Effect.fn("SwarmResourceGovernor.resolveSwarmConcurrency")(
  function* (options: SwarmConcurrencyOptions = {}) {
    const hostResourcesOpt = yield* Effect.serviceOption(HostResources);
    if (Option.isNone(hostResourcesOpt)) {
      return computeSwarmConcurrencyLimit(null, options);
    }
    const snapshot = yield* hostResourcesOpt.value.read.pipe(Effect.orElseSucceed(() => null));
    return computeSwarmConcurrencyLimit(snapshot, options);
  },
);

function collectChildProcessMetrics(
  processes: ReadonlyArray<ResourceTelemetryProcess>,
  enginePid: number | null | undefined,
): {
  readonly childProcesses: ReadonlyArray<SwarmChildProcessSample>;
  readonly totalResidentBytes: number;
  readonly totalCpuPercent: number;
} {
  const byPid = new Map(processes.map((proc) => [proc.identity.pid, proc]));
  const rootPids = new Set<number>([process.pid]);
  if (typeof enginePid === "number" && Number.isInteger(enginePid) && enginePid > 0) {
    rootPids.add(enginePid);
  }
  const matched: SwarmChildProcessSample[] = [];
  let totalResidentBytes = 0;
  let totalCpuPercent = 0;

  for (const proc of processes) {
    if (proc.identity.pid === process.pid) continue;
    let isRelated =
      (typeof enginePid === "number" && proc.identity.pid === enginePid) ||
      proc.ppid === process.pid ||
      (typeof enginePid === "number" && proc.ppid === enginePid);
    if (!isRelated) {
      let cur = proc;
      for (let depth = 0; depth < processes.length; depth += 1) {
        if (rootPids.has(cur.ppid)) {
          isRelated = true;
          break;
        }
        const parent = byPid.get(cur.ppid);
        if (!parent || parent.identity.pid === cur.identity.pid) break;
        cur = parent;
      }
    }
    if (!isRelated) continue;
    matched.push({
      pid: proc.identity.pid,
      name: proc.name,
      residentBytes: proc.residentBytes,
      cpuPercent: proc.cpuPercent,
    });
    totalResidentBytes += proc.residentBytes;
    totalCpuPercent += proc.cpuPercent;
  }

  return {
    childProcesses: matched,
    totalResidentBytes,
    totalCpuPercent,
  };
}

export const sampleSwarmResourceUsage = Effect.fn("SwarmResourceGovernor.sampleSwarmResourceUsage")(
  function* (options: SampleSwarmResourceOptions = {}): Effect.fn.Return<SwarmResourceSample> {
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    const hostResourcesOpt = yield* Effect.serviceOption(HostResources);
    const snapshot = Option.isSome(hostResourcesOpt)
      ? yield* hostResourcesOpt.value.read.pipe(Effect.orElseSucceed(() => null))
      : null;
    const telemetryOpt = yield* Effect.serviceOption(ResourceTelemetry.ResourceTelemetry);
    const telemetrySnapshot = Option.isSome(telemetryOpt)
      ? yield* telemetryOpt.value.refresh.pipe(Effect.orElseSucceed(() => null))
      : null;

    const childStats = telemetrySnapshot
      ? collectChildProcessMetrics(telemetrySnapshot.processes, options.enginePid)
      : null;
    const engineAliveFallbackCount =
      typeof options.enginePid === "number" &&
      Number.isInteger(options.enginePid) &&
      options.enginePid > 0
        ? 1
        : 0;

    return {
      sampledAt: snapshot?.sampledAt ?? 0,
      processRssBytes: mem.rss,
      processHeapUsedBytes: mem.heapUsed,
      processCpuUserMicros: cpu.user,
      processCpuSystemMicros: cpu.system,
      childProcessCount: childStats ? childStats.childProcesses.length : engineAliveFallbackCount,
      childProcessResidentBytes: childStats ? childStats.totalResidentBytes : null,
      childProcessCpuPercent: childStats ? childStats.totalCpuPercent : null,
      childProcesses: childStats ? childStats.childProcesses : [],
      hostAvailableMemoryBytes: snapshot?.availableMemoryBytes ?? null,
      hostTotalMemoryBytes: snapshot?.totalMemoryBytes ?? null,
      hostCpuUtilization: snapshot?.cpuUtilization ?? null,
      hostCpuCount: snapshot?.cpuCount ?? null,
    };
  },
);
