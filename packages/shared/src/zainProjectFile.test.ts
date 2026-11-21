import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { parseZainProjectFile, ZainProjectFileFromJson } from "./zainProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(ZainProjectFileFromJson);

describe("ZainProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev" });
  });
});

describe("parseZainProjectFile", () => {
  it("reads project defaults from JSONC with a URL in a block comment", () => {
    expect(
      parseZainProjectFile(`{
        /* See https://zain.local/schema/zain.json */
        "defaultThreadEnvMode": "worktree"
      }`),
    ).toEqual({ defaultThreadEnvMode: "worktree" });
  });
});
