import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ZAIN_PROJECT_FILE_NAME, type ZainProjectFile } from "@thehalfmoon/contracts";
import { ZainProjectFileFromJson } from "@thehalfmoon/shared/zainProjectFile";

const decodeZainProjectFileJson = Schema.decodeEffect(ZainProjectFileFromJson);

export class ZainProjectFileLoadError extends Schema.TaggedError<ZainProjectFileLoadError>()(
  "ZainProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} ${ZAIN_PROJECT_FILE_NAME} at ${this.filePath}.`;
  }
}

export class ZainProjectFileLoader extends Context.Service<
  ZainProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<ZainProjectFile>>;
  }
>()("zain/project/zainProjectFileLoader") {}

const logZainProjectFileLoadError = (error: ZainProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: ZainProjectFileLoader["Service"]["load"] = Effect.fn("ZainProjectFileLoader.load")(
    function* (workspaceRoot) {
      const filePath = path.join(workspaceRoot, ZAIN_PROJECT_FILE_NAME);
      const raw = yield* fileSystem.readFileString(filePath).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(Option.none<string>())
              : logZainProjectFileLoadError(
                  new ZainProjectFileLoadError({
                    operation: "read",
                    workspaceRoot,
                    filePath,
                    cause: error,
                  }),
                ).pipe(Effect.as(Option.none<string>())),
        }),
      );
      if (Option.isNone(raw)) {
        return Option.none<ZainProjectFile>();
      }
      return yield* decodeZainProjectFileJson(raw.value).pipe(
        Effect.asSome,
        Effect.catchTags({
          SchemaError: (error) =>
            logZainProjectFileLoadError(
              new ZainProjectFileLoadError({
                operation: "decode",
                workspaceRoot,
                filePath,
                cause: error,
              }),
            ).pipe(Effect.as(Option.none<ZainProjectFile>())),
        }),
      );
    },
  );

  return ZainProjectFileLoader.of({ load });
});

export const layer = Layer.effect(ZainProjectFileLoader, make);

// Compatibility aliases during migration of call sites.
export {
  ZainProjectFileLoader as zainProjectFileLoader,
  ZainProjectFileLoadError as zainProjectFileLoaderror,
};
