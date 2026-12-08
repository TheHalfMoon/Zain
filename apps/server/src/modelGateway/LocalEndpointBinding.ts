/**
 * Z-11: bind localhost OpenAI-compatible endpoints to an allowed process image
 * (or a per-session token). Fail closed when the listener is missing or spoofed.
 */

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { isLocalhostEndpointUrl } from "./HostedEffectiveEndpoint.ts";
import type { LocalOpenAiCompatibleRoute, ModelRouteRecord } from "./ModelRouteRegistry.ts";

/** Default founder allowlist for provisional local runtimes across OSes (Python hosts require sessionToken or explicit route allowlist). */
export const DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES = [
  "ollama.exe",
  "ollama",
  "llama-server.exe",
  "llama-server",
  "mlx_lm.server",
  "lm-studio.exe",
  "lm-studio",
] as const;

export const LOCAL_SESSION_TOKEN_HEADER = "x-zain-local-session-token";
export const LOCAL_SESSION_TOKEN_QUERY = "zain_local_session_token";

export type LocalListeningProcess = {
  readonly pid: number;
  /** Full image path when known; basename is used for allowlist compare. */
  readonly imagePath: string;
};

/** Injectable resolver so unit tests never touch netstat / Get-Process. */
export type LocalListeningProcessResolver = (
  port: number,
) => Promise<LocalListeningProcess | null> | LocalListeningProcess | null;

export type LocalEndpointBindingPolicy = {
  readonly allowedProcessImageNames: ReadonlyArray<string>;
  /** Expected token the runtime was started with; null means unused. */
  readonly sessionToken: string | null;
};

export type LocalEndpointBindingOk = {
  readonly ok: true;
  readonly method: "process_image" | "session_token";
  readonly pid?: number;
  readonly imagePath?: string;
};

export type LocalEndpointBindingErr = {
  readonly ok: false;
  readonly reason: string;
};

export type LocalEndpointBindingResult = LocalEndpointBindingOk | LocalEndpointBindingErr;

export type AuthorizeLocalEndpointBindingInput = {
  readonly baseUrl: string;
  readonly policy: LocalEndpointBindingPolicy;
  /** Token presented via header / query / gate input. */
  readonly presentedSessionToken?: string | null;
  /** Resolved listener; null = missing (fail closed). */
  readonly listeningProcess: LocalListeningProcess | null;
};

function trimOrNull(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Case-insensitive basename compare (Windows image names). */
export function processImageBasename(imagePath: string): string {
  const trimmed = imagePath.trim().replace(/[\\/]+$/, "");
  return (trimmed.split(/[/\\]/).pop() ?? "").toLowerCase();
}

export function normalizeAllowedProcessImageNames(
  names: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const base = processImageBasename(name);
    if (base.length === 0 || seen.has(base)) continue;
    seen.add(base);
    out.push(base);
  }
  return out;
}

/**
 * Parse a localhost http(s) base URL into a TCP port.
 * Non-localhost / invalid URLs return null (caller must fail closed).
 */
export function parseLocalhostListenPort(baseUrl: string): number | null {
  if (!isLocalhostEndpointUrl(baseUrl)) return null;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.port) {
      const port = Number(parsed.port);
      return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
    }
    if (parsed.protocol === "https:") return 443;
    if (parsed.protocol === "http:") return 80;
    return null;
  } catch {
    return null;
  }
}

/** Pull a presented session token from a base URL query string when present. */
export function sessionTokenFromBaseUrl(baseUrl: string): string | null {
  try {
    const parsed = new URL(baseUrl);
    return trimOrNull(parsed.searchParams.get(LOCAL_SESSION_TOKEN_QUERY));
  } catch {
    return null;
  }
}

