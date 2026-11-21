import type { PasskeyBackend } from "./PasskeyBackend.ts";
import type { PasskeyCeremonyResult } from "./PasskeyBridge.ts";

// Q-03: electron-webauthn is excluded from R0a packaging (license/SDK gate).
const unsupported = async (): Promise<PasskeyCeremonyResult> => ({
  success: false,
  error: "NotSupportedError",
});

/** Requires Apple's managed browser entitlement in a later signed build with an admitted WebAuthn helper. */
export const macPasskeyBackend: PasskeyBackend = {
  create: unsupported,
  get: unsupported,
};
