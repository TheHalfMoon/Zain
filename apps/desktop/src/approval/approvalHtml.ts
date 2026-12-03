// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  APPROVAL_CLAIM_TEMPLATES,
  type ApprovalDisplayLevel,
  type CoreApprovalChallengeBundle,
} from "@thehalfmoon/contracts";

export interface DigestVerificationControls {
  readonly skipDigestCheck?: boolean | undefined;
}

export function sha256HexUtf8(value: string): string {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function verifyChallengeDisplayDigest(
  displayText: string,
  expectedDigestHex: string,
  controls?: DigestVerificationControls,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (controls?.skipDigestCheck === true) {
    return { ok: true };
  }
  const actual = sha256HexUtf8(displayText).toLowerCase();
  const expected = expectedDigestHex.trim().toLowerCase();
  if (expected.length !== 64 || actual !== expected) {
    return {
      ok: false,
      reason: `display_text_digest mismatch (expected ${expected || "empty"}, got ${actual})`,
    };
  }
  return { ok: true };
}

export function resolveClaimTemplateForBundle(bundle: CoreApprovalChallengeBundle): string {
  const level: ApprovalDisplayLevel = bundle.approvalLevel ?? bundle.activeLevel;
  const canonical = APPROVAL_CLAIM_TEMPLATES[level];
  if (bundle.claimTemplate === canonical) {
    return canonical;
  }
  // Never upgrade a lower/unenrolled level to a stronger claim template (`APR-08`, `CLM-02`).
  return canonical;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeJsStringLiteral(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x5c) {
      out += "\\\\";
    } else if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x27) {
      out += "\\'";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x0d) {
      out += "\\r";
    } else if (code === 0x09) {
      out += "\\t";
    } else if (code === 0x3c) {
      out += "\\u003c";
    } else if (code === 0x3e) {
      out += "\\u003e";
    } else if (code === 0x26) {
      out += "\\u0026";
    } else if (code === 0x2028) {
      out += "\\u2028";
    } else if (code === 0x2029) {
      out += "\\u2029";
    } else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += value[i] ?? "";
    }
  }
  return out;
}

export type CeremonyMode =
  | "totp_assert"
  | "webauthn_register"
  | "recover_register"
  | "webauthn_assert_and_register"
  | "webauthn_assert";

export function resolveCeremonyMode(input: {
  readonly opKind: string;
  readonly bundle: CoreApprovalChallengeBundle;
  readonly credentialKind?: string | undefined;
}): CeremonyMode {
  const level: ApprovalDisplayLevel = input.bundle.approvalLevel ?? input.bundle.activeLevel;
  if (input.opKind === "approve" && level === "A3") {
    return "totp_assert";
  }
  if (input.opKind === "enroll") {
    return "webauthn_register";
  }
  if (input.opKind === "recover") {
    return "recover_register";
  }
  if (
    (input.opKind === "credential_add" && input.credentialKind !== "totp") ||
    input.opKind === "credential_replace"
  ) {
    return "webauthn_assert_and_register";
  }
  return "webauthn_assert";
}