function tokensEqual(expected: string, presented: string): boolean {
  // Length-check first; avoid early-exit character compares for short tokens.
  if (expected.length !== presented.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i += 1) {
    mismatch |= expected.charCodeAt(i) ^ presented.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Fail-closed binding check given an already-resolved listening process.
 * Accepts either an allowlisted process image OR a matching per-session token.
 */
export function authorizeLocalEndpointBinding(
  input: AuthorizeLocalEndpointBindingInput,
): LocalEndpointBindingResult {
  if (!isLocalhostEndpointUrl(input.baseUrl)) {
    return {
      ok: false,
      reason: `Local endpoint binding refused: ${JSON.stringify(input.baseUrl)} is not a localhost URL`,
    };
  }

  const expectedToken = trimOrNull(input.policy.sessionToken);
  const presentedToken = trimOrNull(input.presentedSessionToken);
  if (expectedToken && presentedToken && tokensEqual(expectedToken, presentedToken)) {
    return { ok: true, method: "session_token" };
  }

  const allowlist = normalizeAllowedProcessImageNames(input.policy.allowedProcessImageNames);
  if (allowlist.length === 0 && !expectedToken) {
    return {
      ok: false,
      reason:
        "Local endpoint binding refused: route has no allowedProcessImageNames and no sessionToken (fail closed)",
    };
  }

  const listening = input.listeningProcess;
  if (!listening) {
    return {
      ok: false,
      reason: `Local endpoint binding refused: no listener on localhost for ${JSON.stringify(input.baseUrl)}`,
    };
  }

  if (listening.pid <= 0 || !Number.isInteger(listening.pid)) {
    return {
      ok: false,
      reason: `Local endpoint binding refused: invalid listening PID for ${JSON.stringify(input.baseUrl)}`,
    };
  }

  const image = trimOrNull(listening.imagePath);
  if (!image) {
    return {
      ok: false,
      reason: `Local endpoint binding refused: listening PID ${listening.pid} has no process image`,
    };
  }

  const base = processImageBasename(image);
  if (allowlist.includes(base)) {
    return {
      ok: true,
      method: "process_image",
      pid: listening.pid,
      imagePath: image,
    };
  }

  if (expectedToken && !presentedToken) {
    return {
      ok: false,
      reason: `Local endpoint binding refused: process image ${JSON.stringify(base)} is not allowlisted and session token was not presented`,
    };
  }

  if (expectedToken && presentedToken) {
    return {
      ok: false,
      reason: `Local endpoint binding refused: process image ${JSON.stringify(base)} is not allowlisted and session token mismatch`,
    };
  }

  return {
    ok: false,
    reason: `Local endpoint binding refused: process image ${JSON.stringify(base)} is not in allowlist [${allowlist.join(", ")}]`,
  };
}

function normalizeBaseUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const href = parsed.href.replace(/\/+$/, "");
    return href.length === 0 ? null : href;
  } catch {
    return null;
  }
}

