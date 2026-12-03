// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  APPROVAL_CLAIM_TEMPLATES,
  CoreApprovalChallengeBundleSchema,
  CoreApprovalSubmitResultSchema,
  type CoreApprovalChallengeBundle,
} from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { beforeEach, vi } from "vite-plus/test";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import { DesktopApprovalSurface } from "./DesktopApprovalSurface.ts";
import {
  renderApprovalCeremonyHtml,
  resolveClaimTemplateForBundle,
  sha256HexUtf8,
  verifyChallengeDisplayDigest,
} from "./approvalHtml.ts";

const {
  ipcHandlers,
  createdWindows,
  installSessionHandlersSpy,
  clearStorageDataSpy,
  resetMockElectron,
} = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
  const createdWindows: Array<{
    readonly options: Record<string, unknown>;
    readonly webContentsId: number;
    readonly mainFrame: Record<string, unknown>;
    readonly listeners: Map<string, Array<(...args: Array<unknown>) => void>>;
    readonly windowOpenHandlers: Array<(details: { url: string }) => { action: string }>;
    readonly loadURL: ReturnType<typeof vi.fn>;
    readonly close: ReturnType<typeof vi.fn>;
  }> = [];
  const installSessionHandlersSpy = vi.fn();
  const clearStorageDataSpy = vi.fn(async () => undefined);

  return {
    ipcHandlers,
    createdWindows,
    installSessionHandlersSpy,
    clearStorageDataSpy,
    resetMockElectron: () => {
      ipcHandlers.clear();
      createdWindows.length = 0;
      installSessionHandlersSpy.mockClear();
      clearStorageDataSpy.mockClear();
    },
  };
});

vi.mock("electron", () => {
  class MockBrowserWindow {
    readonly webContents: {
      readonly id: number;
      readonly mainFrame: Record<string, unknown>;
      readonly setWindowOpenHandler: (fn: (details: { url: string }) => { action: string }) => void;
      readonly on: (event: string, fn: (...args: Array<unknown>) => void) => void;
    };
    private readonly winListeners = new Map<string, Array<(...args: Array<unknown>) => void>>();
    private destroyed = false;
    readonly loadURLMock = vi.fn(async (_url: string) => undefined);
    readonly closeMock = vi.fn(() => {
      this.destroyed = true;
      for (const fn of this.winListeners.get("closed") ?? []) fn();
    });

    constructor(options: Record<string, unknown>) {
      const listeners = new Map<string, Array<(...args: Array<unknown>) => void>>();
      const windowOpenHandlers: Array<(details: { url: string }) => { action: string }> = [];
      const mainFrame = { routingId: 1 };
      const webContentsId = 100 + createdWindows.length + 1;
      this.webContents = {
        id: webContentsId,
        mainFrame,
        setWindowOpenHandler: (fn) => {
          windowOpenHandlers.push(fn);
        },
        on: (event, fn) => {
          const existing = listeners.get(event) ?? [];
          existing.push(fn);
          listeners.set(event, existing);
        },
      };
      createdWindows.push({
        options,
        webContentsId,
        mainFrame,
        listeners,
        windowOpenHandlers,
        loadURL: this.loadURLMock,
        close: this.closeMock,
      });
    }

    setMenuBarVisibility() {}
    isDestroyed() {
      return this.destroyed;
    }
    once(event: string, fn: (...args: Array<unknown>) => void) {
      const existing = this.winListeners.get(event) ?? [];
      existing.push(fn);
      this.winListeners.set(event, existing);
    }
    loadURL(url: string) {
      return this.loadURLMock(url);
    }
    close() {
      this.closeMock();
    }
  }

  return {
    ipcMain: {
      handle: vi.fn(
        (channel: string, handler: (event: unknown, payload: unknown) => Promise<unknown>) => {
          ipcHandlers.set(channel, handler);
        },
      ),
    },
    session: {
      fromPartition: vi.fn(() => ({
        clearStorageData: clearStorageDataSpy,
      })),
    },
    BrowserWindow: MockBrowserWindow,
  };
});

