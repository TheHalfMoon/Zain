import * as Schema from "effect/Schema";

/**
 * Y-00 / BRW-G01 quarantine: real-browser cookie import (and native secret readers it
 * drives) stay off Preview product surfaces unless an operator explicitly opts in.
 * Does not delete or modify user browser profiles.
 */
export const BROWSER_IMPORT_ENV_FLAG = "ZAIN_ENABLE_BROWSER_IMPORT";

export const isBrowserImportEnabled = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean => {
  const value = env[BROWSER_IMPORT_ENV_FLAG]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
};

/** Thrown when Preview IPC tries to import cookies while the quarantine flag is unset. */
export class BrowserImportQuarantinedError extends Schema.TaggedError<BrowserImportQuarantinedError>()(
  "BrowserImportQuarantinedError",
  {},
) {
  override get message(): string {
    return `Browser cookie import is disabled (Y-00). Set ${BROWSER_IMPORT_ENV_FLAG}=1 to enable.`;
  }
}
