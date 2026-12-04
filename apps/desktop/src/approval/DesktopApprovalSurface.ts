// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import {
  CoreApprovalChallengeBundleSchema,
  CoreApprovalPrepareRequestSchema,
  CoreApprovalSubmitRequestSchema,
  CoreApprovalSubmitResultSchema,
  CoreModeSetRequestSchema,
  CoreModeStatusSchema,
  type CoreApprovalChallengeBundle,
  type CoreApprovalPrepareRequest,
  type CoreApprovalSubmitInput,
  type CoreApprovalSubmitResult,
  type CoreModeSetRequest,
  type CoreModeStatus,
  type DesktopApprovalCeremonyRequest,
  type DesktopApprovalCeremonyResult,
  type WebAuthnAssertionInput,
} from "@thehalfmoon/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import { renderApprovalCeremonyHtml, verifyChallengeDisplayDigest } from "./approvalHtml.ts";

const encodePrepareRequest = Schema.encodeSync(
  Schema.fromJsonString(CoreApprovalPrepareRequestSchema),
);
const decodeChallengeBundle = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoreApprovalChallengeBundleSchema),
);
const encodeSubmitRequest = Schema.encodeSync(
  Schema.fromJsonString(CoreApprovalSubmitRequestSchema),
);
const decodeSubmitResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoreApprovalSubmitResultSchema),
);
const encodeCoreModeSet = Schema.encodeSync(Schema.fromJsonString(CoreModeSetRequestSchema));
const decodeCoreModeStatus = Schema.decodeUnknownSync(Schema.fromJsonString(CoreModeStatusSchema));

const WebAuthnPayloadSchema = Schema.Struct({
  credentialId: Schema.String,
  clientDataJsonB64: Schema.String,
  authenticatorDataB64: Schema.String,
  signatureB64: Schema.String,
  attestationObjectB64: Schema.optionalKey(Schema.String),
  publicKeyCoseB64: Schema.optionalKey(Schema.String),
});

const SurfaceActionSchema = Schema.Struct({
  token: Schema.String,
  action: Schema.Literals(["submit_ceremony", "submit_assertion", "submit_totp", "cancel"]),
  assertion: Schema.optionalKey(WebAuthnPayloadSchema),
  newCredential: Schema.optionalKey(WebAuthnPayloadSchema),
  totpCode: Schema.optionalKey(Schema.String),
  recoveryCode: Schema.optionalKey(Schema.String),
});
const decodeSurfaceAction = Schema.decodeUnknownOption(SurfaceActionSchema);

const ServerErrorEnvelopeSchema = Schema.Struct({
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
    }),
  ),
});
const decodeServerErrorEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(ServerErrorEnvelopeSchema),
);

function formatServerFailure(status: number, bodyText: string): string {
  const parsed = decodeServerErrorEnvelope(bodyText);
  if (parsed._tag === "Some" && parsed.value.error?.message) {
    return `${parsed.value.error.code ?? "server_error"} (${status}): ${parsed.value.error.message}`;
  }
  return `Server HTTP ${status}: ${bodyText || "request failed"}`;
}

async function postAuthedJson(url: string, bearerToken: string, bodyJson: string): Promise<string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (bearerToken.trim().length > 0) {
    headers.authorization = `Bearer ${bearerToken}`;
  }
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: bodyJson,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(formatServerFailure(res.status, text));
  }
  return text;
}

