import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { pruneExpiredReplayMarkers, REPLAY_MARKER_MAX_AGE } from "./replayMarkers.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const REAL_SECRET_NAMES = [
  "server-signing-key",
  "asset-access-signing-key",
  "cloud-cli-oauth-token",
  "cloud-cli-desired-link",
  "cloud-link-ed25519-key-pair",
  "cloud-link-ed25519-private-key",
  "cloud-link-ed25519-public-key",
  "cloud-mint-ed25519-public-key",
  "cloud-endpoint-runtime-config",
  "cloud-endpoint-confirmed-origin",
  "cloud-linked-user-id",
  "cloud-relay-url",
  "cloud-relay-issuer",
  "cloud-relay-environment-credential",
  "cloud-publish-agent-activity",
  "provider-env-Y29kZXg-T1BFTkFJX0FQSV9LRVk",
  "provider-auth-0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
  "usage-limit-source-aHVi",
];

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("replayMarkers", (it) => {
  it.effect("prunes only replay markers older than the max age", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const markersDir = path.join(stateDir, "replay-markers");
      const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const setAge = (dir: string, fileName: string, age: Duration.Duration) => {
        const mtime = DateTime.toDateUtc(DateTime.subtractDuration(now, age));
        return fileSystem.utimes(path.join(dir, fileName), mtime, mtime);
      };
      const writeAgedMarker = (name: string, age: Duration.Duration) =>
        secretStore
          .create(name, Uint8Array.from([1]))
          .pipe(Effect.andThen(setAge(markersDir, `${name}.marker`, age)));

      const justExpired = Duration.sum(REPLAY_MARKER_MAX_AGE, Duration.seconds(1));
      const expiredMarkers = [
        "dpop-proof-old",
        "cloud-mint-jti-old",
        "cloud-mint-nonce-old",
        "cloud-health-jti-old",
        "cloud-health-nonce-old",
      ];
      for (const name of expiredMarkers) yield* writeAgedMarker(name, justExpired);
      yield* writeAgedMarker("dpop-proof-at-max-age", REPLAY_MARKER_MAX_AGE);
      for (const name of REAL_SECRET_NAMES) {
        yield* secretStore.create(name, Uint8Array.from([1]));
      }
      const pendingSetFile = "dpop-proof-pending.marker.0000.tmp";
      yield* fileSystem.writeFile(path.join(markersDir, pendingSetFile), Uint8Array.from([1]));
      yield* setAge(markersDir, pendingSetFile, Duration.days(30));
      yield* TestClock.setTime(DateTime.toEpochMillis(now));

      yield* pruneExpiredReplayMarkers();

      assert.isFalse(yield* fileSystem.exists(secretsDir));
      const remaining = yield* fileSystem.readDirectory(markersDir);
      assert.deepStrictEqual(
        remaining.toSorted(),
        ["dpop-proof-at-max-age.marker", pendingSetFile].toSorted(),
      );
      for (const name of REAL_SECRET_NAMES) {
        assert.isTrue(Option.isSome(yield* secretStore.get(name)));
      }
    }).pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "zain-replay-markers-test-" }),
          ),
        ),
      ),
    ),
  );
});
