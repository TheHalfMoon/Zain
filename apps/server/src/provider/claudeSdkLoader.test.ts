import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";

import * as ClaudeResetCredits from "./claudeResetCredits.ts";
import {
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./Drivers/ClaudeHome.ts";
import {
  ClaudeAgentSdkNotConfiguredError,
  loadClaudeAgentSdk,
  ZAIN_CLAUDE_SDK_PATH_ENV,
} from "./claudeSdkLoader.ts";

const TEST_OR_FIXTURE_FILE_RE = /\.(?:test|spec|testkit)\.[^./\\]+$/i;
const PRODUCTION_SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|mjs|cjs|js)$/i;

function isNonTestProductionSource(fileName: string): boolean {
  return PRODUCTION_SOURCE_EXT_RE.test(fileName) && !TEST_OR_FIXTURE_FILE_RE.test(fileName);
}

const findCredentialFileReadViolations = Effect.fn("claudeSdkLoader.test.findCredentialViolations")(
  function* (roots: ReadonlyArray<string>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const violations: string[] = [];

    const walk = (dir: string): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
        for (const name of entries) {
          if (name === "node_modules" || name === "dist" || name === "dist-electron") {
            continue;
          }
          const fullPath = path.join(dir, name);
          const stat = yield* fs.stat(fullPath).pipe(Effect.orElseSucceed(() => undefined));
          if (!stat) continue;
          if (stat.type === "Directory") {
            yield* walk(fullPath);
          } else if (isNonTestProductionSource(name)) {
            const content = yield* fs.readFileString(fullPath);
            if (content.includes(".credentials.json")) {
              violations.push(fullPath);
            }
          }
        }
      });

    for (const root of roots) {
      yield* walk(root);
    }
    return violations;
  },
);

function createAuditedFileSystem(inner: FileSystem.FileSystem): {
  readonly fs: FileSystem.FileSystem;
  readonly accessedPaths: ReadonlyArray<string>;
} {
  const accessedPaths: string[] = [];
  const record = (target: string): void => {
    accessedPaths.push(target);
  };
  return {
    accessedPaths,
    fs: {
      ...inner,
      access: (target, options) => {
        record(target);
        return inner.access(target, options);
      },
      exists: (target) => {
        record(target);
        return inner.exists(target);
      },
      open: (target, options) => {
        record(target);
        return inner.open(target, options);
      },
      readFile: (target) => {
        record(target);
        return inner.readFile(target);
      },
      readFileString: (target, encoding) => {
        record(target);
        return inner.readFileString(target, encoding);
      },
      stat: (target) => {
        record(target);
        return inner.stat(target);
      },
    },
  };
}