function extractCommonApprovalFields(request: DesktopApprovalCeremonyRequest) {
  return {
    ...(request.projectId !== undefined ? { projectId: request.projectId } : {}),
    ...(request.proposalId !== undefined ? { proposalId: request.proposalId } : {}),
    ...(request.logicalOperationId !== undefined
      ? { logicalOperationId: request.logicalOperationId }
      : {}),
    ...(request.decision !== undefined ? { decision: request.decision } : {}),
    ...(request.scope !== undefined ? { scope: request.scope } : {}),
    ...(request.ttlMs !== undefined ? { ttlMs: request.ttlMs } : {}),
    ...(request.grantTtlMs !== undefined ? { grantTtlMs: request.grantTtlMs } : {}),
    ...(request.targetLevel !== undefined ? { targetLevel: request.targetLevel } : {}),
    ...(request.credentialKind !== undefined ? { credentialKind: request.credentialKind } : {}),
    ...(request.credentialId !== undefined ? { credentialId: request.credentialId } : {}),
    ...(request.label !== undefined ? { label: request.label } : {}),
  };
}

function buildPreparePayload(request: DesktopApprovalCeremonyRequest): CoreApprovalPrepareRequest {
  return {
    opKind: request.opKind,
    ...extractCommonApprovalFields(request),
    ...(request.mode !== undefined ? { mode: request.mode } : {}),
  };
}

function buildSubmitPayload(
  request: DesktopApprovalCeremonyRequest,
  bundle: CoreApprovalChallengeBundle,
  input: {
    readonly assertion?: WebAuthnAssertionInput | undefined;
    readonly newCredential?: WebAuthnAssertionInput | undefined;
    readonly totpCode?: string | undefined;
    readonly recoveryCode?: string | undefined;
  },
): CoreApprovalSubmitInput {
  const submitOp = request.opKind === "approve" ? "resolve" : request.opKind;
  if (submitOp === "core_mode_set") {
    throw new Error("core_mode_set submits to /api/core/mode");
  }
  const enrollNewCred =
    submitOp === "enroll" ? (input.newCredential ?? input.assertion) : input.newCredential;
  return {
    op: submitOp,
    ...extractCommonApprovalFields(request),
    challengeId: bundle.challengeId,
    ...(submitOp !== "enroll" && input.assertion !== undefined
      ? { assertion: input.assertion }
      : {}),
    ...(enrollNewCred !== undefined ? { newCredential: enrollNewCred } : {}),
    ...(input.totpCode !== undefined ? { totpCode: input.totpCode } : {}),
    ...(input.recoveryCode !== undefined ? { recoveryCode: input.recoveryCode } : {}),
  };
}

export interface DesktopApprovalSurfaceShape {
  readonly openCeremony: (
    request: DesktopApprovalCeremonyRequest,
  ) => Effect.Effect<DesktopApprovalCeremonyResult>;
}

export class DesktopApprovalSurface extends Context.Service<
  DesktopApprovalSurface,
  DesktopApprovalSurfaceShape
