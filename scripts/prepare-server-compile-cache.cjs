/* oxlint-disable zain/no-global-process-runtime -- Packaging must compare the build host with the executable target. */
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

// afterPack runs before signing and installer creation, against the final ASAR layout.
module.exports = async ({ appOutDir, electronPlatformName, arch, packager }) => {
  // Local Windows unsigned packs can leave Zain.exe locked for electron-builder's
  // resource edit step when Defender scans the afterPack Electron spawn.
  if (
    electronPlatformName === "win32" &&
    process.env.ZAIN_DESKTOP_SKIP_SERVER_COMPILE_CACHE === "1"
  ) {
    console.log(
      "[server-compile-cache] Skipping Windows compile-cache generation (explicit opt-out).",
    );
    return;
  }
  // Linux packaging and relocated AppImage cache reuse still need native validation.
  if (electronPlatformName !== "darwin" && electronPlatformName !== "win32") {
    console.log(`[server-compile-cache] Skipping unsupported target ${electronPlatformName}`);
    return;
  }
  const targetArch = ["ia32", "x64", "armv7l", "arm64", "universal"][arch];
  const runsWithRosetta =
    electronPlatformName === "darwin" &&
    process.platform === "darwin" &&
    process.arch === "arm64" &&
    targetArch === "x64";
  if (
    electronPlatformName !== process.platform ||
    (targetArch !== process.arch && !runsWithRosetta)
  ) {
    console.log(
      `[server-compile-cache] Skipping unexecutable target ${electronPlatformName}/${targetArch}`,
    );
    return;
  }
  const product = packager.appInfo.productFilename;
  const resources =
    electronPlatformName === "darwin"
      ? path.join(appOutDir, `${product}.app`, "Contents", "Resources")
      : path.join(appOutDir, "resources");
  const executable =
    electronPlatformName === "darwin"
      ? path.join(appOutDir, `${product}.app`, "Contents", "MacOS", product)
      : path.join(
          appOutDir,
          electronPlatformName === "win32" ? `${product}.exe` : packager.executableName,
        );
  const helper = path.join(
    resources,
    "app.asar",
    "apps/desktop/dist-electron/serverCompileCache.cjs",
  );
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  for (const name of Object.keys(env)) {
    if (name.startsWith("NODE_") || name.startsWith("ZAIN_")) delete env[name];
  }
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "zain-release-cache-"));
  env.ZAIN_HOME = state;
  let result;
  try {
    // Run a script file, not -e: -e defines a global __filename of "[eval]", which
    // @effect/platform-node passes to createRequire and fails on.
    const runner = path.join(state, "prepare-server-compile-cache-runner.cjs");
    fs.writeFileSync(
      runner,
      `require(${JSON.stringify(helper)}).generatePreparedServerCache(${JSON.stringify(resources)}).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})`,
    );
    result = spawnSync(executable, [runner], { env, encoding: "utf8", timeout: 120000 });
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
  if (result.status !== 0)
    throw new Error(`Server compile cache generation failed: ${result.error || result.stderr}`);
  // Windows Defender (and similar) often briefly locks the just-executed packaged binary
  // before electron-builder's resource edit/signing step. Wait until the exe is writable.
  if (electronPlatformName === "win32") {
    const deadline = Date.now() + 60_000;
    let lastError;
    while (Date.now() < deadline) {
      try {
        const handle = fs.openSync(executable, "r+");
        fs.closeSync(handle);
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        const code = error && typeof error === "object" ? error.code : undefined;
        if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      }
    }
    if (lastError) {
      throw new Error(
        `Packaged Windows executable stayed locked after compile-cache generation: ${executable}`,
        { cause: lastError },
      );
    }
  }
  console.log("[server-compile-cache] Prepared server bytecode with packaged Electron");
};
