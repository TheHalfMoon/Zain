// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Pure Node local IPC socket resolution & readiness probe.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { ZainEngineClientError } from "./errors.ts";

/**
 * Reject empty paths, NUL bytes, and parent directory traversal (`..`), matching
 * Rust `zain_transport::validate_socket_path` on Windows.
 */
export function validateSocketPath(socketPath: string): void {
  if (socketPath.trim().length === 0) {
    throw new ZainEngineClientError("invalid_socket_path", "socket path must not be empty");
  }
  if (socketPath.includes("\0")) {
    throw new ZainEngineClientError(
      "invalid_socket_path",
      "socket path must not contain NUL bytes",
    );
  }
  const normalized = socketPath.replace(/\\/g, "/");
  for (const segment of normalized.split("/")) {
    if (segment === "..") {
      throw new ZainEngineClientError(
        "invalid_socket_path",
        "socket path must not contain '..' traversal segments",
      );
    }
  }
}

/**
 * Derive the local IPC endpoint dialed by `net.createConnection`.
 *
 * On Windows this mirrors `crates/engine/zain-transport/src/windows.rs::pipe_name_for_path`
 * identically: `\\.\pipe\<stem>-<sha256_lower_norm_16>`, with fallback stem `"zain"`.
 */
export function transportEndpoint(socketPath: string, platform: NodeJS.Platform): string {
  validateSocketPath(socketPath);
  if (platform !== "win32") {
    return socketPath;
  }

  const parsed = NodePath.win32.parse(socketPath);
  const stem = (parsed.name.match(/[A-Za-z0-9\-_]/g) ?? []).join("").slice(0, 32) || "zain";
  const normalized = socketPath.replace(/\\/g, "/").toLowerCase();
  const hash = NodeCrypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\${stem}-${hash}`;
}

/**
 * Probe local IPC endpoint readiness via `NodeNet.createConnection`.
 * Never uses `fs.existsSync` on Windows named pipes.
 */
export async function waitForEndpointReady(
  socketPath: string,
  options: {
    readonly platform: NodeJS.Platform;
    readonly timeoutMs?: number;
    readonly retryDelayMs?: number;
  },
): Promise<void> {
  const endpoint = transportEndpoint(socketPath, options.platform);
  const timeoutMs = options.timeoutMs ?? 5_000;
  const retryDelayMs = options.retryDelayMs ?? 25;
  const deadline = Date.now() + timeoutMs;

  let lastError: unknown;
  while (Date.now() <= deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const probe = NodeNet.createConnection(endpoint);
      let settled = false;
      const finish = (connected: boolean, err?: unknown) => {
        if (settled) return;
        settled = true;
        if (err !== undefined) lastError = err;
        probe.destroy();
        resolve(connected);
      };
      probe.once("connect", () => finish(true));
      probe.once("error", (err) => finish(false, err));
      probe.setTimeout(Math.min(250, timeoutMs), () => finish(false));
    });
    if (ok) {
      return;
    }
    if (Date.now() >= deadline) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }

  throw new ZainEngineClientError(
    "connect_failed",
    `timed out after ${timeoutMs}ms waiting for zain-engine endpoint ${endpoint}`,
    lastError,
  );
}
