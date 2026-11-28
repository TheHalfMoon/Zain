import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, vi } from "vite-plus/test";

const electron = vi.hoisted(() => ({
  configureWebAuthn: vi.fn(),
  showMessageBox: vi.fn(),
  fromWebContents: vi.fn(),
}));
const mockBackend = vi.hoisted(() => ({
  create: vi.fn(),
  get: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { configureWebAuthn: electron.configureWebAuthn },
  dialog: { showMessageBox: electron.showMessageBox },
  BrowserWindow: { fromWebContents: electron.fromWebContents },
  webContents: { fromFrame: () => undefined },
}));

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { PASSKEY_CREATE_CHANNEL, PASSKEY_GET_CHANNEL } from "./GuestProtocol.ts";
import type { PasskeyBackend } from "./PasskeyBackend.ts";
import * as PreviewPasskeys from "./Passkeys.ts";

const layerFor = (packageJson: object, isPackaged = true, overrideBackend?: PasskeyBackend) =>
  PreviewPasskeys.makeLayer(overrideBackend).pipe(
    Layer.provide(
      Layer.succeed(
        DesktopEnvironment.DesktopEnvironment,
        DesktopEnvironment.DesktopEnvironment.of({
          platform: "darwin",
          isPackaged,
          appRoot: "/app",
          path: { join: (...parts: ReadonlyArray<string>) => parts.join("/") },
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
      ),
    ),
    Layer.provide(
      FileSystem.layerNoop({
        readFileString: () => Effect.succeed(JSON.stringify(packageJson)),
      }),
    ),
  );

type Handler = (event: { readonly senderFrame: object | null }, publicKey: unknown) => unknown;

const makeGuest = (origin = "https://accounts.example.com") => {
  const handlers = new Map<string, Handler>();
  const state = { focused: true };
  const mainFrame = { origin, isDestroyed: () => false };
  const guest = {
    mainFrame,
    hostWebContents: {},
    isFocused: () => state.focused,
    ipc: {
      handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
      removeHandler: (channel: string) => handlers.delete(channel),
    },
  };
  const call = (channel: string, publicKey: unknown, senderFrame: object | null = mainFrame) =>
    Effect.promise(async () => handlers.get(channel)?.({ senderFrame }, publicKey));
  return { guest: guest as unknown as Electron.WebContents, mainFrame, handlers, state, call };
};

const bridgeLayer = layerFor({ zainWebAuthn: { browserPasskeys: true } }, true, mockBackend);

describe("PreviewPasskeys", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    electron.fromWebContents.mockReturnValue({
      isDestroyed: () => false,
      getNativeWindowHandle: () => Buffer.from([1]),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.effect("returns NotSupportedError on default macOS backend without electron-webauthn", () =>
    Effect.gen(function* () {
      const passkeys = yield* PreviewPasskeys.PreviewPasskeys;
      assert.isTrue(passkeys.bridgeEnabled);
      const { guest, call } = makeGuest();
      passkeys.attachGuest(guest);
      const publicKey = { challenge: new Uint8Array([1]), rpId: "example.com" };

      assert.deepStrictEqual(yield* call(PASSKEY_CREATE_CHANNEL, publicKey), {
        success: false,
        error: "NotSupportedError",
      });
      assert.deepStrictEqual(yield* call(PASSKEY_GET_CHANNEL, publicKey), {
        success: false,
        error: "NotSupportedError",
      });
    }).pipe(Effect.provide(layerFor({ zainWebAuthn: { browserPasskeys: true } }))),
  );

  it.effect("pins each guest ceremony to the committed origin of the frame that asked", () =>
    Effect.gen(function* () {
      const passkeys = yield* PreviewPasskeys.PreviewPasskeys;
      const { guest, handlers, call } = makeGuest();
      mockBackend.get.mockResolvedValue({ success: false, error: "NotAllowedError" });

      const detach = passkeys.attachGuest(guest);
      const publicKey = { challenge: new Uint8Array([1]), rpId: "example.com" };
      const result = yield* call(PASSKEY_GET_CHANNEL, publicKey);

      assert.deepStrictEqual(result, { success: false, error: "NotAllowedError" });
      const [sentPublicKey, context] = mockBackend.get.mock.calls[0] ?? [];
      assert.deepStrictEqual(sentPublicKey, publicKey);
      assert.strictEqual(context?.origin, "https://accounts.example.com");

      const forged = yield* call(PASSKEY_CREATE_CHANNEL, publicKey, {
        origin: "https://evil.example",
      });
      assert.deepStrictEqual(forged, { success: false, error: "NotAllowedError" });
      assert.strictEqual(mockBackend.create.mock.calls.length, 0);

      const malformed = yield* call(PASSKEY_CREATE_CHANNEL, "not-an-object");
      assert.deepStrictEqual(malformed, { success: false, error: "TypeError" });
      assert.strictEqual(mockBackend.create.mock.calls.length, 0);

      detach();
      assert.strictEqual(handlers.size, 0);
    }).pipe(Effect.provide(bridgeLayer)),
  );

  it.effect("opens the sheet only for a focused, secure page with nothing else pending", () =>
    Effect.gen(function* () {
      const passkeys = yield* PreviewPasskeys.PreviewPasskeys;
      const notAllowed = { success: false, error: "NotAllowedError" };
      const publicKey = { challenge: new Uint8Array([1]), rpId: "example.com" };

      const lan = makeGuest("http://192.168.1.5:3000");
      passkeys.attachGuest(lan.guest);
      assert.deepStrictEqual(yield* lan.call(PASSKEY_GET_CHANNEL, publicKey), notAllowed);
      const subdomain = makeGuest("http://app.localhost:3000");
      passkeys.attachGuest(subdomain.guest);
      assert.deepStrictEqual(yield* subdomain.call(PASSKEY_GET_CHANNEL, publicKey), notAllowed);

      const page = makeGuest();
      passkeys.attachGuest(page.guest);
      page.state.focused = false;
      assert.deepStrictEqual(yield* page.call(PASSKEY_GET_CHANNEL, publicKey), notAllowed);
      assert.strictEqual(mockBackend.get.mock.calls.length, 0);

      page.state.focused = true;
      let finish: (value: unknown) => void = () => {};
      const ceremonyStarted = Promise.withResolvers<void>();
      mockBackend.get.mockImplementationOnce(() => {
        ceremonyStarted.resolve();
        return new Promise((resolve) => (finish = resolve));
      });
      const first = yield* Effect.forkChild(page.call(PASSKEY_GET_CHANNEL, publicKey));
      yield* Effect.promise(() => ceremonyStarted.promise);
      assert.deepStrictEqual(yield* page.call(PASSKEY_GET_CHANNEL, publicKey), notAllowed);

      page.mainFrame.origin = "https://other.example";
      finish({ success: true, data: { credentialId: "AQ" } });
      assert.deepStrictEqual(yield* Fiber.join(first), notAllowed);
    }).pipe(Effect.provide(bridgeLayer)),
  );

  it.effect("turns each path on only for builds signed for it", () =>
    Effect.gen(function* () {
      const entitled = yield* PreviewPasskeys.PreviewPasskeys.pipe(
        Effect.provide(
          layerFor({
            zainWebAuthn: {
              touchIdKeychainAccessGroup: "ABC1234567.io.github.thehalfmoon.zain.webauthn",
              browserPasskeys: false,
            },
          }),
        ),
      );
      yield* entitled.configure;
      assert.deepStrictEqual(electron.configureWebAuthn.mock.calls, [
        [{ touchID: { keychainAccessGroup: "ABC1234567.io.github.thehalfmoon.zain.webauthn" } }],
      ]);
      assert.isFalse(entitled.bridgeEnabled);
      const { guest, handlers } = makeGuest();
      entitled.attachGuest(guest);
      assert.strictEqual(handlers.size, 0);

      const unpackaged = yield* PreviewPasskeys.PreviewPasskeys.pipe(
        Effect.provide(
          layerFor(
            { zainWebAuthn: { touchIdKeychainAccessGroup: "X", browserPasskeys: true } },
            false,
          ),
        ),
      );
      yield* unpackaged.configure;
      assert.strictEqual(electron.configureWebAuthn.mock.calls.length, 1);
      assert.isFalse(unpackaged.bridgeEnabled);
    }),
  );

  it.effect("asks which passkey to use only when a site has several", () =>
    Effect.gen(function* () {
      const passkeys = yield* PreviewPasskeys.PreviewPasskeys;
      const listeners: Array<(...args: ReadonlyArray<unknown>) => void> = [];
      const session = {
        on: (_event: string, listener: (...args: ReadonlyArray<unknown>) => void) =>
          listeners.push(listener),
      } as unknown as Electron.Session;
      passkeys.installSessionHandlers(session);
      passkeys.installSessionHandlers(session);
      assert.strictEqual(listeners.length, 1);

      const select = (accounts: ReadonlyArray<Electron.WebAuthnAccount>) =>
        Effect.promise(
          () =>
            new Promise<unknown>((resolve) =>
              listeners[0]?.(
                {},
                { relyingPartyId: "example.com", accounts, frame: null },
                (credentialId?: string) => resolve(credentialId),
              ),
            ),
        );
      const alice = { credentialId: "alice", name: "alice@example.com" };
      const bob = { credentialId: "bob", displayName: "Bob", name: "bob@example.com" };

      assert.strictEqual(yield* select([alice]), "alice");
      assert.strictEqual(electron.showMessageBox.mock.calls.length, 0);

      electron.showMessageBox.mockResolvedValueOnce({ response: 1 });
      assert.strictEqual(yield* select([alice, bob]), "bob");
      assert.deepStrictEqual(electron.showMessageBox.mock.calls[0]?.[0]?.buttons, [
        "alice@example.com",
        "Bob (bob@example.com)",
        "Cancel",
      ]);

      electron.showMessageBox.mockResolvedValueOnce({ response: 2 });
      assert.isUndefined(yield* select([alice, bob]));
    }).pipe(Effect.provide(layerFor({}))),
  );
});