export function renderApprovalCeremonyHtml(input: {
  readonly bundle: CoreApprovalChallengeBundle;
  readonly surfaceToken: string;
  readonly opKind: string;
  readonly nonce: string;
  readonly credentialKind?: string | undefined;
  readonly targetLevel?: string | undefined;
}): string {
  const { bundle, surfaceToken, opKind, nonce, credentialKind, targetLevel } = input;
  const level: ApprovalDisplayLevel = bundle.approvalLevel ?? bundle.activeLevel;
  const claimTemplate = resolveClaimTemplateForBundle(bundle);
  const ceremonyMode = resolveCeremonyMode({ opKind, bundle, credentialKind });
  const targetRpId = targetLevel === "A1" ? "zain-approve.core" : "localhost";
  const downgradeBanner = bundle.downgradedFrom
    ? `<div id="downgrade-banner" class="banner warn" role="alert">Security level was downgraded from ${escapeHtml(bundle.downgradedFrom)} to ${escapeHtml(bundle.activeLevel)}.</div>`
    : "";
  const recoveryBanner =
    bundle.recoveryBannerUntilMs !== undefined
      ? `<div id="recovery-banner" class="banner warn" role="alert">Recovery code reset active (active until epoch ms ${escapeHtml(String(bundle.recoveryBannerUntilMs))}).</div>`
      : "";

  const authBadge =
    ceremonyMode === "totp_assert"
      ? `<span class="badge warn">Level A3 · Software One-Time Code (No Hardware User Presence)</span>`
      : ceremonyMode === "recover_register"
        ? `<span class="badge warn">Core Recovery · Recovery Code + Isolated Zain Window WebAuthn (${escapeHtml(bundle.rpId)})</span>`
        : `<span class="badge ok">Level ${escapeHtml(level)} · Isolated Zain Window WebAuthn (${escapeHtml(bundle.rpId)})</span>`;

  const actionControls =
    ceremonyMode === "totp_assert"
      ? `
      <label for="totp-code-input" class="field-label">6-digit Authenticator Code</label>
      <input id="totp-code-input" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="000000" />
      <div class="actions">
        <button id="cancel-btn" type="button" class="secondary">Cancel</button>
        <button id="submit-totp-btn" type="button" class="primary">Approve with One-Time Code</button>
      </div>`
      : ceremonyMode === "recover_register"
        ? `
      <label for="recovery-code-input" class="field-label">One-Time Core Recovery Code</label>
      <input id="recovery-code-input" type="text" autocomplete="off" placeholder="ZAIN-XXXX-XXXX-XXXX-XXXX" />
      <div class="actions">
        <button id="cancel-btn" type="button" class="secondary">Cancel</button>
        <button id="submit-webauthn-btn" type="button" class="primary">Recover &amp; Register Replacement Passkey</button>
      </div>`
        : `
      <div class="actions">
        <button id="cancel-btn" type="button" class="secondary">Cancel</button>
        <button id="submit-webauthn-btn" type="button" class="primary">${
          ceremonyMode === "webauthn_register"
            ? "Register Device Passkey"
            : ceremonyMode === "webauthn_assert_and_register"
              ? "Verify Current Key &amp; Register New Key"
              : "Verify with Device Passkey"
        }</button>
      </div>`;

  const scriptBody = `
    (function () {
      const surface = window.zainCoreApprovalSurface;
      const statusEl = document.getElementById("ceremony-status");
      const token = "${escapeJsStringLiteral(surfaceToken)}";
      const challengeB64Url = "${escapeJsStringLiteral(bundle.challengeBase64url)}";
      const rpId = "${escapeJsStringLiteral(bundle.rpId)}";
      const targetRpId = "${escapeJsStringLiteral(targetRpId)}";
      const ceremonyMode = "${escapeJsStringLiteral(ceremonyMode)}";

      function setStatus(msg, isError) {
        if (!statusEl) return;
        statusEl.textContent = msg;
        statusEl.className = isError ? "status error" : "status";
      }

      function b64UrlToBytes(b64u) {
        const norm = b64u.replace(/-/g, "+").replace(/_/g, "/");
        const pad = norm.length % 4 === 0 ? norm : norm + "=".repeat(4 - (norm.length % 4));
        const bin = atob(pad);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
      }

      function bytesToB64Url(buf) {
        const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
      }

      async function runWebAuthnAssert(challenge) {
        const assertion = await navigator.credentials.get({
          publicKey: {
            challenge: challenge,
            rpId: rpId,
            userVerification: "preferred",
            timeout: 60000,
          },
        });
        if (!assertion || !("response" in assertion)) {
          throw new Error("Authenticator returned no assertion.");
        }
        const resp = assertion.response;
        return {
          credentialId: assertion.id,
          clientDataJsonB64: bytesToB64Url(resp.clientDataJSON),
          authenticatorDataB64: bytesToB64Url(resp.authenticatorData),
          signatureB64: bytesToB64Url(resp.signature),
        };
      }

      async function runWebAuthnRegister(challenge, createRpId) {
        const userId = new Uint8Array(16);
        crypto.getRandomValues(userId);
        const cred = await navigator.credentials.create({
          publicKey: {
            challenge: challenge,
            rp: { id: createRpId, name: "Zain Core Approval" },
            user: { id: userId, name: "zain-owner", displayName: "Zain Owner" },
            pubKeyCredParams: [{ type: "public-key", alg: -7 }],
            authenticatorSelection: {
              authenticatorAttachment: "platform",
              userVerification: "preferred",
            },
            timeout: 60000,
          },
        });
        if (!cred || !("response" in cred)) {
          throw new Error("Authenticator returned no credential.");
        }
        const resp = cred.response;
        return {
          credentialId: cred.id,
          clientDataJsonB64: bytesToB64Url(resp.clientDataJSON),
          authenticatorDataB64: bytesToB64Url(resp.getAuthenticatorData()),
          signatureB64: "",
          attestationObjectB64: bytesToB64Url(resp.attestationObject),
        };
      }

      document.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape" && surface) {
          ev.preventDefault();
          void surface.cancel(token);
        }
      });

      const cancelBtn = document.getElementById("cancel-btn");
      if (cancelBtn) {
        cancelBtn.addEventListener("click", function () {
          void surface.cancel(token);
        });
      }

      const totpBtn = document.getElementById("submit-totp-btn");
      const totpInput = document.getElementById("totp-code-input");
      if (totpBtn && totpInput) {
        totpBtn.addEventListener("click", async function () {
          const code = String(totpInput.value || "").trim();
          if (!/^\\d{6}$/.test(code)) {
            setStatus("Enter a 6-digit code.", true);
            return;
          }
          totpBtn.setAttribute("disabled", "true");
          setStatus("Verifying code with Trusted Core...", false);
          await surface.submitCeremony(token, { totpCode: code });
        });
        totpInput.addEventListener("keydown", function (ev) {
          if (ev.key === "Enter" && !totpBtn.hasAttribute("disabled")) {
            ev.preventDefault();
            totpBtn.click();
          }
        });
      }

      const webauthnBtn = document.getElementById("submit-webauthn-btn");
      const recoveryInput = document.getElementById("recovery-code-input");
      if (webauthnBtn) {
        if (recoveryInput) {
          recoveryInput.addEventListener("keydown", function (ev) {
            if (ev.key === "Enter" && !webauthnBtn.hasAttribute("disabled")) {
              ev.preventDefault();
              webauthnBtn.click();
            }
          });
        }
        webauthnBtn.addEventListener("click", async function () {
          try {
            webauthnBtn.setAttribute("disabled", "true");
            const challenge = b64UrlToBytes(challengeB64Url);
            if (ceremonyMode === "webauthn_register") {
              setStatus("Waiting for passkey registration...", false);
              const newCredential = await runWebAuthnRegister(challenge, rpId);
              await surface.submitCeremony(token, { newCredential });
            } else if (ceremonyMode === "recover_register") {
              const recoveryCode = String(recoveryInput ? recoveryInput.value : "").trim();
              if (!recoveryCode) {
                throw new Error("Enter your one-time recovery code.");
              }
              setStatus("Waiting for replacement passkey registration...", false);
              const newCredential = await runWebAuthnRegister(challenge, targetRpId);
              await surface.submitCeremony(token, { recoveryCode, newCredential });
            } else if (ceremonyMode === "webauthn_assert_and_register") {
              setStatus("Step 1/2: Verify with existing device passkey...", false);
              const assertion = await runWebAuthnAssert(challenge);
              setStatus("Step 2/2: Register replacement/secondary passkey...", false);
              const newCredential = await runWebAuthnRegister(challenge, targetRpId);
              await surface.submitCeremony(token, { assertion, newCredential });
            } else {
              setStatus("Waiting for platform authenticator...", false);
              const assertion = await runWebAuthnAssert(challenge);
              await surface.submitCeremony(token, { assertion });
            }
          } catch (err) {
            webauthnBtn.removeAttribute("disabled");
            setStatus(err && err.message ? String(err.message) : "WebAuthn ceremony failed.", true);
          }
        });
      }
    })();`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${escapeHtml(nonce)}'; style-src 'nonce-${escapeHtml(nonce)}'; connect-src 'none'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none';" />
  <title>Zain Trusted Core Approval</title>
  <style nonce="${escapeHtml(nonce)}">
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, sans-serif; background: #0f1218; color: #edf1f7; padding: 20px; }
    .card { max-width: 640px; margin: 0 auto; background: #171c26; border: 1px solid #2b3446; border-radius: 10px; padding: 18px; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-bottom: 12px; }
    .badge.ok { background: #143628; color: #7ae2b1; border: 1px solid #235c45; }
    .badge.warn { background: #3c2610; color: #f6c370; border: 1px solid #6b4319; }
    .banner { padding: 10px 12px; border-radius: 6px; margin-bottom: 12px; font-size: 13px; }
    .banner.warn { background: #3b2410; border: 1px solid #8a561e; color: #ffd694; }
    h1 { font-size: 16px; margin: 0 0 8px 0; color: #ffffff; }
    .claim { font-size: 13px; line-height: 1.45; color: #c7d1e0; margin-bottom: 12px; }
    pre { background: #0b0e13; border: 1px solid #263042; border-radius: 8px; padding: 12px; font-size: 12px; line-height: 1.45; overflow-x: auto; white-space: pre-wrap; word-break: break-word; color: #e4ecfa; margin: 0 0 14px 0; }
    .field-label { display: block; font-size: 12px; color: #b7c3d6; margin-bottom: 6px; }
    input { width: 100%; padding: 10px; border-radius: 6px; border: 1px solid #354158; background: #0b0e13; color: #ffffff; font-size: 16px; letter-spacing: 0.2em; margin-bottom: 12px; }
    .actions { display: flex; justify-content: flex-end; gap: 10px; }
    button { padding: 9px 14px; border-radius: 6px; font-size: 13px; font-weight: 600; cursor: pointer; border: 1px solid transparent; }
    button.secondary { background: transparent; border-color: #39465e; color: #d5deed; }
    button.primary { background: #2d6df6; color: #ffffff; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .status { min-height: 18px; margin-top: 10px; font-size: 12px; color: #9ab0cc; }
    .status.error { color: #ff8c8c; }
  </style>
</head>
<body>
  <main class="card" aria-labelledby="ceremony-heading">
    ${authBadge}
    <h1 id="ceremony-heading">Trusted Core Approval Request</h1>
    ${downgradeBanner}
    ${recoveryBanner}
    <div id="approval-claim-template" class="claim">${escapeHtml(claimTemplate)}</div>
    <pre id="core-display-text" aria-label="Canonical Core approval payload">${escapeHtml(bundle.displayText)}</pre>
    ${actionControls}
    <div id="ceremony-status" class="status" role="status" aria-live="polite"></div>
  </main>
  <script nonce="${escapeHtml(nonce)}">${scriptBody}</script>
</body>
</html>`;
}
