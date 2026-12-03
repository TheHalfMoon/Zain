import { contextBridge, ipcRenderer } from "electron";

import { CORE_APPROVAL_SURFACE_CHANNEL } from "./ipc/channels.ts";

interface ApprovalSurfaceWebAuthnPayload {
  readonly credentialId: string;
  readonly clientDataJsonB64: string;
  readonly authenticatorDataB64: string;
  readonly signatureB64: string;
  readonly attestationObjectB64?: string | undefined;
  readonly publicKeyCoseB64?: string | undefined;
}

interface ApprovalSurfaceSubmitPayload {
  readonly assertion?: ApprovalSurfaceWebAuthnPayload | undefined;
  readonly newCredential?: ApprovalSurfaceWebAuthnPayload | undefined;
  readonly totpCode?: string | undefined;
  readonly recoveryCode?: string | undefined;
}

contextBridge.exposeInMainWorld("zainCoreApprovalSurface", {
  submitCeremony: (token: string, payload: ApprovalSurfaceSubmitPayload) =>
    ipcRenderer.invoke(CORE_APPROVAL_SURFACE_CHANNEL, {
      token,
      action: "submit_ceremony",
      ...(payload.assertion !== undefined ? { assertion: payload.assertion } : {}),
      ...(payload.newCredential !== undefined ? { newCredential: payload.newCredential } : {}),
      ...(payload.totpCode !== undefined ? { totpCode: payload.totpCode } : {}),
      ...(payload.recoveryCode !== undefined ? { recoveryCode: payload.recoveryCode } : {}),
    }),
  submitAssertion: (token: string, assertion: ApprovalSurfaceWebAuthnPayload) =>
    ipcRenderer.invoke(CORE_APPROVAL_SURFACE_CHANNEL, {
      token,
      action: "submit_assertion",
      assertion,
    }),
  submitTotp: (token: string, totpCode: string) =>
    ipcRenderer.invoke(CORE_APPROVAL_SURFACE_CHANNEL, {
      token,
      action: "submit_totp",
      totpCode,
    }),
  cancel: (token: string) =>
    ipcRenderer.invoke(CORE_APPROVAL_SURFACE_CHANNEL, {
      token,
      action: "cancel",
    }),
});
