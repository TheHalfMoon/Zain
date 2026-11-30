import type { ReactNode } from "react";

export type DisabledCloudAccountPageUrl = "zain-connect" | "zain-chat";

export interface DisabledCloudAuthState {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  readonly getToken: (options?: unknown) => Promise<string | null>;
}

const DISABLED_CLOUD_AUTH_STATE: DisabledCloudAuthState = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  getToken: () => Promise.resolve(null),
};

/**
 * Local-only replacement for Clerk React auth state so desktop/web bundles compile
 * and run without external cloud identity SDKs.
 */
export function getDisabledCloudAuth(_options?: unknown): DisabledCloudAuthState {
  return DISABLED_CLOUD_AUTH_STATE;
}

export function getDisabledCloudAuthPrompt(): { readonly openAuthPrompt: () => void } {
  return { openAuthPrompt: () => undefined };
}

export function getDisabledCloudAccountPage(): {
  readonly open: ((page?: DisabledCloudAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} {
  return { open: null, portals: null };
}