beforeEach(() => {
  resetMockElectron();
});

const encodeBundleJson = Schema.encodeSync(
  Schema.fromJsonString(CoreApprovalChallengeBundleSchema),
);
const encodeSubmitResultJson = Schema.encodeSync(
  Schema.fromJsonString(CoreApprovalSubmitResultSchema),
);
const decodeJsonRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function makeBundle(
  overrides: Partial<CoreApprovalChallengeBundle> = {},
): CoreApprovalChallengeBundle {
  const displayText =
    overrides.displayText ??
    "ZAIN CORE APPROVAL REQUEST\nProposal ID: nonallow-7\nExact Target: echo hi";
  return {
    op: "prepare",
    enrolled: true,
    activeLevel: "A2",
    claimTemplate: APPROVAL_CLAIM_TEMPLATES.A2,
    challengeId: "chal-1",
    challengeBase64url: "AAECAwQFBgcICQoLDA0ODw",
    rpId: "localhost",
    displayText,
    displayTextDigest: sha256HexUtf8(displayText),
    expiresAtMs: 9_999_999_999_999,
    fencingEpoch: 1,
    approvalLevel: "A2",
    ...overrides,
  };
}

describe("DesktopApprovalSurface HTML & APR-01 digest binding", () => {
  it("verifies canonical Core display_text_digest and fails closed on tampered copy (APR-01 + mutation control)", () => {
    const bundle = makeBundle();
    expect(verifyChallengeDisplayDigest(bundle.displayText, bundle.displayTextDigest)).toEqual({
      ok: true,
    });

    const tampered = verifyChallengeDisplayDigest(
      `${bundle.displayText}\n(Injected host text)`,
      bundle.displayTextDigest,
    );
    expect(tampered.ok).toBe(false);

    // Mutation control: disabling the digest guard allows the tampered text through.
    expect(
      verifyChallengeDisplayDigest(`${bundle.displayText}\n(Injected)`, bundle.displayTextDigest, {
        skipDigestCheck: true,
      }),
    ).toEqual({ ok: true });
  });

  it("renders A2 WebAuthn and A3 TOTP with verbatim §17.4.5 claims, CSP nonce, and HTML escaping", () => {
    const a2Html = renderApprovalCeremonyHtml({
      bundle: makeBundle({
        displayText: "Target: <script>alert(1)</script> & /tmp/test",
        downgradedFrom: "A1",
        recoveryBannerUntilMs: 1234567890,
      }),
      surfaceToken: "tok-a2",
      opKind: "approve",
      nonce: "nonce-123",
    });
    expect(a2Html).toContain("Content-Security-Policy");
    expect(a2Html).toContain("script-src 'nonce-nonce-123'");
    expect(a2Html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; /tmp/test");
    expect(a2Html).not.toContain("<script>alert(1)</script>");
    expect(a2Html).toContain(APPROVAL_CLAIM_TEMPLATES.A2);
    expect(a2Html).toContain("downgraded from A1 to A2");
    expect(a2Html).toContain("Recovery code reset active");
    expect(a2Html).toContain('id="submit-webauthn-btn"');

    const a3Bundle = makeBundle({
      activeLevel: "A3",
      approvalLevel: "A3",
      rpId: "totp.zain.local",
      // Attempted stronger claim on A3 must be neutralized (`CLM-02`, `APR-08`).
      claimTemplate: APPROVAL_CLAIM_TEMPLATES.A1,
    });
    expect(resolveClaimTemplateForBundle(a3Bundle)).toBe(APPROVAL_CLAIM_TEMPLATES.A3);

    const a3Html = renderApprovalCeremonyHtml({
      bundle: a3Bundle,
      surfaceToken: "tok-a3",
      opKind: "approve",
      nonce: "nonce-456",
    });
    expect(a3Html).toContain(APPROVAL_CLAIM_TEMPLATES.A3);
    expect(a3Html).not.toContain("Approved with your device authenticator");
    expect(a3Html).toContain('id="submit-totp-btn"');
    expect(a3Html).not.toContain('id="submit-webauthn-btn"');
    expect(a3Html).toContain('role="status" aria-live="polite"');
    expect(a3Html).toContain('ev.key === "Escape"');
    expect(a3Html).toContain('ev.key === "Enter"');
  });

  it("escapes JS string literals safely and renders credential_add/replace/recover ceremony modes (P1-2)", () => {
    const html = renderApprovalCeremonyHtml({
      bundle: makeBundle({
        op: "prepare",
        challengeBase64url: 'bad\\quote"</script><script>alert(1)',
        rpId: "localhost\\",
      }),
      surfaceToken: 'tok\\"\n<script>',
      opKind: "credential_add",
      credentialKind: "webauthn",
      targetLevel: "A2",
      nonce: "nonce-js",
    });
    expect(html).toContain('const ceremonyMode = "webauthn_assert_and_register";');
    expect(html).toContain('const token = "tok\\\\\\"\\n\\u003cscript\\u003e";');
    expect(html).toContain("Verify Current Key &amp; Register New Key");
    expect(html).not.toContain("</script><script>alert(1)");

    const addTotpHtml = renderApprovalCeremonyHtml({
      bundle: makeBundle({ op: "prepare", rpId: "localhost" }),
      surfaceToken: "tok-totp-add",
      opKind: "credential_add",
      credentialKind: "totp",
      nonce: "nonce-totp",
    });
    expect(addTotpHtml).toContain('const ceremonyMode = "webauthn_assert";');
    expect(addTotpHtml).toContain("Verify with Device Passkey");

    const recoverHtml = renderApprovalCeremonyHtml({
      bundle: makeBundle({ op: "prepare", rpId: "localhost" }),
      surfaceToken: "tok-rec",
      opKind: "recover",
      targetLevel: "A2",
      nonce: "nonce-rec",
    });
    expect(recoverHtml).toContain('const ceremonyMode = "recover_register";');
    expect(recoverHtml).toContain('id="recovery-code-input"');
  });
});

function makeSurfaceTestLayer(serverPort: number, bearerToken: string) {
  const envLayer = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: "/repo/.tmp-home",
    platform: "win32",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/repo/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ ZAIN_PORT: String(serverPort), ZAIN_MODE: "desktop" }),
      ),
    ),
  );
  const exposureLayer = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
    getState: Effect.die("unused"),
    backendConfig: Effect.succeed({
      port: serverPort,
      bindHost: "127.0.0.1",
      httpBaseUrl: new URL(`http://127.0.0.1:${serverPort}`),
      tailscaleServeEnabled: false,
      tailscaleServePort: 8443,
    }),
    configureFromSettings: () => Effect.die("unused"),
    setMode: () => Effect.die("unused"),
    setTailscaleServeEnabled: () => Effect.die("unused"),
    getAdvertisedEndpoints: Effect.succeed([]),
  });
  const localAuthLayer = Layer.succeed(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
    getBearerToken: Effect.succeed(bearerToken),
  });
  const passkeysLayer = Layer.mock(PreviewPasskeys.PreviewPasskeys, {
    installSessionHandlers: installSessionHandlersSpy,
  });

  return DesktopApprovalSurface.layer.pipe(
    Layer.provide(Layer.mergeAll(envLayer, exposureLayer, localAuthLayer, passkeysLayer)),
  );
}

