// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off - EGR-01/EGR-02 runtime gate intercepts outbound fetch/sockets cleanly.

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeNet from "node:net";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@thehalfmoon/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError } from "effect/http";

import * as ServerConfig from "./config.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";

interface CapturedEgress {
  readonly transport: "effect-http" | "global-fetch" | "node-socket";
  readonly target: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);

function isLoopbackHost(host: string | undefined): boolean {
  if (host === undefined) return false;
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl, "http://127.0.0.1");
    return isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

function extractNonIpcSocketTarget(
  args: ReadonlyArray<unknown>,
): { readonly host: string; readonly port: number | undefined } | null {
  const normalized = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  const first = normalized[0];
  const second = normalized[1];
  if (typeof first === "number") {
    return {
      host: typeof second === "string" ? second : "127.0.0.1",
      port: first,
    };
  }
  if (typeof first === "object" && first !== null) {
    if ("path" in first && typeof first.path === "string") {
      return null;
    }
    const host = "host" in first && typeof first.host === "string" ? first.host : "127.0.0.1";
    const port = "port" in first && typeof first.port === "number" ? first.port : undefined;
    return { host, port };
  }
  return null;
}

const makeCapturedHttpLayer = (attempts: Array<CapturedEgress>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        if (!isLoopbackUrl(request.url)) {
          attempts.push({ transport: "effect-http", target: request.url });
        }
        return yield* Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new Error(`Blocked outbound HTTP request: ${request.url}`),
            }),
          }),
        );
      }),
    ),
  );

const withOutboundEgressCapture = <A, E, R>(
  use: (
    attempts: Array<CapturedEgress>,
    capturedHttpLayer: Layer.Layer<HttpClient.HttpClient>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const attempts: Array<CapturedEgress> = [];
      const originalFetch = globalThis.fetch;
      const originalConnect = NodeNet.Socket.prototype.connect;

      function interceptedConnect(
        this: NodeNet.Socket,
        ...args: ReadonlyArray<unknown>
      ): NodeNet.Socket {
        const endpoint = extractNonIpcSocketTarget(args);
        if (endpoint !== null && !isLoopbackHost(endpoint.host)) {
          const target =
            endpoint.port !== undefined ? `${endpoint.host}:${endpoint.port}` : endpoint.host;
          attempts.push({ transport: "node-socket", target });
          const blockedError = new Error(
            `Blocked outbound socket during EGR-01/EGR-02 capture: ${target}`,
          );
          queueMicrotask(() => {
            if (!this.destroyed) {
              this.destroy(blockedError);
            }
          });
          return this;
        }
        return Reflect.apply(originalConnect, this, [...args]);
      }

      Object.assign(NodeNet.Socket.prototype, { connect: interceptedConnect });
      globalThis.fetch = async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!isLoopbackUrl(url)) {
          attempts.push({ transport: "global-fetch", target: url });
        }
        throw new TypeError(`Blocked outbound fetch during EGR-01/EGR-02 capture: ${url}`);
      };

      return {
        attempts,
        capturedHttpLayer: makeCapturedHttpLayer(attempts),
        restore: () => {
          globalThis.fetch = originalFetch;
          Object.assign(NodeNet.Socket.prototype, { connect: originalConnect });
        },
      };
    }),
    ({ attempts, capturedHttpLayer }) => use(attempts, capturedHttpLayer),
    ({ restore }) => Effect.sync(restore),
  );

const makeIdleBaseLayer = (
  httpLayer: Layer.Layer<HttpClient.HttpClient>,
  settingsPatch: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  TriageService.layer.pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(ServerSettings.layerTest(settingsPatch)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "zain-egress-idle-" })),
    Layer.provideMerge(httpLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect(
  "EGR-01 / EGR-02: emits zero outbound network egress across 10m idle + error handling",
  () =>
    withOutboundEgressCapture((attempts, capturedHttpLayer) =>
      Effect.gen(function* () {
        assert.isFalse(DEFAULT_SERVER_SETTINGS.enableProviderUpdateChecks);

        const settings = yield* ServerSettings.ServerSettingsService;
        const currentSettings = yield* settings.getSettings;
        assert.isFalse(currentSettings.enableProviderUpdateChecks);

        const manifest = yield* ModelManifest.make;
        const triage = yield* TriageService.TriageService;

        // Simulate 10 minutes of idle runtime with periodic update checks and forced triage error path.
        for (let minute = 0; minute < 10; minute++) {
          yield* TestClock.adjust("1 minute");
          yield* manifest.refresh;
        }
        yield* manifest.current;
        yield* manifest.forceRefresh;
        yield* manifest.refreshInBackground;
        yield* Effect.yieldNow;

        const prepared = yield* triage.prepare({ client: {} });
        assert.include(prepared.prompt, "triage-playbook.md");

        yield* Effect.logError("Simulated forced runtime error for EGR-02 offline check").pipe(
          Effect.ignore,
        );

        assert.deepStrictEqual(attempts, []);
      }).pipe(Effect.scoped, Effect.provide(makeIdleBaseLayer(capturedHttpLayer))),
    ),
);

it.effect(
  "EGR-01 mutation control: detects restored PostHog HTTP, global fetch, and raw TCP socket egress",
  () =>
    withOutboundEgressCapture((attempts, capturedHttpLayer) =>
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        const failed = yield* http.post("https://us.i.posthog.com/batch/").pipe(Effect.flip);

        assert.instanceOf(failed, HttpClientError.HttpClientError);

        const fetchErr = yield* Effect.tryPromise({
          try: () => globalThis.fetch("https://us.i.posthog.com/capture/"),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }).pipe(Effect.flip);
        assert.include(fetchErr.message, "Blocked outbound fetch");

        const socketErr = yield* Effect.callback<never, Error>((resume) => {
          const socket = NodeNet.connect({ host: "203.0.113.10", port: 443 });
          socket.once("error", (err) => resume(Effect.fail(err)));
        }).pipe(Effect.flip);
        assert.include(socketErr.message, "Blocked outbound socket");

        assert.deepStrictEqual(attempts, [
          { transport: "effect-http", target: "https://us.i.posthog.com/batch/" },
          { transport: "global-fetch", target: "https://us.i.posthog.com/capture/" },
          { transport: "node-socket", target: "203.0.113.10:443" },
        ]);
      }).pipe(Effect.provide(capturedHttpLayer)),
    ),
);

it.effect(
  "EGR-02 mutation control: detects remote model-manifest egress when explicit URL and update checks are enabled",
  () =>
    withOutboundEgressCapture((attempts, capturedHttpLayer) =>
      Effect.gen(function* () {
        const manifest = yield* ModelManifest.make;
        yield* manifest.refresh;
        assert.deepStrictEqual(attempts, [
          {
            transport: "effect-http",
            target: "https://manifest.thehalfmoon.test/model-manifest.json",
          },
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(makeIdleBaseLayer(capturedHttpLayer, { enableProviderUpdateChecks: true })),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                ZAIN_MODEL_MANIFEST_URL: "https://manifest.thehalfmoon.test/model-manifest.json",
              },
            }),
          ),
        ),
      ),
    ),
);
