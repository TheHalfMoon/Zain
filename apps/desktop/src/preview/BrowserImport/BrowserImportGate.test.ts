import { describe, expect, it } from "vite-plus/test";

import {
  BROWSER_IMPORT_ENV_FLAG,
  BrowserImportQuarantinedError,
  isBrowserImportEnabled,
} from "./BrowserImportGate.ts";

describe("BrowserImportGate (Y-00 / BRW-G01)", () => {
  it("is off by default so Preview product paths do not read user browser stores", () => {
    expect(isBrowserImportEnabled({})).toBe(false);
    expect(isBrowserImportEnabled({ [BROWSER_IMPORT_ENV_FLAG]: "" })).toBe(false);
    expect(isBrowserImportEnabled({ [BROWSER_IMPORT_ENV_FLAG]: "0" })).toBe(false);
    expect(isBrowserImportEnabled({ [BROWSER_IMPORT_ENV_FLAG]: "false" })).toBe(false);
  });

  it("requires an explicit non-default opt-in", () => {
    expect(isBrowserImportEnabled({ [BROWSER_IMPORT_ENV_FLAG]: "1" })).toBe(true);
    expect(isBrowserImportEnabled({ [BROWSER_IMPORT_ENV_FLAG]: "true" })).toBe(true);
    expect(isBrowserImportEnabled({ [BROWSER_IMPORT_ENV_FLAG]: "YES" })).toBe(true);
  });

  it("names the quarantine in the IPC failure message", () => {
    const error = new BrowserImportQuarantinedError();
    expect(error.message).toContain("Y-00");
    expect(error.message).toContain(BROWSER_IMPORT_ENV_FLAG);
  });
});
