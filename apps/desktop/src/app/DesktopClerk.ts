import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Q-03: Clerk / T3 Connect relay auth is disabled for LOCAL_ONLY Zain builds.
// Keep a no-op service so desktop startup layers stay intact without bundling @clerk/*.

export class DesktopClerkBridgeInitializationError extends Schema.TaggedError<DesktopClerkBridgeInitializationError>()(
  "DesktopClerkBridgeInitializationError",
  {
    stateDir: Schema.String,
    isDevelopment: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Clerk bridge is disabled in LOCAL_ONLY Zain builds (state directory "${this.stateDir}").`;
  }
}

export class DesktopClerkBridgeCleanupError extends Schema.TaggedError<DesktopClerkBridgeCleanupError>()(
  "DesktopClerkBridgeCleanupError",
  {
    stateDir: Schema.String,
    isDevelopment: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Clerk bridge cleanup is a no-op in LOCAL_ONLY Zain builds (state directory "${this.stateDir}").`;
  }
}

export class DesktopClerk extends Context.Service<
  DesktopClerk,
  {
    readonly frontendApiHostname: Option.Option<string>;
    readonly configure: Effect.Effect<void>;
    readonly handleDeepLink: (url: string) => Effect.Effect<boolean>;
    readonly clearSession: Effect.Effect<void>;
  }
>()("@thehalfmoon/desktop/app/DesktopClerk") {}

export const desktopClerkFrontendApiHostname: Option.Option<string> = Option.none();

const make = Effect.succeed(
  DesktopClerk.of({
    frontendApiHostname: Option.none(),
    configure: Effect.void,
    handleDeepLink: Effect.fn("DesktopClerk.handleDeepLink")((_url: string) =>
      Effect.succeed(false),
    ),
    clearSession: Effect.void,
  }),
);

export const layer = Layer.effect(DesktopClerk, make);
