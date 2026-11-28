import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";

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

function containsCredentialFileReadReference(source: string): boolean {
  return source.includes(".credentials.json");
}

it.layer(NodeServices.layer)(
  "B-06 / F-06 / T7: external Claude SDK loader and no-read guard",
  (it) => {
    it.effect(
      "fails closed with ClaudeAgentSdkNotConfiguredError when no SDK path is configured",
      () =>
        Effect.gen(function* () {
          const error = yield* Effect.tryPromise(() =>
            loadClaudeAgentSdk({ ZAIN_FORCE_UNCONFIGURED_CLAUDE_SDK: "1" }),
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

        const loadedFromEntry = yield* Effect.promise(() =>
          loadClaudeAgentSdk({ [ZAIN_CLAUDE_SDK_PATH_ENV]: entryPath }),
        );
        const messages = yield* Effect.promise(() => loadedFromEntry.getSessionMessages("sess-1"));
        assert.strictEqual(messages[0]?.uuid, "msg:sess-1");
      }),
    );

    it.effect(
      "T7 / CC-T04: never reads ~/.claude/.credentials.json and mutation control fails on planted read",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "zain-t7-home-" });
          const claudeDir = path.join(fakeHome, ".claude");
          yield* fs.makeDirectory(claudeDir, { recursive: true });
          const sentinelSecret = "sk-ant-oauth-sentinel-never-read";
          yield* fs.writeFileString(
            path.join(claudeDir, ".credentials.json"),
            JSON.stringify({ claudeAiOauth: { accessToken: sentinelSecret } }),
          );

          const hostEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
          const home = yield* resolveClaudeHomePath({ homePath: "" }, hostEnv).pipe(
            Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          );
          assert.strictEqual(home, claudeDir);
          const env = yield* makeClaudeEnvironment({ homePath: "" }, hostEnv).pipe(
            Effect.provideService(HostProcess.HomeDirectory, fakeHome),
          );
          const merged = yield* mergeClaudeProcessEnvironment(
            { homePath: "" },
            undefined,
            hostEnv,
          ).pipe(
            Effect.provideService(HostProcess.HomeDirectory, fakeHome),
            Effect.provideService(HostProcess.Environment, hostEnv),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          assert.notInclude(JSON.stringify(env), sentinelSecret);
          assert.notInclude(JSON.stringify(merged), sentinelSecret);

          const serverSrc = path.resolve(NodeURL.fileURLToPath(new URL("..", import.meta.url)));
          const checkedFiles = [
            path.join(serverSrc, "provider", "claudeSdkLoader.ts"),
            path.join(serverSrc, "provider", "ClaudeProvider.ts"),
            path.join(serverSrc, "provider", "Drivers", "ClaudeHome.ts"),
            path.join(serverSrc, "provider", "Drivers", "ClaudeSkills.ts"),
            path.join(serverSrc, "provider", "Drivers", "ClaudeExecutable.ts"),
            path.join(serverSrc, "provider", "Drivers", "claudeUsage.ts"),
          ];
          for (const file of checkedFiles) {
            const content = yield* fs.readFileString(file);
            assert.isFalse(
              containsCredentialFileReadReference(content),
              `${file} must never reference .credentials.json`,
            );
          }

          // Mutation control: injected credential read reference triggers detection.
          assert.isTrue(
            containsCredentialFileReadReference(
              'fs.readFileString(path.join(home, ".credentials.json"))',
            ),
          );
        }),
    );
  },
);