describe("DesktopApprovalSurface runtime isolation, Host/IPC guards, and dual ceremonies", () => {
  it.effect(
    "enforces BrowserWindow isolation, Host header 403, navigation locks, senderFrame IPC check, dual credential_add(webauthn), and fail-closed A1/APR-01",
    () =>
      Effect.gen(function* () {
        const receivedRequests: Array<{
          readonly url: string;
          readonly auth: string | undefined;
          readonly body: Record<string, unknown>;
        }> = [];
        let bundleOverride: CoreApprovalChallengeBundle | null = null;

        const serverHandle = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
                (resolve, reject) => {
                  const server = NodeHttp.createServer((req, res) => {
                    const chunks: Array<Buffer> = [];
                    req.on("data", (c: Buffer) => chunks.push(c));
                    req.on("end", () => {
                      const raw = Buffer.concat(chunks).toString("utf8");
                      const parsed = raw.length > 0 ? decodeJsonRecord(raw) : {};
                      receivedRequests.push({
                        url: req.url ?? "",
                        auth: req.headers.authorization,
                        body: parsed,
                      });
                      if (req.url === "/api/core/approval/prepare") {
                        const opKind =
                          typeof parsed.opKind === "string" ? parsed.opKind : "approve";
                        const bundle =
                          bundleOverride ??
                          makeBundle({
                            op: "prepare",
                            challengeId: `chal-${opKind}`,
                            rpId: parsed.targetLevel === "A1" ? "zain-approve.core" : "localhost",
                          });
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(encodeBundleJson(bundle));
                        return;
                      }
                      if (req.url === "/api/core/approval/submit") {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(
                          encodeSubmitResultJson({
                            op: typeof parsed.op === "string" ? parsed.op : "resolve",
                            enrolled: true,
                            activeLevel: "A2",
                            claimTemplate: APPROVAL_CLAIM_TEMPLATES.A2,
                            credentials: [],
                            credentialId: "cred-created-2",
                          }),
                        );
                        return;
                      }
                      res.writeHead(404);
                      res.end();
                    });
                  });
                  server.once("error", reject);
                  server.listen(0, "127.0.0.1", () => {
                    const addr = server.address();
                    if (!addr || typeof addr === "string") {
                      reject(new Error("expected bound port"));
                      return;
                    }
                    resolve({ server, port: addr.port });
                  });
                },
              ),
          ),
          ({ server }) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  server.close(() => resolve());
                }),
            ),
        );

        const surfaceLayer = makeSurfaceTestLayer(serverHandle.port, "desktop-bearer-only-token");

        // 1. P1-1 & A1 fail-closed BEFORE launching BrowserWindow.
        const a1Rejected = yield* Effect.gen(function* () {
          const surface = yield* DesktopApprovalSurface;
          return yield* surface.openCeremony({
            opKind: "enroll",
            targetLevel: "A1",
          });
        }).pipe(Effect.provide(surfaceLayer));
        assert.equal(a1Rejected.cancelled, true);
        assert.include(a1Rejected.error ?? "", "zain-approve.core");
        assert.equal(createdWindows.length, 0);

        // 2. APR-01 tampered displayTextDigest fails BEFORE opening BrowserWindow.
        bundleOverride = {
          ...makeBundle(),
          displayTextDigest: "0".repeat(64),
        };
        const digestRejected = yield* Effect.gen(function* () {
          const surface = yield* DesktopApprovalSurface;
          return yield* surface.openCeremony({
            opKind: "approve",
            proposalId: "nonallow-7",
          });
        }).pipe(Effect.provide(surfaceLayer));
        assert.equal(digestRejected.cancelled, true);
        assert.include(digestRejected.error ?? "", "APR-01");
        assert.equal(createdWindows.length, 0);
        bundleOverride = null;

        // 3. credential_add(webauthn) exercises BrowserWindow isolation, Host header 403, navigation
        // locks, senderFrame IPC check, storage clear, and submits BOTH assertion + newCredential!
        const webResult = yield* Effect.gen(function* () {
          const surface = yield* DesktopApprovalSurface;
          const fiber = yield* surface
            .openCeremony({
              opKind: "credential_add",
              credentialKind: "webauthn",
              targetLevel: "A2",
              label: "Second Key",
            })
            .pipe(Effect.forkChild({ startImmediately: true }));

          const pollForWindow = Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                let attempts = 0;
                const check = () => {
                  if (
                    createdWindows.length > 0 &&
                    createdWindows[0]!.loadURL.mock.calls.length > 0
                  ) {
                    resolve();
                    return;
                  }
                  attempts += 1;
                  if (attempts > 100) {
                    reject(new Error("timed out waiting for ceremony BrowserWindow"));
                    return;
                  }
                  setTimeout(check, 10);
                };
                check();
              }),
          );
          yield* pollForWindow;

          const win = createdWindows[0]!;
          const webPrefs = win.options.webPreferences as Record<string, unknown>;
          assert.equal(webPrefs.sandbox, true);
          assert.equal(webPrefs.contextIsolation, true);
          assert.equal(webPrefs.nodeIntegration, false);
          assert.equal(webPrefs.webSecurity, true);
          assert.equal(webPrefs.allowRunningInsecureContent, false);
          assert.equal(webPrefs.devTools, false);
          assert.include(String(webPrefs.preload), "approval-preload.cjs");
          assert.equal(installSessionHandlersSpy.mock.calls.length, 1);

          // Check window-open, will-navigate, and will-redirect locks.
          assert.deepEqual(win.windowOpenHandlers[0]!({ url: "https://evil.example" }), {
            action: "deny",
          });
          let navBlocked = false;
          for (const fn of win.listeners.get("will-navigate") ?? []) {
            fn(
              {
                preventDefault: () => {
                  navBlocked = true;
                },
              },
              "https://evil.example",
            );
          }
          assert.equal(navBlocked, true);
          let redirBlocked = false;
          for (const fn of win.listeners.get("will-redirect") ?? []) {
            fn({
              preventDefault: () => {
                redirBlocked = true;
              },
            });
          }
          assert.equal(redirBlocked, true);

          const ceremonyUrl = String(win.loadURL.mock.calls[0]![0]);
          const parsedCeremony = new URL(ceremonyUrl);
          const ceremonyToken = parsedCeremony.pathname.split("/").pop()!;

          // Verify loopback server rejects wrong Host with 403 and accepts localhost:<port> with 200.
          const checks = yield* Effect.promise(async () => {
            const badHostStatus = await new Promise<number>((resolve, reject) => {
              const req = NodeHttp.request(
                {
                  host: "127.0.0.1",
                  port: Number(parsedCeremony.port),
                  path: parsedCeremony.pathname,
                  headers: { host: "evil.example:1234" },
                },
                (res) => resolve(res.statusCode ?? 0),
              );
              req.on("error", reject);
              req.end();
            });
            const goodHostRes = await fetch(ceremonyUrl);
            const htmlBody = await goodHostRes.text();

            const handler = ipcHandlers.get(IpcChannels.CORE_APPROVAL_SURFACE_CHANNEL)!;
            let frameRejected = false;
            try {
              await handler(
                { sender: { id: win.webContentsId }, senderFrame: { routingId: 999 } },
                { token: ceremonyToken, action: "cancel" },
              );
            } catch {
              frameRejected = true;
            }
            let tokenRejected = false;
            try {
              await handler(
                { sender: { id: win.webContentsId }, senderFrame: win.mainFrame },
                { token: "wrong-token", action: "cancel" },
              );
            } catch {
              tokenRejected = true;
            }

            await handler(
              { sender: { id: win.webContentsId }, senderFrame: win.mainFrame },
              {
                token: ceremonyToken,
                action: "submit_ceremony",
                assertion: {
                  credentialId: "cred-existing-1",
                  clientDataJsonB64: "cd-get",
                  authenticatorDataB64: "ad-get",
                  signatureB64: "sig-get",
                },
                newCredential: {
                  credentialId: "cred-new-2",
                  clientDataJsonB64: "cd-create",
                  authenticatorDataB64: "ad-create",
                  signatureB64: "",
                  attestationObjectB64: "att-create",
                },
              },
            );
            return {
              badHostStatus,
              goodStatus: goodHostRes.status,
              htmlBody,
              frameRejected,
              tokenRejected,
            };
          });

          assert.equal(checks.badHostStatus, 403);
          assert.equal(checks.goodStatus, 200);
          assert.include(checks.htmlBody, "Content-Security-Policy");
          assert.equal(checks.frameRejected, true);
          assert.equal(checks.tokenRejected, true);

          return yield* Fiber.await(fiber).pipe(
            Effect.flatMap((exit) =>
              exit._tag === "Success" ? Effect.succeed(exit.value) : Effect.fail(exit.cause),
            ),
          );
        }).pipe(Effect.provide(surfaceLayer));

        assert.equal(webResult.cancelled, false);
        assert.equal(webResult.status?.op, "credential_add");
        assert.equal(clearStorageDataSpy.mock.calls.length, 1);

        const lastSubmit = receivedRequests.findLast((r) => r.url === "/api/core/approval/submit")!;
        assert.equal(lastSubmit.auth, "Bearer desktop-bearer-only-token");
        assert.equal(lastSubmit.body.op, "credential_add");
        assert.equal(lastSubmit.body.credentialKind, "webauthn");
        expect(lastSubmit.body.assertion).toMatchObject({ credentialId: "cred-existing-1" });
        expect(lastSubmit.body.newCredential).toMatchObject({ credentialId: "cred-new-2" });

        // 4. credential_add(totp) submits assertion-only (NO newCredential).
        const totpResult = yield* Effect.gen(function* () {
          const surface = yield* DesktopApprovalSurface;
          const fiber = yield* surface
            .openCeremony({
              opKind: "credential_add",
              credentialKind: "totp",
              label: "Phone TOTP",
            })
            .pipe(Effect.forkChild({ startImmediately: true }));

          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                let attempts = 0;
                const check = () => {
                  if (
                    createdWindows.length >= 2 &&
                    createdWindows[1]!.loadURL.mock.calls.length > 0
                  ) {
                    resolve();
                    return;
                  }
                  attempts += 1;
                  if (attempts > 100) {
                    reject(new Error("timed out waiting for TOTP add ceremony BrowserWindow"));
                    return;
                  }
                  setTimeout(check, 10);
                };
                check();
              }),
          );
          const win = createdWindows[1]!;
          const ceremonyToken = new URL(String(win.loadURL.mock.calls[0]![0])).pathname
            .split("/")
            .pop()!;
          yield* Effect.promise(async () => {
            const handler = ipcHandlers.get(IpcChannels.CORE_APPROVAL_SURFACE_CHANNEL)!;
            await handler(
              { sender: { id: win.webContentsId }, senderFrame: win.mainFrame },
              {
                token: ceremonyToken,
                action: "submit_ceremony",
                assertion: {
                  credentialId: "cred-existing-1",
                  clientDataJsonB64: "cd-totp",
                  authenticatorDataB64: "ad-totp",
                  signatureB64: "sig-totp",
                },
              },
            );
          });
          return yield* Fiber.await(fiber).pipe(
            Effect.flatMap((exit) =>
              exit._tag === "Success" ? Effect.succeed(exit.value) : Effect.fail(exit.cause),
            ),
          );
        }).pipe(Effect.provide(surfaceLayer));

        assert.equal(totpResult.cancelled, false);
        const totpSubmit = receivedRequests.findLast((r) => r.url === "/api/core/approval/submit")!;
        assert.equal(totpSubmit.body.credentialKind, "totp");
        expect(totpSubmit.body.assertion).toMatchObject({ credentialId: "cred-existing-1" });
        expect(totpSubmit.body.newCredential).toBeUndefined();
      }),
  );
});
