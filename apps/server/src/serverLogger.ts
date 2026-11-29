import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as SharedObservability from "@thehalfmoon/shared/observability";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redactable from "effect/Redactable";
import * as References from "effect/References";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpLogger from "effect/observability/OtlpLogger";

import * as ServerConfig from "./config.ts";

function redactLogValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof value === "string") {
    return SharedObservability.redactSensitiveCredentials(value);
  }
  if (typeof value !== "object" || value === null || depth >= 6) {
    return value;
  }
  if (Redactable.isRedactable(value)) {
    return value;
  }
  if (Cause.isCause(value)) {
    return SharedObservability.redactCauseCredentials(value);
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);
  if (value instanceof Error) {
    const scrubbedMessage = SharedObservability.redactSensitiveCredentials(value.message);
    const scrubbedStack =
      value.stack === undefined
        ? undefined
        : SharedObservability.redactSensitiveCredentials(value.stack);
    if (
      scrubbedMessage === value.message &&
      scrubbedStack === value.stack &&
      value.cause === undefined
    ) {
      return value;
    }
    const clone = new Error(scrubbedMessage, {
      cause: value.cause === undefined ? undefined : redactLogValue(value.cause, seen, depth + 1),
    });
    clone.name = value.name;
    if (scrubbedStack !== undefined) clone.stack = scrubbedStack;
    return clone;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const mapped = redactLogValue(item, seen, depth + 1);
      if (mapped !== item) changed = true;
      return mapped;
    });
    return changed ? next : value;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return value;
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  let changed = false;
  for (const descriptor of Object.values(descriptors)) {
    if ("value" in descriptor) {
      const next = redactLogValue(descriptor.value, seen, depth + 1);
      if (next !== descriptor.value) {
        descriptor.value = next;
        changed = true;
      }
    }
  }
  return changed ? Object.create(prototype, descriptors) : value;
}

// HTTP errors, logs, and spans must never emit URL tickets, DPoP proofs, API keys, or bearer tokens.
export const redactingCredentials = <Output>(logger: Logger.Logger<unknown, Output>) =>
  Logger.make<unknown, Output>((options) => {
    const rawAnnotations = options.fiber.getRef(References.CurrentLogAnnotations);
    let annotationsChanged = false;
    const nextAnnotations: Record<string, unknown> = {};
    for (const key of Object.keys(rawAnnotations)) {
      const currentVal = rawAnnotations[key];
      const nextVal = redactLogValue(currentVal);
      if (nextVal !== currentVal) annotationsChanged = true;
      nextAnnotations[key] = nextVal;
    }
    const prevContext = options.fiber.context;
    if (annotationsChanged) {
      options.fiber.setContext(
        Context.add(prevContext, References.CurrentLogAnnotations, nextAnnotations),
      );
    }
    try {
      return logger.log({
        ...options,
        message: redactLogValue(options.message),
        cause: SharedObservability.redactCauseCredentials(options.cause),
      });
    } finally {
      if (annotationsChanged) {
        options.fiber.setContext(prevContext);
      }
    }
  });

// consolePretty collapses Cause fields via util.inspect; render them with Cause.pretty like standalone arguments.
const consolePretty = (): Logger.Logger<unknown, void> => {
  const pretty = redactingCredentials(Logger.consolePretty());
  return Logger.make((options) =>
    pretty.log({
      ...options,
      message: Array.isArray(options.message)
        ? options.message.map(prettyCauseFields)
        : prettyCauseFields(options.message),
    }),
  );
};

function prettyCauseFields(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  // A message with its own redaction hook already decides how it prints.
  if (Redactable.isRedactable(value)) return value;
  // Copy descriptors to preserve symbols without invoking getters.
  const descriptors = Object.getOwnPropertyDescriptors(value);
  let changed = false;
  for (const descriptor of Object.values(descriptors)) {
    if ("value" in descriptor && Cause.isCause(descriptor.value)) {
      descriptor.value = Cause.pretty(descriptor.value);
      changed = true;
    }
  }
  return changed ? Object.create(prototype, descriptors) : value;
}

export const layer = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const hostName = yield* HostProcess.Hostname;
  const layerMinimumLogLevel = Layer.succeed(References.MinimumLogLevel, config.logLevel);

  const logs = config.otlpLogsExport;
  const otlpLogger =
    config.otlpLogsUrl === undefined
      ? undefined
      : OtlpLogger.make({
          url: config.otlpLogsUrl,
          exportInterval: `${logs.exportIntervalMs} millis`,
          headers: logs.headers,
          resource: ServerConfig.otlpResource(config, hostName),
        }).pipe(Effect.map(redactingCredentials));

  // Logger.layer replaces the whole set; name every logger here.
  // OTLP includes traced messages as log records, so also using tracerLogger would duplicate in-span exports.
  const layerLogger = Logger.layer(
    otlpLogger === undefined
      ? [consolePretty(), Logger.tracerLogger]
      : [consolePretty(), otlpLogger],
    { mergeWithExisting: false },
  ).pipe(
    Layer.provide(OtlpExporter.layerFlusher),
    Layer.provide(SharedObservability.layerOtlpSerialization(logs.protocol)),
  );

  return Layer.mergeAll(layerLogger, layerMinimumLogLevel);
}).pipe(Layer.unwrap);
