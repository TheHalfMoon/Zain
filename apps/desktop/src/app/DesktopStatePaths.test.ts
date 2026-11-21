import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Option from "effect/Option";
import * as NodePath from "node:path";

import { resolveDesktopBaseDir, resolveDesktopStateDir } from "./DesktopStatePaths.ts";

describe("DesktopStatePaths (Q-02 / DEC-17)", () => {
  it("defaults to ~/.zain-ide and never ~/.t3", () => {
    const base = resolveDesktopBaseDir({
      homeDirectory: "C:\\Users\\Founder",
      joinPath: NodePath.win32.join,
      zainHome: Option.none(),
    });
    assert.equal(base, "C:\\Users\\Founder\\.zain-ide");
    assert.doesNotMatch(base, /\.t3(?:\\|\/|$)/);
  });

  it("honors an explicit Zain home and still avoids .t3", () => {
    const base = resolveDesktopBaseDir({
      homeDirectory: "C:\\Users\\Founder",
      joinPath: NodePath.win32.join,
      zainHome: Option.some("D:\\Zain-Data\\home"),
    });
    assert.equal(base, "D:\\Zain-Data\\home");
    assert.doesNotMatch(base, /\.t3(?:\\|\/|$)/);
  });

  it("uses a separate dev state dir under the Zain base", () => {
    const state = resolveDesktopStateDir({
      baseDir: "C:\\Users\\Founder\\.zain-ide",
      isDevelopment: true,
      joinPath: NodePath.win32.join,
      zainHome: Option.none(),
    });
    assert.equal(state, "C:\\Users\\Founder\\.zain-ide\\dev");
  });
});
