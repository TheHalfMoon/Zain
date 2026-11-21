import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("zain product identity gate", () => {
  it("passes on the current tree", () => {
    const result = spawnSync(process.execPath, ["scripts/check-zain-product-identity.mjs"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });

  it("fails when a forbidden donor product id is introduced", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zain-id-"));
    const probe = path.join(ROOT, "apps", "server", "src", `.identity-probe-${process.pid}.ts`);
    fs.writeFileSync(probe, 'export const bad = "T3 Code";\n', "utf8");
    try {
      const result = spawnSync(process.execPath, ["scripts/check-zain-product-identity.mjs"], {
        cwd: ROOT,
        encoding: "utf8",
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr + result.stdout, /T3 Code|FAIL/);
    } finally {
      fs.rmSync(probe, { force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
