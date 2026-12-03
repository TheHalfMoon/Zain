import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";

import { FsGate, FsGateError, FsGateTestQuotaService } from "./FsGate.ts";
import { ProcessHost } from "../process/ProcessHost.ts";

const debugCorePath = "D:\\zain-build\\cargo-target\\debug\\zain-core.exe";
const hostPlatform = HostProcess.Platform.defaultValue();

const provideFsGate = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const processHostLayer = ProcessHost.layer;
  const fullLayer = Layer.mergeAll(
    processHostLayer,
    FsGate.layer.pipe(Layer.provide(processHostLayer)),
    Layer.succeed(FsGateTestQuotaService, {
      availableBytes: 50_000_000_000,
      totalBytes: 200_000_000_000,
    }),
  );
  return effect.pipe(
    Effect.provide(fullLayer),
    Effect.provideService(HostProcess.Environment, { ZAIN_CORE_PATH: debugCorePath }),
    Effect.provideService(HostProcess.Platform, hostPlatform),
  );
};

describe("fsGate/FsGate", () => {
  it.live(
    "enforces object-authority CRUD, junction isolation, hardlink guards, and name checks",
    () =>
      Effect.gen(function* () {
        if (!NodeFS.existsSync(debugCorePath)) {
          return;
        }
        const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-fsg-ts-"));
        const rootDir = NodePath.join(base, "root");
        const outsideDir = NodePath.join(base, "outside");
        NodeFS.mkdirSync(rootDir, { recursive: true });
        NodeFS.mkdirSync(outsideDir, { recursive: true });
        const outsideSecret = NodePath.join(outsideDir, "secret.txt");
        NodeFS.writeFileSync(outsideSecret, "outside-secret");
        NodeFS.linkSync(outsideSecret, NodePath.join(rootDir, "linked.txt"));

        try {
          yield* provideFsGate(
            Effect.gen(function* () {
              const fsGate = yield* FsGate;
              const host = yield* ProcessHost;

              if (hostPlatform === "win32") {
                const mklink = yield* host.runBuffered({
                  program: "cmd.exe",
                  args: ["/c", "mklink", "/J", NodePath.join(rootDir, "junc"), outsideDir],
                });
                expect(mklink.exitCode).toBe(0);
              } else {
                NodeFS.symlinkSync(outsideDir, NodePath.join(rootDir, "junc"));
              }

              const receipt = yield* fsGate.writeAtomic(
                rootDir,
                "nested/doc.txt",
                "hello-object-gate",
              );
              expect(receipt.preimageObjectId).toBeNull();
              expect(receipt.stagedObjectId.fileId).toBe(receipt.postObjectId.fileId);

              const readRes = yield* fsGate.readBytes(rootDir, "nested/doc.txt");
              expect(readRes.bytes.toString("utf8")).toBe("hello-object-gate");
              expect(readRes.objectId.fileId).toBe(receipt.postObjectId.fileId);

              const movedId = yield* fsGate.renameWithinRoot(
                rootDir,
                "nested/doc.txt",
                "nested/moved.txt",
                false,
              );
              expect(movedId.fileId).toBe(receipt.postObjectId.fileId);
              expect(yield* fsGate.stat(rootDir, "nested/doc.txt")).toBeNull();

              const juncWrite = yield* Effect.exit(
                fsGate.writeAtomic(rootDir, "junc/escape.txt", "blocked"),
              );
              expect(Exit.isFailure(juncWrite)).toBe(true);
              if (Exit.isFailure(juncWrite)) {
                const err = Cause.squash(juncWrite.cause);
                expect(err).toBeInstanceOf(FsGateError);
                if (err instanceof FsGateError) {
                  expect(err.code).toBe("reparse_point_rejected");
                }
              }
              expect(NodeFS.existsSync(NodePath.join(outsideDir, "escape.txt"))).toBe(false);

              const hlRead = yield* Effect.exit(fsGate.readBytes(rootDir, "linked.txt"));
              expect(Exit.isFailure(hlRead)).toBe(true);
              if (Exit.isFailure(hlRead)) {
                const err = Cause.squash(hlRead.cause);
                expect(err).toBeInstanceOf(FsGateError);
                if (err instanceof FsGateError) {
                  expect(err.code).toBe("hardlink_rejected");
                }
              }

              const hlInPlace = yield* Effect.exit(
                fsGate.writeInPlaceChecked(rootDir, "linked.txt", "corrupted"),
              );
              expect(Exit.isFailure(hlInPlace)).toBe(true);
              expect(NodeFS.readFileSync(outsideSecret, "utf8")).toBe("outside-secret");

              const badName = yield* Effect.exit(fsGate.writeAtomic(rootDir, "CON", "x"));
              expect(Exit.isFailure(badName)).toBe(true);
              if (Exit.isFailure(badName)) {
                const err = Cause.squash(badName.cause);
                expect(err).toBeInstanceOf(FsGateError);
                if (err instanceof FsGateError) {
                  expect(err.code).toBe("invalid_name");
                }
              }

              yield* fsGate.deleteFile(rootDir, "nested/moved.txt", movedId);
              expect(yield* fsGate.stat(rootDir, "nested/moved.txt")).toBeNull();
            }),
          );
        } finally {
          NodeFS.rmSync(base, { recursive: true, force: true });
        }
      }),
  );
});
