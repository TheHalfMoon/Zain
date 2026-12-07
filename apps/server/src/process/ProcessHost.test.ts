import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { describe, expect, it } from "@effect/vitest";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";

import {
  ProcessHost,
  ProcessHostError,
  resolveSafeWindowsCmdExecution,
  spawnContainedNodeLikeProcess,
  type ProcessIdentity,
} from "./ProcessHost.ts";

const debugCorePath = "D:\\zain-build\\cargo-target\\debug\\zain-core.exe";
const hostPlatform = HostProcess.Platform.defaultValue();

const provideProcessHost = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  env: Record<string, string | undefined> = { ZAIN_CORE_PATH: debugCorePath },
) =>
  effect.pipe(
    Effect.provide(ProcessHost.layer),
    Effect.provideService(HostProcess.Environment, env),
    Effect.provideService(HostProcess.Platform, hostPlatform),
  );

describe("process/ProcessHost", () => {
  it.live("PH-05 rejects OS escape channels and flags unknown_escape", () =>
    Effect.gen(function* () {
      if (!NodeFS.existsSync(debugCorePath)) {
        return;
      }
      yield* provideProcessHost(
        Effect.gen(function* () {
          const host = yield* ProcessHost;
          const reason = yield* host.classifyEscapeRisk("wmic.exe", ["process", "call", "create"]);
          expect(reason).toBe("wmi_win32_process_escape");

          const exit = yield* Effect.exit(
            host.spawnContained({
              program: "schtasks.exe",
              args: ["/Create", "/TN", "bad", "/TR", "cmd"],
            }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const err = Cause.squash(exit.cause);
            expect(err).toBeInstanceOf(ProcessHostError);
            if (err instanceof ProcessHostError) {
              expect(err.reason).toBe("escape_channel_rejected");
            }
          }

          const shellWrappedExit = yield* Effect.exit(
            host.spawnContained({
              program: "cmd.exe",
              args: ["/c", "wmic process call create calc"],
            }),
          );
          expect(Exit.isFailure(shellWrappedExit)).toBe(true);
          if (Exit.isFailure(shellWrappedExit)) {
            const err = Cause.squash(shellWrappedExit.cause);
            expect(err).toBeInstanceOf(ProcessHostError);
            if (err instanceof ProcessHostError) {
              expect(err.reason).toBe("escape_channel_rejected");
            }
          }

          const flagged = yield* host.attestQuiescence([], true);
          expect(flagged.status).toBe("unknown_escape");
        }),
      );
    }),
  );

  it.live("runs buffered command and enforces PH-01 abrupt kill + PH-04 PID reuse guard", () =>
    Effect.gen(function* () {
      if (!NodeFS.existsSync(debugCorePath)) {
        return;
      }
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-ph-ts-"));
      try {
        yield* provideProcessHost(
          Effect.gen(function* () {
            const host = yield* ProcessHost;

            const buffered = yield* host.runBuffered({
              program: hostPlatform === "win32" ? "cmd.exe" : "sh",
              args: hostPlatform === "win32" ? ["/C", "echo C25-TS-OK"] : ["-c", "echo C25-TS-OK"],
              cwd: tempDir,
            });
            expect(buffered.exitCode).toBe(0);
            expect(buffered.stdout.toString("utf8")).toContain("C25-TS-OK");

            if (hostPlatform !== "win32") {
              return;
            }

            const grandchildReady = Deferred.makeUnsafe<ProcessIdentity>();
            let outputText = "";
            const script =
              "$p = Start-Process ping.exe -ArgumentList '-n','30','127.0.0.1' -PassThru -NoNewWindow; " +
              "Write-Output ('CHILD=' + $p.Id + ':' + $p.StartTime.ToFileTimeUtc()); " +
              "[Console]::Out.Flush(); Start-Sleep -Seconds 30";
            const proc = yield* host.spawnContained({
              program: "powershell.exe",
              args: ["-NoProfile", "-NonInteractive", "-Command", script],
              cwd: tempDir,
              streamEvents: true,
              onStdout: (chunk) => {
                outputText += chunk.toString("utf8");
                const marker = outputText.split(/\r?\n/).find((line) => line.startsWith("CHILD="));
                if (marker && !Deferred.isDoneUnsafe(grandchildReady)) {
                  const parts = marker.slice("CHILD=".length).trim().split(":");
                  if (parts.length === 2) {
                    Deferred.doneUnsafe(
                      grandchildReady,
                      Exit.succeed({
                        pid: Number(parts[0]),
                        creationTime100ns: parts[1] ?? "0",
                      }),
                    );
                  }
                }
              },
            });

            const grandchild = yield* Deferred.await(grandchildReady).pipe(
              Effect.timeoutOption("15 seconds"),
            );
            expect(grandchild._tag).toBe("Some");
            if (grandchild._tag !== "Some") {
              return;
            }

            const alive = yield* host.attestQuiescence([proc.identity, grandchild.value]);
            expect(alive.status).toBe("running");

            const reused = yield* host.attestQuiescence([
              { pid: proc.identity.pid, creationTime100ns: "1" },
            ]);
            expect(reused.status).toBe("terminated");

            yield* host.killDaemonForTesting;

            const quiesced = yield* host.awaitQuiescence([proc.identity, grandchild.value], {
              timeoutMs: 2_000,
            });
            expect(quiesced.status).toBe("terminated");
          }),
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.live("stop() immediately fails in-flight RPCs without hanging", () =>
    Effect.gen(function* () {
      if (!NodeFS.existsSync(debugCorePath)) {
        return;
      }
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-ph-stop-"));
      const subScope = yield* Scope.make();
      try {
        yield* Effect.gen(function* () {
          const services = yield* Layer.buildWithScope(ProcessHost.layer, subScope).pipe(
            Effect.provideService(HostProcess.Environment, { ZAIN_CORE_PATH: debugCorePath }),
            Effect.provideService(HostProcess.Platform, hostPlatform),
          );
          const host = Context.get(services, ProcessHost);
          const sleeper = yield* host.spawnContained({
            program: hostPlatform === "win32" ? "ping.exe" : "sh",
            args: hostPlatform === "win32" ? ["-n", "30", "127.0.0.1"] : ["-c", "sleep 30"],
            cwd: tempDir,
          });
          const waitFiber = yield* sleeper
            .wait(15_000)
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
          yield* Effect.yieldNow;
          yield* Scope.close(subScope, Exit.void);

          const joined = yield* Fiber.join(waitFiber).pipe(Effect.timeoutOption("3 seconds"));
          expect(joined._tag).toBe("Some");
          if (joined._tag !== "Some") {
            return;
          }
          expect(Exit.isFailure(joined.value)).toBe(true);
          if (Exit.isFailure(joined.value)) {
            const err = Cause.squash(joined.value.cause);
            expect(err).toBeInstanceOf(ProcessHostError);
            if (err instanceof ProcessHostError) {
              expect(err.reason).toBe("ipc_disconnected");
              expect(err.code).toBe("daemon_stopped");
            }
          }
        }).pipe(Effect.ensuring(Scope.close(subScope, Exit.void)));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.live(
    "win32 .cmd/.bat execution preserves spaced args without shell injection and rejects unsafe metacharacters",
    () =>
      Effect.gen(function* () {
        if (hostPlatform !== "win32" || !NodeFS.existsSync(debugCorePath)) {
          return;
        }
        expect(() =>
          resolveSafeWindowsCmdExecution("run.cmd", ["ok%USERPROFILE%"], "win32"),
        ).toThrowError(ProcessHostError);
        try {
          resolveSafeWindowsCmdExecution("run.cmd", ["foo&whoami"], "win32");
          expect.unreachable("expected escape_channel_rejected");
        } catch (err) {
          expect(err).toBeInstanceOf(ProcessHostError);
          if (err instanceof ProcessHostError) {
            expect(err.reason).toBe("escape_channel_rejected");
          }
        }

        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-ph-cmd-"));
        const spacedDir = NodePath.join(tempDir, "spaced dir");
        NodeFS.mkdirSync(spacedDir, { recursive: true });
        const scriptPath = NodePath.join(spacedDir, "echo-args.cmd");
        NodeFS.writeFileSync(
          scriptPath,
          `@echo off\r\n"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
          "utf8",
        );
        try {
          yield* provideProcessHost(
            Effect.gen(function* () {
              const host = yield* ProcessHost;
              const runtime = yield* Effect.context<never>();
              // oxlint-disable-next-line zain/no-manual-effect-runtime-in-tests -- Tests spawnContainedNodeLikeProcess's synchronous callback-style runFork parameter directly.
              const runFork = Effect.runForkWith(runtime);
              const done = Deferred.makeUnsafe<{
                readonly code: number | null;
                readonly out: string;
              }>();
              let out = "";
              const child = spawnContainedNodeLikeProcess({
                processHost: host,
                runFork,
                program: scriptPath,
                args: ["hello & echo INJECTED"],
                cwd: tempDir,
              });
              child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
                out += chunk;
              });
              child.once("close", (code) => {
                if (!Deferred.isDoneUnsafe(done)) {
                  Deferred.doneUnsafe(done, Exit.succeed({ code, out }));
                }
              });
              child.once("error", (err) => {
                if (!Deferred.isDoneUnsafe(done)) {
                  Deferred.doneUnsafe(done, Exit.fail(err));
                }
              });
              const res = yield* Deferred.await(done).pipe(Effect.timeoutOption("10 seconds"));
              expect(res._tag).toBe("Some");
              if (res._tag === "Some") {
                expect(res.value.code).toBe(0);
                expect(JSON.parse(res.value.out.trim())).toEqual(["hello & echo INJECTED"]);
              }

              // Metacharacter rejection via spawnContainedNodeLikeProcess emits error cleanly instead of hanging.
              const errDone = Deferred.makeUnsafe<Error>();
              const badChild = spawnContainedNodeLikeProcess({
                processHost: host,
                runFork,
                program: scriptPath,
                args: [`bad"quote`],
                cwd: tempDir,
              });
              badChild.once("error", (err) => {
                if (!Deferred.isDoneUnsafe(errDone)) {
                  Deferred.doneUnsafe(errDone, Exit.succeed(err));
                }
              });
              const errRes = yield* Deferred.await(errDone).pipe(Effect.timeoutOption("5 seconds"));
              expect(errRes._tag).toBe("Some");
            }),
          );
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.live("O(N) Buffer framing preserves multi-byte UTF-8 payloads over fsGateRead", () =>
    Effect.gen(function* () {
      if (!NodeFS.existsSync(debugCorePath)) {
        return;
      }
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-ph-utf8-"));
      const repeated = `${"こんにちは🚀é".repeat(1024)}\n`;
      const targetPath = NodePath.join(tempDir, "utf8-large.txt");
      NodeFS.writeFileSync(targetPath, repeated, "utf8");
      try {
        yield* provideProcessHost(
          Effect.gen(function* () {
            const host = yield* ProcessHost;
            const resp = yield* host.fsGateRead(tempDir, {
              op: "read",
              path: "utf8-large.txt",
              offset: 0,
              max_bytes: 256 * 1024,
            });
            expect(resp.ok).toBe(true);
            const b64 = typeof resp.data_base64 === "string" ? resp.data_base64 : "";
            const decoded = Buffer.from(b64, "base64").toString("utf8");
            expect(decoded).toBe(repeated);
          }),
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );
});
