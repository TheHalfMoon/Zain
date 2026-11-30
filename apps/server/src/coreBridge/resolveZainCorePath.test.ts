import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveZainCorePath,
  ZainCorePathError,
  zainCoreExecutableName,
} from "./resolveZainCorePath.ts";

describe("coreBridge/resolveZainCorePath", () => {
  it("prefers ZAIN_CORE_PATH when the file exists", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-path-"));
    const exe = NodePath.join(dir, zainCoreExecutableName("win32"));
    NodeFS.writeFileSync(exe, "stub");
    try {
      const resolved = resolveZainCorePath({
        env: { ZAIN_CORE_PATH: exe },
        platform: "win32",
      });
      expect(resolved).toBe(exe);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves packaged resources/zain-core layout", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-res-"));
    const resources = NodePath.join(dir, "resources");
    const coreDir = NodePath.join(resources, "zain-core");
    NodeFS.mkdirSync(coreDir, { recursive: true });
    const exe = NodePath.join(coreDir, "zain-core.exe");
    NodeFS.writeFileSync(exe, "stub");
    try {
      const resolved = resolveZainCorePath({
        env: {},
        platform: "win32",
        resourcesPath: resources,
      });
      expect(resolved).toBe(exe);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to env.ZAIN_RESOURCES_PATH when resourcesPath is omitted", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-env-res-"));
    const resources = NodePath.join(dir, "resources");
    const coreDir = NodePath.join(resources, "zain-core");
    NodeFS.mkdirSync(coreDir, { recursive: true });
    const exe = NodePath.join(coreDir, "zain-core.exe");
    NodeFS.writeFileSync(exe, "stub");
    try {
      const resolved = resolveZainCorePath({
        env: { ZAIN_RESOURCES_PATH: resources },
        platform: "win32",
      });
      expect(resolved).toBe(exe);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects directory paths with not_file", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-dir-"));
    try {
      expect(() =>
        resolveZainCorePath({
          env: { ZAIN_CORE_PATH: dir },
          platform: "win32",
        }),
      ).toThrowError(expect.objectContaining({ name: "ZainCorePathError", reason: "not_file" }));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fail-closed when missing", () => {
    expect(() =>
      resolveZainCorePath({
        env: { ZAIN_CORE_PATH: NodePath.join(NodeOS.tmpdir(), "no-such-zain-core-exe") },
        platform: "win32",
      }),
    ).toThrow(ZainCorePathError);
  });
});
