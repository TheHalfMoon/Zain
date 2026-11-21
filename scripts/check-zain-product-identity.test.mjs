import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const forbiddenDisplay = ["T3", " Code"].join("");
const wireTag = ["T3", "_CODE_NEW_SURFACE"].join("");

function runIdentityGate() {
  return NodeChildProcess.spawnSync(process.execPath, ["scripts/check-zain-product-identity.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

NodeTest.describe("zain product identity gate", () => {
  NodeTest.it("passes on the current tree (including reviewed wire/MCP/env allowlist)", () => {
    const result = runIdentityGate();
    NodeAssert.equal(result.status, 0, result.stderr || result.stdout);
    NodeAssert.match(`${result.stdout}`, /PASS/);
    NodeAssert.match(`${result.stdout}`, /reviewed wire\/MCP\/env allowlist/);
  });

  NodeTest.it("fails when a forbidden donor product id is introduced", () => {
    const probe = NodePath.join(ROOT, "apps", "server", "src", `.identity-probe-${process.pid}.ts`);
    NodeFS.writeFileSync(probe, `export const bad = "${forbiddenDisplay}";\n`, "utf8");
    try {
      const result = runIdentityGate();
      NodeAssert.notEqual(result.status, 0);
      NodeAssert.match(`${result.stderr}${result.stdout}`, /FAIL/);
    } finally {
      NodeFS.rmSync(probe, { force: true });
    }
  });

  NodeTest.it(
    "fails when a new product-surface T3_CODE_ / t3_code string appears outside allowlist",
    () => {
      const probe = NodePath.join(
        ROOT,
        "apps",
        "web",
        "src",
        `.identity-wire-probe-${process.pid}.ts`,
      );
      NodeFS.mkdirSync(NodePath.dirname(probe), { recursive: true });
      NodeFS.writeFileSync(
        probe,
        [
          `// product-surface probe — must fail identity gate`,
          `export const leakSymbol = "${wireTag}";`,
          `export const leakAlias = "t3_code_product_surface";`,
          ``,
        ].join("\n"),
        "utf8",
      );
      try {
        const result = runIdentityGate();
        const out = `${result.stderr}${result.stdout}`;
        NodeAssert.notEqual(result.status, 0, "expected FAIL for non-allowlisted wire token");
        NodeAssert.match(out, /FAIL/);
        NodeAssert.match(out, /T3_CODE_|t3_code/);
        NodeAssert.match(out, /identity-wire-probe/);
      } finally {
        NodeFS.rmSync(probe, { force: true });
      }
    },
  );
});