>()("@thehalfmoon/desktop/approval/DesktopApprovalSurface") {
  static readonly layer = Layer.effect(
    DesktopApprovalSurface,
    Effect.gen(function* () {
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
      const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      const previewPasskeys = yield* PreviewPasskeys.PreviewPasskeys;

      const activeHandlers = new Map<
        number,
        {
          readonly token: string;
          readonly mainFrame: Electron.WebFrameMain;
          readonly handle: (action: typeof SurfaceActionSchema.Type) => Promise<void>;
        }
      >();
      let ipcInstalled = false;

      const ensureSurfaceIpcRegistered = () => {
        if (ipcInstalled) return;
        ipcInstalled = true;
        Electron.ipcMain.handle(
          IpcChannels.CORE_APPROVAL_SURFACE_CHANNEL,
          async (event, rawPayload) => {
            const parsed = decodeSurfaceAction(rawPayload);
            if (parsed._tag === "None") {
              throw new Error("Malformed Core approval surface payload");
            }
            const entry = activeHandlers.get(event.sender.id);
            if (
              !entry ||
              entry.token !== parsed.value.token ||
              event.senderFrame === null ||
              event.senderFrame !== entry.mainFrame
            ) {
              throw new Error(
                "Unauthorized Core approval surface sender, frame, or token mismatch",
              );
            }
            await entry.handle(parsed.value);
          },
        );
      };

      const openCeremony: DesktopApprovalSurfaceShape["openCeremony"] = Effect.fn(
        "DesktopApprovalSurface.openCeremony",
      )(function* (request: DesktopApprovalCeremonyRequest) {
        if (request.targetLevel === "A1") {
          return {
            cancelled: true,
            error:
              "Level A1 native Core helper (zain-approve.core) is not supported in the Electron localhost ceremony surface; select Level A2",
          };
        }

        const exposedConfig = yield* serverExposure.backendConfig;
        const parsedServerUrl = exposedConfig.httpBaseUrl;
        if (parsedServerUrl.protocol !== "http:" && parsedServerUrl.protocol !== "https:") {
          return {
            cancelled: true,
            error: `Unsupported server protocol: ${parsedServerUrl.protocol}`,
          };
        }
        const baseHref = parsedServerUrl.href.replace(/\/$/, "");
        const token = yield* localAuth.getBearerToken.pipe(Effect.orElseSucceed(() => ""));

        return yield* Effect.tryPromise({
          try: async (): Promise<DesktopApprovalCeremonyResult> => {
            const bundleJson = await postAuthedJson(
              `${baseHref}/api/core/approval/prepare`,
              token,
              encodePrepareRequest(buildPreparePayload(request)),
            );
            const bundle = decodeChallengeBundle(bundleJson);

            const digestCheck = verifyChallengeDisplayDigest(
              bundle.displayText,
              bundle.displayTextDigest,
            );
            if (!digestCheck.ok) {
              return {
                cancelled: true,
                error: `Core approval challenge verification refused (APR-01): ${digestCheck.reason}`,
              };
            }
            if (bundle.rpId === "zain-approve.core") {
              return {
                cancelled: true,
                error:
                  "Level A1 native Core helper (zain-approve.core) is not supported in the Electron localhost ceremony surface; switch or recover to Level A2",
              };
            }

            const ceremonyToken = NodeCrypto.randomBytes(16).toString("hex");
            const cspNonce = NodeCrypto.randomBytes(16).toString("base64url");
            const html = renderApprovalCeremonyHtml({
              bundle,
              surfaceToken: ceremonyToken,
              opKind: request.opKind,
              nonce: cspNonce,
              credentialKind: request.credentialKind,
              targetLevel: request.targetLevel,
            });

            ensureSurfaceIpcRegistered();

            let boundPort = 0;
            const httpServer = NodeHttp.createServer((req, res) => {
              const hostHeader = (req.headers.host ?? "").toLowerCase();
              const expectedLocalhost = `localhost:${boundPort}`;
              const expectedLoopback = `127.0.0.1:${boundPort}`;
              if (
                boundPort <= 0 ||
                (hostHeader !== expectedLocalhost && hostHeader !== expectedLoopback)
              ) {
                res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
                res.end("Forbidden");
                return;
              }
              if (req.method === "GET" && req.url === `/ceremony/${ceremonyToken}`) {
                res.writeHead(200, {
                  "content-type": "text/html; charset=utf-8",
                  "cache-control": "no-store",
                  "x-content-type-options": "nosniff",
                  "x-frame-options": "DENY",
                });
                res.end(html);
                return;
              }
              res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
              res.end("Not Found");
            });

            await new Promise<void>((resolve, reject) => {
              httpServer.once("error", reject);
              httpServer.listen(0, "127.0.0.1", () => {
                httpServer.removeListener("error", reject);
                resolve();
              });
            });

            const address = httpServer.address();
            if (!address || typeof address === "string") {
              httpServer.close();
              return {
                cancelled: true,
                error: "Failed to bind local Core approval ceremony port",
              };
            }
            boundPort = address.port;
            const ceremonyUrl = `http://localhost:${address.port}/ceremony/${ceremonyToken}`;
            const ceremonyPartition = `temp-core-approval-${ceremonyToken}`;
            const ceremonySession = Electron.session.fromPartition(ceremonyPartition);
            previewPasskeys.installSessionHandlers(ceremonySession);

            const preloadPath = environment.path.join(environment.dirname, "approval-preload.cjs");
            const win = new Electron.BrowserWindow({
              width: 680,
              height: 540,
              resizable: false,
              minimizable: false,
              maximizable: false,
              fullscreenable: false,
              alwaysOnTop: true,
              title: "Zain Trusted Core Approval",
              webPreferences: {
                preload: preloadPath,
                session: ceremonySession,
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
                webSecurity: true,
                allowRunningInsecureContent: false,
                devTools: false,
              },
            });

            win.setMenuBarVisibility(false);
            win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
            win.webContents.on("will-navigate", (event, targetUrl) => {
              if (targetUrl !== ceremonyUrl) {
                event.preventDefault();
              }
            });
            win.webContents.on("will-redirect", (event) => {
              event.preventDefault();
            });

            const webContentsId = win.webContents.id;

            try {
              return await new Promise<DesktopApprovalCeremonyResult>((resolve) => {
                let settled = false;
                const settle = (result: DesktopApprovalCeremonyResult) => {
                  if (settled) return;
                  settled = true;
                  activeHandlers.delete(webContentsId);
                  resolve(result);
                  if (!win.isDestroyed()) {
                    win.close();
                  }
                };

                activeHandlers.set(webContentsId, {
                  token: ceremonyToken,
                  mainFrame: win.webContents.mainFrame,
                  handle: async (action) => {
                    if (action.action === "cancel") {
                      settle({ cancelled: true });
                      return;
                    }
                    try {
                      if (request.opKind === "core_mode_set") {
                        if (!action.assertion) {
                          settle({
                            cancelled: true,
                            error: "WebAuthn assertion is required for core.mode change",
                          });
                          return;
                        }
                        const modeReq: CoreModeSetRequest = {
                          mode: request.mode ?? "OBSERVE",
                          challengeId: bundle.challengeId,
                          assertion: action.assertion,
                        };
                        const modeJson = await postAuthedJson(
                          `${baseHref}/api/core/mode`,
                          token,
                          encodeCoreModeSet(modeReq),
                        );
                        const coreMode: CoreModeStatus = decodeCoreModeStatus(modeJson);
                        settle({ cancelled: false, coreMode });
                        return;
                      }

                      const submitReq = buildSubmitPayload(request, bundle, {
                        ...(action.assertion !== undefined ? { assertion: action.assertion } : {}),
                        ...(action.newCredential !== undefined
                          ? { newCredential: action.newCredential }
                          : {}),
                        ...(action.totpCode !== undefined ? { totpCode: action.totpCode } : {}),
                        ...(action.recoveryCode !== undefined
                          ? { recoveryCode: action.recoveryCode }
                          : {}),
                      });
                      const submitJson = await postAuthedJson(
                        `${baseHref}/api/core/approval/submit`,
                        token,
                        encodeSubmitRequest(submitReq),
                      );
                      const status: CoreApprovalSubmitResult = decodeSubmitResult(submitJson);
                      settle({ cancelled: false, status });
                    } catch (err) {
                      settle({
                        cancelled: true,
                        error: err instanceof Error ? err.message : String(err),
                      });
                    }
                  },
                });

                win.once("closed", () => {
                  settle({ cancelled: true });
                });

                void win.loadURL(ceremonyUrl).catch((err) => {
                  settle({
                    cancelled: true,
                    error: err instanceof Error ? err.message : String(err),
                  });
                });
              });
            } finally {
              activeHandlers.delete(webContentsId);
              httpServer.close();
              void ceremonySession.clearStorageData().catch(() => undefined);
            }
          },
          catch: (cause): DesktopApprovalCeremonyResult => ({
            cancelled: true,
            error: cause instanceof Error ? cause.message : String(cause),
          }),
        }).pipe(Effect.catch((result) => Effect.succeed(result)));
      });

      return DesktopApprovalSurface.of({
        openCeremony,
      });
    }),
  );
}
