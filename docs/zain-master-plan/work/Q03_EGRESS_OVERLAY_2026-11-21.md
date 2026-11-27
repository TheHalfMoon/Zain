# Q-03 donor egress overlay (2026-11-21)

```text
TASK = Q-03
BRANCH = build/first-working
MODE = LOCAL_ONLY
```

## Changes

| Sink                        | Action                                                                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostHog / AnalyticsService  | Default `ZAIN_TELEMETRY_ENABLED=false`; empty default key/host; send path requires non-empty key                                                           |
| Relay / Clerk public config | `hasCloudPublicConfig` requires `ZAIN_ALLOW_CLOUD_PUBLIC_CONFIG=1`                                                                                         |
| Desktop auto-update         | Default `ZAIN_DISABLE_AUTO_UPDATE=true` (DEC-15)                                                                                                           |
| Cursor provider             | Removed from `BUILT_IN_DRIVERS` / usage drivers, client registries, server layers; `@cursor/sdk` + `@thehalfmoon/provider-cursor` dropped from server deps |
| Claude Agent SDK            | Removed from built-in driver registration; infrastructure no longer wires Claude/Cursor runners                                                            |
| Clerk desktop               | `DesktopClerk` + preload bridge replaced with no-ops; `@clerk/electron*` removed from desktop deps                                                         |
| electron-webauthn           | Removed from desktop deps; mac passkey backend returns `NotSupportedError`                                                                                 |
| Analytics property          | `t3CodeVersion` → `zainVersion`                                                                                                                            |

## Provider-positive control (EGR-03)

Codex, OpenCode, ACP registry, and other non-excluded drivers remain registered. Live provider turn is deferred to Q-05.

## Identity enforcement

`scripts/check-zain-product-identity.mjs` fails closed on unauthorized donor product branding outside provenance allowlist.

- **Build Learning:** Disabling runtime registration alone does not strip bundler outputs or CSP origins: Option wrappers (`DesktopClerk.desktopClerkFrontendApiHostname`) must be unwrapped cleanly, web/mobile/build-time `publicConfig` helpers must share the `ZAIN_ALLOW_CLOUD_PUBLIC_CONFIG=1` gate, and compiled ASARs must exclude `@anthropic-ai/claude-agent-sdk`, `heic-to`, `@clerk/*`, and PostHog/relay code.
