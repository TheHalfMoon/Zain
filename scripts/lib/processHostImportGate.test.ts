// @effect-diagnostics nodeBuiltinImport:off - Gate unit test resolves repository root with node:path.
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  collectRepoProcessHostCandidateFiles,
  evaluateProcessHostImports,
  PROCESS_HOST_IMPORT_ALLOWLIST,
} from "./processHostImportGate.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..", "..");

describe("PH-07 process/host static import gate", () => {
  it("passes cleanly on the current repository with tight allowlist verification", () => {
    const files = collectRepoProcessHostCandidateFiles(REPO_ROOT);
    const result = evaluateProcessHostImports(files, {
      allowlist: PROCESS_HOST_IMPORT_ALLOWLIST,
      enforceTightAllowlist: true,
    });
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.allowlistedHitCount).toBe(PROCESS_HOST_IMPORT_ALLOWLIST.size);
  });

  it("ignores comment-only mentions of child_process and node-pty", () => {
    const files = new Map<string, string>([
      [
        "apps/server/src/example.ts",
        `
        // import * as cp from "node:child_process";
        /* require("node-pty") */
        export const safeUrl = "https://example.com/node:child_process";
        `,
      ],
    ]);
    const result = evaluateProcessHostImports(files, { allowlist: new Set() });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("rejects unauthorized static, dynamic, and CommonJS process/host imports and catches Mutant A/B", () => {
    const syntheticFiles = new Map<string, string>([
      ["apps/server/src/rogue.ts", 'import * as NodeChildProcess from "node:child_process";'],
      [
        "apps/server/src/multiline.ts",
        'import {\n  spawn,\n} from "node:child_process";\nexport { spawn };',
      ],
      ["apps/web/src/ptyLeak.ts", 'const p = await import("node-pty"); export { p };'],
      ["packages/shared/src/cjsLeak.ts", 'const cp = require("child_process"); export { cp };'],
      [
        "apps/server/src/coreBridge/CoreBridge.ts",
        'import * as NodeChildProcess from "node:child_process";',
      ],
    ]);

    const real = evaluateProcessHostImports(syntheticFiles);
    expect(real.ok).toBe(false);
    expect(real.violations.map((v) => v.file).sort()).toEqual([
      "apps/server/src/multiline.ts",
      "apps/server/src/rogue.ts",
      "apps/web/src/ptyLeak.ts",
      "packages/shared/src/cjsLeak.ts",
    ]);

    // Mutant A: disabling import detection misses unauthorized child_process/node-pty imports.
    const mutantA = evaluateProcessHostImports(syntheticFiles, {
      __testSkipImportDetection: true,
    });
    expect(mutantA.ok).toBe(true);

    // Mutant B: skipping allowlist check misclassifies allowlisted CoreBridge.ts as unauthorized.
    const mutantB = evaluateProcessHostImports(
      new Map([
        [
          "apps/server/src/coreBridge/CoreBridge.ts",
          'import * as NodeChildProcess from "node:child_process";',
        ],
      ]),
      { __testSkipAllowlistCheck: true },
    );
    expect(mutantB.ok).toBe(false);
  });
});
