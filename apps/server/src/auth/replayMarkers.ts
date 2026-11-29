import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import { CLOUD_REPLAY_MARKER_PREFIXES } from "../cloud/CloudLink.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import { DPOP_REPLAY_MARKER_PREFIX } from "./dpop.ts";

const REPLAY_MARKER_PREFIXES = [DPOP_REPLAY_MARKER_PREFIX, ...CLOUD_REPLAY_MARKER_PREFIXES];

/**
 * A marker only matters while its proof can pass the time check (about 10 minutes
 * for DPoP, 7 for cloud proofs). After that, the time check rejects a replay by
 * itself.
 */
export const REPLAY_MARKER_MAX_AGE = Duration.days(1);

/** Prunes only <marker prefix>*.marker (plus legacy .bin) files inside non-secret storage. */
export const pruneExpiredReplayMarkers = Effect.fn("replayMarkers.pruneExpired")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
  const cutoff = (yield* Clock.currentTimeMillis) - Duration.toMillis(REPLAY_MARKER_MAX_AGE);

  const pruneDirectory = Effect.fnUntraced(function* (dir: string, suffix: ".marker" | ".bin") {
    const entries = yield* fileSystem
      .readDirectory(dir)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
    const markers = entries.filter(
      (name) =>
        name.endsWith(suffix) && REPLAY_MARKER_PREFIXES.some((prefix) => name.startsWith(prefix)),
    );
    const [removed, failures] = yield* Effect.partition(markers, (name) => {
      const markerPath = path.join(dir, name);
      return fileSystem.stat(markerPath).pipe(
        Effect.flatMap((info) =>
          Option.exists(info.mtime, (mtime) => mtime.getTime() < cutoff)
            ? fileSystem.remove(markerPath).pipe(Effect.as(true))
            : Effect.succeed(false),
        ),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      );
    });
    return { matched: markers.length, removed: removed.filter(Boolean).length, failures };
  });

  const markersDir = path.join(stateDir, "replay-markers");
  const current = yield* pruneDirectory(markersDir, ".marker");
  const legacy = yield* pruneDirectory(secretsDir, ".bin");
  const failures = [...current.failures, ...legacy.failures];

  yield* Effect.annotateCurrentSpan({
    "replay_markers.matched": current.matched + legacy.matched,
    "replay_markers.removed": current.removed + legacy.removed,
    "replay_markers.failed": failures.length,
  });
  if (failures.length > 0) {
    yield* Effect.logWarning("Failed to prune some replay markers", {
      failed: failures.length,
      cause: failures[0],
    });
  }
});

export const layer = Layer.effectDiscard(
  forkParked(
    pruneExpiredReplayMarkers().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to prune expired replay markers", { cause }),
      ),
      Effect.repeat(Schedule.spaced(Duration.hours(1))),
    ),
  ),
);
