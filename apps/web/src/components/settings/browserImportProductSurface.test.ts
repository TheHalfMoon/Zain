import { describe, expect, it } from "vite-plus/test";

import { BROWSER_IMPORT_UI_ENABLED } from "./browserImportProductSurface.ts";

describe("browserImportProductSurface (Y-00)", () => {
  it("keeps BrowserImport UI off Preview Settings by default", () => {
    expect(BROWSER_IMPORT_UI_ENABLED).toBe(false);
  });
});
