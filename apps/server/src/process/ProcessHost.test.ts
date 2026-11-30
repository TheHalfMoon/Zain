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

import { ProcessHost, ProcessHostError, type ProcessIdentity } from "./ProcessHost.ts";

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
              Effect.timeoutOption("8 seconds"),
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
});
