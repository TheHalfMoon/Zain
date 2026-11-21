// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// Network capture hook placeholder — shared call site until proxy/firewall capture lands.

export interface NetworkCaptureHandle {
  readonly mode: "placeholder";
  readonly startedAt: string;
  stop: () => Promise<{ readonly captured: false; readonly reason: string }>;
}

export function startNetworkCaptureHook(options: {
  readonly journey: string;
  readonly artifactsDir: string;
}): NetworkCaptureHandle {
  const startedAt = new Date().toISOString();
  console.log(
    `JOURNEY_NETWORK_CAPTURE journey=${options.journey} mode=placeholder artifacts=${options.artifactsDir}`,
  );
  return {
    mode: "placeholder",
    startedAt,
    async stop() {
      return {
        captured: false,
        reason:
          "Placeholder only — wire Playwright route / OS firewall / MITM capture in a later Z-30 increment.",
      };
    },
  };
}
