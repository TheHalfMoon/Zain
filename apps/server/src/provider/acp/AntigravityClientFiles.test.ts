import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { CoreBridgeSession } from "../../coreBridge/CoreBridgeSession.ts";
import { writeAntigravityClientTextFile } from "./AntigravityClientFiles.ts";

const BUILT_CORE_CANDIDATES = [
  "D:\\zain-build\\cargo-target\\x86_64-pc-windows-msvc\\release\\zain-core.exe",
  "D:\\zain-build\\cargo-target\\debug\\zain-core.exe",
] as const;

describe("AntigravityClientFiles", () => {
  it.live("mediates consecutive writes to the same file without operation conflict", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let corePath: string | null = null;
      for (const candidate of BUILT_CORE_CANDIDATES) {
        if (yield* fs.exists(candidate)) {
          corePath = candidate;
          break;
        }
      }
      if (corePath === null) {
        return;
      }

      const root = yield* fs.makeTempDirectoryScoped({ prefix: "zain-acp-client-files-" });
      const workspace = path.join(root, "workspace");
      const home = path.join(root, "home");
      const target = path.join(workspace, "notes.txt");
      yield* fs.makeDirectory(workspace, { recursive: true });
      yield* fs.makeDirectory(home, { recursive: true });

      const env = {
        ZAIN_CORE_PATH: corePath,
        ZAIN_HOME: path.join(home, ".zain-ide"),
        ZAIN_REQUIRE_CORE_MEDIATION: "1",
      };

      const performWrite = (content: string) =>
        writeAntigravityClientTextFile({
          fileSystem: fs,
          path,
          allowedRoots: [workspace],
          request: {
            sessionId: "session-1",
            path: target,
            content,
          },
        }).pipe(
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(HostProcess.Platform, HostProcess.Platform.defaultValue()),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );

      yield* performWrite("first write\n");
      yield* performWrite("second write\n");

      expect(yield* fs.readFileString(target)).toBe("second write\n");
      const ledger = yield* Effect.promise(async () => {
        const session = new CoreBridgeSession({
          env,
          platform: HostProcess.Platform.defaultValue(),
          dataRoot: path.join(env.ZAIN_HOME, "core-data"),
          timeoutMs: 8_000,
        });
        await session.start();
        try {
          const verification = await session.verifyLedger();
          const exported = await session.exportLedgerJsonl(undefined);
          return { verification, exported };
        } finally {
          await session.stop();
        }
      });
      expect(ledger.verification.valid).toBe(true);
      expect(ledger.verification.eventCount).toBeGreaterThanOrEqual(6);
      const kinds = ledger.exported.jsonl
        .trim()
        .split(/\r?\n/)
        .map((line) => {
          const parsed: unknown = JSON.parse(line);
          return typeof parsed === "object" && parsed !== null && "kind" in parsed
            ? String(parsed.kind)
            : "";
        });
      expect(kinds.filter((kind) => kind === "effect.propose")).toHaveLength(2);
      expect(kinds.filter((kind) => kind === "effect.dispatch")).toHaveLength(2);
      expect(kinds.filter((kind) => kind === "effect.report")).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
