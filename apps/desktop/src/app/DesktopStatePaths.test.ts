import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import * as Option from "effect/Option";

import { resolveDesktopBaseDir, resolveDesktopStateDir } from "./DesktopStatePaths.ts";

const win32Join = (...parts: ReadonlyArray<string>): string =>
  parts
    .map((part, index) =>
      index === 0 ? part.replace(/[\\/]+$/, "") : part.replace(/^[\\/]+|[\\/]+$/g, ""),
    )
    .filter((part) => part.length > 0)
    .join("\\");

NodeTest.describe("DesktopStatePaths (Q-02 / DEC-17)", () => {
  NodeTest.it("defaults to ~/.zain-ide and never ~/.t3", () => {
    const base = resolveDesktopBaseDir({
      homeDirectory: "C:\\Users\\Founder",
      joinPath: win32Join,
      zainHome: Option.none(),
    });
    NodeAssert.equal(base, "C:\\Users\\Founder\\.zain-ide");
    NodeAssert.doesNotMatch(base, /\.t3(?:\\|\/|$)/);
  });

  NodeTest.it("honors an explicit Zain home and still avoids .t3", () => {
    const base = resolveDesktopBaseDir({
      homeDirectory: "C:\\Users\\Founder",
      joinPath: win32Join,
      zainHome: Option.some("D:\\Zain-Data\\home"),
    });
    NodeAssert.equal(base, "D:\\Zain-Data\\home");
    NodeAssert.doesNotMatch(base, /\.t3(?:\\|\/|$)/);
  });

  NodeTest.it("uses a separate dev state dir under the Zain base", () => {
    const state = resolveDesktopStateDir({
      baseDir: "C:\\Users\\Founder\\.zain-ide",
      isDevelopment: true,
      joinPath: win32Join,
      zainHome: Option.none(),
    });
    NodeAssert.equal(state, "C:\\Users\\Founder\\.zain-ide\\dev");
  });
});
