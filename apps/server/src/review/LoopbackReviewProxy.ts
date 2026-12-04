// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type { CodeReviewRequestAuditSummary } from "@thehalfmoon/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class ReviewProxyError extends Schema.TaggedError<ReviewProxyError>()("ReviewProxyError", {
  code: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

export interface OpenReviewProxyInput {
  readonly upstreamOrigin: string;
  readonly isLocalUpstream: boolean;
  readonly cloudEgressApproved: boolean;
  readonly upstreamAuthHeader?: string | undefined;
  readonly upstreamAuthHeaderName?: "authorization" | "x-api-key" | undefined;
  readonly captureRequestBodiesForTest?: boolean | undefined;
}

export interface ReviewProxyCapturedRequest extends CodeReviewRequestAuditSummary {
  readonly method: string;
  readonly path: string;
  readonly capturedBody?: string | undefined;
}

export interface ReviewProxyHandle {
  readonly proxyBaseUrl: string;
  readonly upstreamOrigin: string;
  readonly getCapturedRequests: () => ReadonlyArray<ReviewProxyCapturedRequest>;
  readonly close: () => Effect.Effect<ReadonlyArray<ReviewProxyCapturedRequest>>;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function constantTimeTokenEquals(a: string, b: string): boolean {
  const bufA = NodeBuffer.Buffer.from(a, "utf8");
  const bufB = NodeBuffer.Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return NodeCrypto.timingSafeEqual(bufA, bufB);
}

export class LoopbackReviewProxy extends Context.Service<
  LoopbackReviewProxy,
  {
    readonly activeListenerCount: Effect.Effect<number>;
    readonly openProxyRoute: (
      input: OpenReviewProxyInput,
    ) => Effect.Effect<ReviewProxyHandle, ReviewProxyError>;
  }
>()("zain/review/LoopbackReviewProxy") {}

export const make = Effect.sync(() => {
  const activeServers = new Set<NodeHttp.Server>();

  return LoopbackReviewProxy.of({
    activeListenerCount: Effect.sync(() => activeServers.size),

    openProxyRoute: Effect.fn("LoopbackReviewProxy.openProxyRoute")(function* (input) {
      const parsedUpstream = yield* Effect.try({
        try: () => new URL(input.upstreamOrigin),
        catch: (cause) =>
          new ReviewProxyError({
            code: "INVALID_UPSTREAM_ORIGIN",
            detail: `Invalid review upstream origin '${input.upstreamOrigin}'`,
            cause,
          }),
      });
      if (parsedUpstream.protocol !== "http:" && parsedUpstream.protocol !== "https:") {
        return yield* new ReviewProxyError({
          code: "INVALID_UPSTREAM_ORIGIN",
          detail: `Unsupported review upstream protocol '${parsedUpstream.protocol}' for '${input.upstreamOrigin}'`,
        });
      }
      const loopback = isLoopbackHost(parsedUpstream.hostname);
      if (input.isLocalUpstream && !loopback) {
        return yield* new ReviewProxyError({
          code: "NON_LOOPBACK_LOCAL_ROUTE",
          detail: `Local review route upstream must be loopback, got '${parsedUpstream.origin}'`,
        });
      }
      if (!loopback) {
        if (parsedUpstream.protocol !== "https:") {
          return yield* new ReviewProxyError({
            code: "INSECURE_CLOUD_UPSTREAM",
            detail: `Cloud review upstream must use https:, got '${parsedUpstream.origin}'`,
          });
        }
        if (!input.cloudEgressApproved) {
          return yield* new ReviewProxyError({
            code: "CLOUD_REVIEW_APPROVAL_REQUIRED",
            detail: `Cloud review upstream '${parsedUpstream.origin}' refused without per-run cloud approval (ZCR-T33)`,
          });
        }
      }

      const routeToken = NodeCrypto.randomBytes(24).toString("hex");
      const tokenPrefix = `/review-proxy/${routeToken}`;
      const records: Array<ReviewProxyCapturedRequest> = [];

      const server = NodeHttp.createServer((req, res) => {
        void (async () => {
          try {
            const rawUrl = req.url ?? "/";
            const parsedReq = new URL(rawUrl, "http://127.0.0.1");
            const prefix = "/review-proxy/";
            const afterPrefix = parsedReq.pathname.startsWith(prefix)
              ? parsedReq.pathname.slice(prefix.length)
              : "";
            const slashPos = afterPrefix.indexOf("/");
            const presentedToken = slashPos >= 0 ? afterPrefix.slice(0, slashPos) : afterPrefix;
            if (!constantTimeTokenEquals(presentedToken, routeToken)) {
              res.statusCode = 403;
              res.end(JSON.stringify({ error: "INVALID_PROXY_ROUTE_TOKEN" }));
              return;
            }
            const restPath = slashPos >= 0 ? afterPrefix.slice(slashPos) || "/" : "/";
            const targetUrl = new URL(`${restPath}${parsedReq.search}`, parsedUpstream.origin);
            if (targetUrl.origin !== parsedUpstream.origin) {
              res.statusCode = 403;
              res.end(JSON.stringify({ error: "UPSTREAM_ORIGIN_MISMATCH" }));
              return;
            }

            const chunks: Array<NodeBuffer.Buffer> = [];
            for await (const chunk of req) {
              chunks.push(
                typeof chunk === "string"
                  ? NodeBuffer.Buffer.from(chunk, "utf8")
                  : NodeBuffer.Buffer.from(chunk),
              );
            }
            const bodyBuf = NodeBuffer.Buffer.concat(chunks);
            const bodyHash = NodeCrypto.createHash("sha256").update(bodyBuf).digest("hex");

            const forwardHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
              if (v === undefined) continue;
              const lower = k.toLowerCase();
              if (
                lower === "host" ||
                lower === "connection" ||
                lower === "content-length" ||
                lower === "authorization" ||
                lower === "x-api-key" ||
                lower === "anthropic-api-key"
              ) {
                continue;
              }
              forwardHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
            }
            if (input.upstreamAuthHeader !== undefined && input.upstreamAuthHeader.length > 0) {
              const lowerHost = parsedUpstream.hostname.toLowerCase();
              const defaultHeaderName =
                lowerHost === "anthropic.com" || lowerHost.endsWith(".anthropic.com")
                  ? "x-api-key"
                  : "authorization";
              forwardHeaders[input.upstreamAuthHeaderName ?? defaultHeaderName] =
                input.upstreamAuthHeader;
            }

            // Use explicit redirect: "error" so upstreams cannot redirect review traffic off the allowlisted origin.
            const method = (req.method ?? "POST").toUpperCase();
            const upstreamResp = await globalThis.fetch(targetUrl.toString(), {
              method,
              headers: forwardHeaders,
              ...(method === "GET" || method === "HEAD" ? {} : { body: bodyBuf }),
              redirect: "error",
            });
            const respBytes = NodeBuffer.Buffer.from(await upstreamResp.arrayBuffer());

            records.push({
              requestIndex: records.length,
              method,
              path: restPath,
              upstreamOrigin: parsedUpstream.origin,
              requestBodySha256: bodyHash,
              requestBytes: bodyBuf.byteLength,
              statusCode: upstreamResp.status,
              ...(input.captureRequestBodiesForTest === true
                ? { capturedBody: bodyBuf.toString("utf8") }
                : {}),
            });

            res.statusCode = upstreamResp.status;
            const ct = upstreamResp.headers.get("content-type");
            if (ct) res.setHeader("content-type", ct);
            res.end(respBytes);
          } catch (err) {
            if (!res.headersSent) {
              res.statusCode = 502;
            }
            res.end(
              JSON.stringify({
                error: "REVIEW_PROXY_UPSTREAM_ERROR",
                detail: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        })();
      });

      const listenAddress = yield* Effect.tryPromise({
        try: () =>
          new Promise<NodeNet.AddressInfo>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              server.removeListener("error", reject);
              const addr = server.address();
              if (addr === null || typeof addr === "string") {
                reject(
                  new ReviewProxyError({
                    code: "PROXY_BIND_FAILED",
                    detail: "LoopbackReviewProxy failed to bind TCP port",
                  }),
                );
                return;
              }
              resolve(addr);
            });
          }),
        catch: (cause) =>
          new ReviewProxyError({
            code: "PROXY_BIND_FAILED",
            detail: `Failed to bind loopback review proxy: ${String(cause)}`,
            cause,
          }),
      });
      activeServers.add(server);

      const close = () =>
        Effect.tryPromise({
          try: () =>
            new Promise<ReadonlyArray<ReviewProxyCapturedRequest>>((resolve) => {
              activeServers.delete(server);
              if (!server.listening) {
                resolve([...records]);
                return;
              }
              server.close(() => {
                resolve([...records]);
              });
            }),
          catch: (cause) =>
            new ReviewProxyError({
              code: "PROXY_CLOSE_FAILED",
              detail: String(cause),
              cause,
            }),
        }).pipe(Effect.orElseSucceed(() => [...records]));

      return {
        proxyBaseUrl: `http://127.0.0.1:${listenAddress.port}${tokenPrefix}`,
        upstreamOrigin: parsedUpstream.origin,
        getCapturedRequests: () => [...records],
        close,
      };
    }),
  });
});

export const layer = Layer.effect(LoopbackReviewProxy, make);

export { constantTimeTokenEquals };