function baseUrlsMatch(left: string, right: string): boolean {
  const a = normalizeBaseUrl(left);
  const b = normalizeBaseUrl(right);
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Prefer registry local routes; used when an effective localhost URL needs binding policy. */
export function findLocalRouteForBaseUrl(
  baseUrl: string,
  routes: ReadonlyArray<ModelRouteRecord>,
): LocalOpenAiCompatibleRoute | null {
  for (const route of routes) {
    if (route.kind !== "local_openai_compatible") continue;
    if (baseUrlsMatch(baseUrl, route.baseUrl)) return route;
  }
  return null;
}

export function bindingPolicyFromLocalRoute(
  route: LocalOpenAiCompatibleRoute,
): LocalEndpointBindingPolicy {
  const fromField = route.allowedProcessImageNames ?? [];
  const fromPinned = route.processImage ? [processImageBasename(route.processImage)] : [];
  const allowed =
    fromField.length > 0
      ? fromField
      : fromPinned.length > 0
        ? fromPinned
        : [...DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES];
  return {
    allowedProcessImageNames: allowed,
    sessionToken: route.sessionToken ?? null,
  };
}

export type CheckLocalEndpointBindingInput = {
  readonly baseUrl: string;
  readonly policy: LocalEndpointBindingPolicy;
  readonly presentedSessionToken?: string | null;
  readonly resolveListeningProcess?: LocalListeningProcessResolver;
};

/**
 * Resolve the localhost listener (Windows-first) then authorize.
 * Inject `resolveListeningProcess` in tests.
 */
export async function checkLocalEndpointBinding(
  input: CheckLocalEndpointBindingInput,
): Promise<LocalEndpointBindingResult> {
  const port = parseLocalhostListenPort(input.baseUrl);
  if (port === null) {
    return {
      ok: false,
      reason: `Local endpoint binding refused: ${JSON.stringify(input.baseUrl)} is not a localhost URL`,
    };
  }

  const presented =
    trimOrNull(input.presentedSessionToken) ?? sessionTokenFromBaseUrl(input.baseUrl);

  // Token-only short-circuit before process resolution when both sides present.
  const expectedToken = trimOrNull(input.policy.sessionToken);
  if (expectedToken && presented && tokensEqual(expectedToken, presented)) {
    return { ok: true, method: "session_token" };
  }

  const resolver = input.resolveListeningProcess ?? resolveWindowsListeningProcess;
  let listening: LocalListeningProcess | null;
  try {
    listening = await resolver(port);
  } catch {
    return {
      ok: false,
      reason: `Local endpoint binding refused: failed to resolve listener for port ${port}`,
    };
  }

  return authorizeLocalEndpointBinding({
    baseUrl: input.baseUrl,
    policy: input.policy,
    presentedSessionToken: presented,
    listeningProcess: listening,
  });
}

const runCommandStdout = (command: string, args: ReadonlyArray<string>): Promise<string | null> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const result = yield* spawner
        .string(ChildProcess.make(command, args, { stdin: "ignore", stderr: "ignore" }))
        .pipe(Effect.timeoutOption("12 seconds"));
      return Option.getOrNull(result);
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.orElseSucceed(() => null),
    ),
  );

/**
 * Windows-first: netstat -ano for the listen PID, then PowerShell for the image path.
 * Returns null when no listener / resolution fails (callers fail closed).
 */
export async function resolveWindowsListeningProcess(
  port: number,
): Promise<LocalListeningProcess | null> {
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null;

  const netstatOut = await runCommandStdout("netstat.exe", ["-ano", "-p", "tcp"]);
  if (netstatOut === null) return null;

  const pid = findListeningPidInNetstat(netstatOut, port);
  if (pid === null) return null;

  const imagePath = await resolveWindowsProcessImagePath(pid);
  if (!imagePath) return null;
  return { pid, imagePath };
}

/** Exported for unit tests of netstat parsing. */
export function findListeningPidInNetstat(raw: string, port: number): number | null {
  const suffix = `:${port}`;
  for (const line of raw.split(/\r?\n/g)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4 || fields[0]?.toUpperCase() !== "TCP") continue;
    const localEndpoint = fields[1] ?? "";
    const foreignEndpoint = fields[2] ?? "";
    const state = (fields[3] ?? "").toUpperCase();
    if (!foreignEndpoint.endsWith(":0") && state !== "LISTENING") continue;
    if (!localEndpoint.endsWith(suffix)) continue;
    // Avoid matching :11434 against :114341
    const lastColon = localEndpoint.lastIndexOf(":");
    if (lastColon <= 0) continue;
    const localPort = Number(localEndpoint.slice(lastColon + 1));
    if (localPort !== port) continue;
    const pid = Number(fields.at(-1));
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return null;
}

async function resolveWindowsProcessImagePath(pid: number): Promise<string | null> {
  const script = `$p = (Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path; if ($p) { $p } else { (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).ExecutablePath }`;
  const stdout = await runCommandStdout("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]);
  if (stdout === null) return null;
  const trimmed = stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}