it.layer(NodeServices.layer)(
  "B-06 / F-06 / T7: external Claude SDK loader and no-read guard",
  (it) => {
    it.effect(
      "fails closed with ClaudeAgentSdkNotConfiguredError when no SDK path is configured",
      () =>
        Effect.gen(function* () {
          const error = yield* Effect.tryPromise(() =>
            loadClaudeAgentSdk({
              ...process.env,
              ZAIN_FORCE_UNCONFIGURED_CLAUDE_SDK: "1",
            }),
          ).pipe(Effect.flip);
          assert.instanceOf(error.cause, ClaudeAgentSdkNotConfiguredError);
          assert.include(String(error.cause), ZAIN_CLAUDE_SDK_PATH_ENV);
        }),
    );

    it.effect("loads user-provided @anthropic-ai/claude-agent-sdk from ZAIN_CLAUDE_SDK_PATH", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "zain-b06-claude-sdk-" });
        const pkgDir = path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk");
        yield* fs.makeDirectory(pkgDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(pkgDir, "package.json"),
          JSON.stringify({
            name: "@anthropic-ai/claude-agent-sdk",
            version: "0.3.284-user-test",
            type: "module",
            main: "./index.mjs",
            exports: "./index.mjs",
          }),
        );
        const entryPath = path.join(pkgDir, "index.mjs");
        yield* fs.writeFileString(
          entryPath,
          [
            "export function query({ prompt }) {",
            "  return { source: 'user-provided-sdk', hasPrompt: Boolean(prompt), initializationResult: async () => ({ commands: [], models: [] }), close: async () => {} };",
            "}",
            "export async function getSessionMessages(sessionId) { return [{ uuid: `msg:${sessionId}` }]; }",
            "export async function forkSession(sessionId) { return { sessionId: `fork:${sessionId}` }; }",
            "export async function getSubagentMessages() { return []; }",
            "export async function resolveSettings() { return { effective: {} }; }",
            "",
          ].join("\n"),
        );

        const loadedFromRoot = yield* Effect.promise(() =>
          loadClaudeAgentSdk({ [ZAIN_CLAUDE_SDK_PATH_ENV]: root }),
        );
        const result = loadedFromRoot.query({ prompt: "hello", options: {} });
        assert.strictEqual(Reflect.get(result, "source"), "user-provided-sdk");
        assert.isTrue(Reflect.get(result, "hasPrompt"));

        const loadedFromPkgDir = yield* Effect.promise(() =>
          loadClaudeAgentSdk({ [ZAIN_CLAUDE_SDK_PATH_ENV]: pkgDir }),
        );
        assert.strictEqual(
          Reflect.get(loadedFromPkgDir.query({ prompt: "pkg", options: {} }), "source"),
          "user-provided-sdk",
        );

        const loadedFromEntry = yield* Effect.promise(() =>
          loadClaudeAgentSdk({ [ZAIN_CLAUDE_SDK_PATH_ENV]: entryPath }),
        );
        const messages = yield* Effect.promise(() => loadedFromEntry.getSessionMessages("sess-1"));
        assert.strictEqual(messages[0]?.uuid, "msg:sess-1");
      }),
    );

    it.effect(
      "T7 / CC-T04: never reads ~/.claude/.credentials.json and mutation controls catch planted reads",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "zain-t7-home-" });
          const claudeDir = path.join(fakeHome, ".claude");
          yield* fs.makeDirectory(claudeDir, { recursive: true });
          const sentinelSecret = "sk-ant-oauth-sentinel-never-read";
          const credentialsPath = path.join(claudeDir, ".credentials.json");
          yield* fs.writeFileString(
            credentialsPath,
            JSON.stringify({ claudeAiOauth: { accessToken: sentinelSecret } }),
          );

          const { fs: auditedFs, accessedPaths } = createAuditedFileSystem(fs);
          const hostEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
          const home = yield* resolveClaudeHomePath({ homePath: "" }, hostEnv).pipe(
            Effect.provideService(HostProcess.HomeDirectory, fakeHome),
            Effect.provideService(FileSystem.FileSystem, auditedFs),
          );
          assert.strictEqual(home, claudeDir);
          const env = yield* makeClaudeEnvironment({ homePath: "" }, hostEnv).pipe(
            Effect.provideService(HostProcess.HomeDirectory, fakeHome),
            Effect.provideService(FileSystem.FileSystem, auditedFs),
          );
          const merged = yield* mergeClaudeProcessEnvironment(
            { homePath: "" },
            undefined,
            hostEnv,
          ).pipe(
            Effect.provideService(HostProcess.HomeDirectory, fakeHome),
            Effect.provideService(HostProcess.Environment, hostEnv),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(FileSystem.FileSystem, auditedFs),
          );
          const credits = yield* ClaudeResetCredits.readClaudeResetCredits(claudeDir, "2.1.0").pipe(
            Effect.provideService(FileSystem.FileSystem, auditedFs),
          );
          const claimResult = yield* ClaudeResetCredits.consumeClaudeResetCredit({
            configDir: claudeDir,
            accountConfigPath: path.join(claudeDir, ".claude.json"),
            version: "2.1.0",
            grantId: "grant_a",
            requestId: "req-1",
          }).pipe(Effect.provideService(FileSystem.FileSystem, auditedFs), Effect.result);

          assert.isUndefined(credits);
          assert.strictEqual(claimResult._tag, "Failure");
          assert.notInclude(JSON.stringify(env), sentinelSecret);
          assert.notInclude(JSON.stringify(merged), sentinelSecret);
          assert.isFalse(
            accessedPaths.some((entry) => entry.endsWith(".credentials.json")),
            "runtime Claude helpers must never access .credentials.json",
          );

          const repoRoot = path.resolve(
            NodeURL.fileURLToPath(new URL("../../../..", import.meta.url)),
          );
          const prodViolations = yield* findCredentialFileReadViolations([
            path.join(repoRoot, "apps/server/src"),
            path.join(repoRoot, "apps/desktop/src"),
            path.join(repoRoot, "apps/web/src"),
            path.join(repoRoot, "packages"),
          ]);
          assert.deepStrictEqual(prodViolations, []);

          // Mutation control 1: static scanner catches a planted non-test .credentials.json read.
          const plantedSrcDir = yield* fs.makeTempDirectoryScoped({ prefix: "zain-t7-mutation-" });
          const plantedFile = path.join(plantedSrcDir, "leak.ts");
          yield* fs.writeFileString(
            plantedFile,
            'export const read = (home: string) => fs.readFileString(path.join(home, ".credentials.json"));\n',
          );
          const mutationHits = yield* findCredentialFileReadViolations([plantedSrcDir]);
          assert.deepStrictEqual(mutationHits, [plantedFile]);

          // Mutation control 2: audited FileSystem detects a direct read of ~/.claude/.credentials.json.
          yield* auditedFs.readFileString(credentialsPath);
          assert.isTrue(accessedPaths.some((entry) => entry.endsWith(".credentials.json")));
        }),
    );
  },
);
