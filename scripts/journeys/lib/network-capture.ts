// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/** Playwright network capture for Z-30 journeys — opt-in JSONL under artifacts. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { BrowserContext, ElectronApplication, Page, Request, Response } from "playwright-core";

const SENSITIVE_QUERY_KEYS = new Set([
  "access_token",
  "api_key",
  "apikey",
  "auth",
  "authorization",
  "key",
  "password",
  "refresh_token",
  "secret",
  "token",
]);

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
]);

export interface NetworkCaptureRow {
  readonly ts: string;
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  readonly status: number | null;
  readonly failure: string | null;
}

export interface NetworkCaptureStopResult {
  readonly captured: boolean;
  readonly path: string | null;
  readonly rowCount: number;
  readonly reason: string;
}

export interface NetworkCaptureHandle {
  readonly mode: "playwright" | "disabled";
  readonly enabled: boolean;
  readonly startedAt: string;
  readonly outputPath: string | null;
  attach: (target: Page | ElectronApplication) => void;
  stop: () => Promise<NetworkCaptureStopResult>;
}

export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return parsed.toString();
  } catch {
    // Non-absolute / opaque URLs: strip common token=… query fragments without a full parse.
    return rawUrl.replace(
      /([?&](?:access_token|api_key|apikey|auth|authorization|key|password|refresh_token|secret|token)=)([^&#]*)/gi,
      "$1[REDACTED]",
    );
  }
}

/** Never persist credential header values — replace with [REDACTED]. */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = SENSITIVE_HEADER_NAMES.has(key.toLowerCase()) ? "[REDACTED]" : value;
  }
  return out;
}

function resolveContext(target: Page | ElectronApplication): BrowserContext {
  return target.context();
}

export function startNetworkCaptureHook(options: {
  readonly journey: string;
  readonly artifactsDir: string;
  /** Prefer `--capture-network`. Default false — volume can be high. */
  readonly enabled?: boolean;
}): NetworkCaptureHandle {
  const startedAt = new Date().toISOString();
  const enabled = options.enabled === true;
  const outputPath = enabled
    ? NodePath.join(options.artifactsDir, `${options.journey}-network.jsonl`)
    : null;

  if (!enabled) {
    console.log(
      `JOURNEY_NETWORK_CAPTURE journey=${options.journey} mode=disabled artifacts=${options.artifactsDir}`,
    );
    return {
      mode: "disabled",
      enabled: false,
      startedAt,
      outputPath: null,
      attach() {
        // no-op
      },
      async stop() {
        return {
          captured: false,
          path: null,
          rowCount: 0,
          reason: "Network capture disabled (pass --capture-network to enable).",
        };
      },
    };
  }

  NodeFS.mkdirSync(options.artifactsDir, { recursive: true });
  NodeFS.writeFileSync(outputPath!, "", "utf8");

  let rowCount = 0;
  let attached = false;
  let stopped = false;
  let context: BrowserContext | undefined;
  const pending = new Map<Request, NetworkCaptureRow>();
  const finalized = new WeakSet<Request>();

  const writeRow = (row: NetworkCaptureRow) => {
    // Schema omits headers entirely; URL query secrets are already redacted via redactUrl().
    NodeFS.appendFileSync(outputPath!, `${JSON.stringify(row)}\n`, "utf8");
    rowCount += 1;
  };

  const finalize = (request: Request, status: number | null, failure: string | null) => {
    if (finalized.has(request)) return;
    finalized.add(request);
    const base = pending.get(request) ?? {
      ts: new Date().toISOString(),
      url: redactUrl(request.url()),
      method: request.method(),
      resourceType: request.resourceType(),
      status: null,
      failure: null,
    };
    pending.delete(request);
    writeRow({
      ...base,
      status: status ?? base.status,
      failure,
    });
  };

  const onRequest = (request: Request) => {
    if (stopped) return;
    pending.set(request, {
      ts: new Date().toISOString(),
      url: redactUrl(request.url()),
      method: request.method(),
      resourceType: request.resourceType(),
      status: null,
      failure: null,
    });
  };

  const onResponse = (response: Response) => {
    if (stopped) return;
    const request = response.request();
    const base = pending.get(request);
    if (base) {
      pending.set(request, { ...base, status: response.status() });
    }
  };

  const onRequestFinished = (request: Request) => {
    if (stopped) return;
    void request
      .response()
      .then((res) => {
        finalize(request, res?.status() ?? pending.get(request)?.status ?? null, null);
      })
      .catch(() => {
        finalize(request, pending.get(request)?.status ?? null, "response-unavailable");
      });
  };

  const onRequestFailed = (request: Request) => {
    if (stopped) return;
    const failure = request.failure()?.errorText ?? "requestfailed";
    finalize(request, pending.get(request)?.status ?? null, failure);
  };

  console.log(
    `JOURNEY_NETWORK_CAPTURE journey=${options.journey} mode=playwright path=${outputPath}`,
  );

  return {
    mode: "playwright",
    enabled: true,
    startedAt,
    outputPath,
    attach(target: Page | ElectronApplication) {
      if (attached || stopped) return;
      context = resolveContext(target);
      context.on("request", onRequest);
      context.on("response", onResponse);
      context.on("requestfinished", onRequestFinished);
      context.on("requestfailed", onRequestFailed);
      attached = true;
      console.log(`JOURNEY_NETWORK_CAPTURE attached=true path=${outputPath}`);
    },
    async stop() {
      if (stopped) {
        return {
          captured: rowCount > 0,
          path: outputPath,
          rowCount,
          reason: `Already stopped; ${rowCount} rows at ${outputPath}`,
        };
      }
      stopped = true;

      if (context) {
        context.off("request", onRequest);
        context.off("response", onResponse);
        context.off("requestfinished", onRequestFinished);
        context.off("requestfailed", onRequestFailed);
      }

      // Give in-flight response() promises a brief chance, then flush leftovers.
      await new Promise((r) => setTimeout(r, 50));

      for (const [request, row] of pending.entries()) {
        if (finalized.has(request)) continue;
        finalized.add(request);
        pending.delete(request);
        writeRow({ ...row, failure: row.failure ?? "still-pending-at-stop" });
      }

      if (!attached) {
        return {
          captured: false,
          path: outputPath,
          rowCount,
          reason: `Enabled but never attached to a Page/ElectronApplication; ${rowCount} rows at ${outputPath}`,
        };
      }

      console.log(`JOURNEY_NETWORK_CAPTURE stop rows=${rowCount} path=${outputPath}`);
      return {
        captured: rowCount > 0,
        path: outputPath,
        rowCount,
        reason: `Playwright capture wrote ${rowCount} rows to ${outputPath}`,
      };
    },
  };
}
