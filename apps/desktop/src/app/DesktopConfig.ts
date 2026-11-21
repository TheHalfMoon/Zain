import { OtlpHeadersFromString, OtlpProtocol } from "@thehalfmoon/shared/observability";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Option from "effect/Option";

const trimNonEmptyOption = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

const trimmedString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.flatMap(trimNonEmptyOption)));

const optionalBoolean = (name: string) =>
  Config.Boolean(name).pipe(Config.option, Config.map(Option.getOrElse(() => false)));

const commaSeparatedStrings = (name: string) =>
  trimmedString(name).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
      }),
    ),
  );

const DONOR_ENV_PREFIXES = ["T3" + "CODE_", "T3_", "ORCA_"] as const;

/** Q-02 coexistence: never inherit donor ambient env into Zain config resolution. */
export const stripDonorAmbientEnv = (
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !DONOR_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)),
    ),
  );

const compactEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(stripDonorAmbientEnv(env)).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );

export const DesktopConfig = Config.all({
  appDataDirectory: trimmedString("APPDATA"),
  xdgConfigHome: trimmedString("XDG_CONFIG_HOME"),
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  zainHome: trimmedString("ZAIN_HOME"),
  devServerUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option),
  appUserModelIdOverride: trimmedString("ZAIN_DESKTOP_APP_USER_MODEL_ID"),
  devRemoteZainServerEntryPath: trimmedString("ZAIN_DEV_REMOTE_SERVER_ENTRY_PATH"),
  configuredBackendPort: Config.Port("ZAIN_PORT").pipe(Config.option),
  commitHashOverride: trimmedString("ZAIN_COMMIT_HASH"),
  desktopLanHostOverride: trimmedString("ZAIN_DESKTOP_LAN_HOST"),
  desktopHttpsEndpointUrls: commaSeparatedStrings("ZAIN_DESKTOP_HTTPS_ENDPOINTS"),
  otlpTracesUrl: trimmedString("ZAIN_OTLP_TRACES_URL"),
  otlpMetricsUrl: trimmedString("ZAIN_OTLP_METRICS_URL"),
  otlpLogsUrl: trimmedString("ZAIN_OTLP_LOGS_URL"),
  otlpExportIntervalMs: Config.Int("ZAIN_OTLP_EXPORT_INTERVAL_MS").pipe(
    Config.withDefault(10_000),
  ),
  otlpHeaders: Config.schema(OtlpHeadersFromString, "ZAIN_OTLP_HEADERS").pipe(Config.option),
  otlpProtocol: Config.schema(OtlpProtocol, "ZAIN_OTLP_PROTOCOL").pipe(
    Config.withDefault("http/json"),
  ),
  desktopLauncherPath: trimmedString("ZAIN_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  // Q-03 / DEC-15: auto-update off by default until a Zain-hosted signed feed exists (F-04).
  disableAutoUpdate: Config.Boolean("ZAIN_DISABLE_AUTO_UPDATE").pipe(
    Config.option,
    Config.map(Option.getOrElse(() => true)),
  ),
  mockUpdates: optionalBoolean("ZAIN_DESKTOP_MOCK_UPDATES"),
  mockUpdateServerPort: Config.Port("ZAIN_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(
    Config.withDefault(3000),
  ),
});

export const layerTest = (env: Readonly<Record<string, string | undefined>>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: compactEnv(env) }));
