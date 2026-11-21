// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// Seed packaged ZAIN_HOME with the in-tree Replay (dev) ACP agent — no new production provider.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";

export const DEV_REPLAY_INSTANCE_ID = "devReplay";
export const DEV_REPLAY_DISPLAY_NAME = "Replay (dev)";
/** Default scenario model id from SCENARIOS in dev-replay-agent.ts */
export const DEV_REPLAY_DEFAULT_MODEL = "showcase";
/** J06 scenario: writes a.txt/b.txt/c.txt during the turn so DiffPanel binds CheckpointDiffFileActions. */
export const DEV_REPLAY_MULTI_FILE_WRITES_MODEL = "multi-file-writes";
export const DEV_REPLAY_MULTI_FILE_WRITES_LABEL = "Multi-file writes";
/** Fixture project id from scripts/fixtures/desktop-launch/statev2.sqlite */
export const JOURNEY_FIXTURE_PROJECT_ID = "launch-check-project";
/** Distinctive assistant text from apps/server/scripts/dev-replay/showcase_transcript.ndjson */
export const SHOWCASE_ASSISTANT_MARKER = "This turn is a replay";
/** Earlier assistant chunk — proves the agent streamed before the edit permission. */
export const SHOWCASE_ASSISTANT_EARLY_MARKER = "clamp helper";
/** Distinctive assistant text from multi_file_writes_transcript.ndjson */
export const MULTI_FILE_WRITES_ASSISTANT_MARKER = "J06 multi-file write replay";
export const MULTI_FILE_WRITES_ASSISTANT_EARLY_MARKER = "Updating three fixture files";

export function resolveRepoRoot(fromDir = import.meta.dirname): string {
  // scripts/journeys/lib → repo root
  return NodePath.resolve(fromDir, "../../..");
}

export function resolveDevReplayAgentPath(repoRoot = resolveRepoRoot()): string {
  return NodePath.join(repoRoot, "apps/server/scripts/dev-replay-agent.ts");
}

function resolveNodeCommand(): string {
  const fromEnv = process.env.NODE_BINARY ?? process.env.NODE;
  if (fromEnv && NodeFS.existsSync(fromEnv)) return fromEnv;
  try {
    const which = HostProcess.Platform.defaultValue() === "win32" ? "where" : "which";
    const out = NodeChildProcess.execFileSync(which, ["node"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (out) return out;
  } catch {
    // fall through
  }
  return "node";
}

/** Writes userdata/settings.json registering checkout apps/server/scripts/dev-replay-agent.ts. */
export function seedReplayProviderSettings(options: {
  readonly zainHome: string;
  readonly repoRoot?: string;
}): { readonly agentPath: string; readonly settingsPath: string } {
  const repoRoot = options.repoRoot ?? resolveRepoRoot();
  const agentPath = resolveDevReplayAgentPath(repoRoot);
  if (!NodeFS.existsSync(agentPath)) {
    throw new Error(`dev-replay-agent.ts missing at ${agentPath}`);
  }

  const userdata = NodePath.join(options.zainHome, "userdata");
  NodeFS.mkdirSync(userdata, { recursive: true });
  const settingsPath = NodePath.join(userdata, "settings.json");

  let existing: Record<string, unknown> = {};
  if (NodeFS.existsSync(settingsPath)) {
    try {
      existing = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    } catch {
      existing = {};
    }
  }

  const priorInstances = (existing.providerInstances as Record<string, unknown> | undefined) ?? {};
  const providerInstances = {
    ...priorInstances,
    [DEV_REPLAY_INSTANCE_ID]: {
      displayName: DEV_REPLAY_DISPLAY_NAME,
      driver: "acpRegistry",
      config: {
        source: "local",
        commandPath: resolveNodeCommand(),
        commandArgs: [agentPath],
      },
    },
  };

  // Point the fixture project at Showcase so turns do not fall through to Codex.
  const priorOverrides =
    (existing.projectSettingsOverrides as Record<string, Record<string, unknown>> | undefined) ??
    {};
  const priorProject = priorOverrides[JOURNEY_FIXTURE_PROJECT_ID] ?? {};
  const projectSettingsOverrides = {
    ...priorOverrides,
    [JOURNEY_FIXTURE_PROJECT_ID]: {
      ...priorProject,
      defaultModelSelection: {
        instanceId: DEV_REPLAY_INSTANCE_ID,
        model: DEV_REPLAY_DEFAULT_MODEL,
      },
    },
  };

  const next = { ...existing, providerInstances, projectSettingsOverrides };
  NodeFS.writeFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(
    `JOURNEY_REPLAY_PROVIDER seeded settings=${settingsPath} agent=${agentPath} instance=${DEV_REPLAY_INSTANCE_ID} model=${DEV_REPLAY_DEFAULT_MODEL}`,
  );
  return { agentPath, settingsPath };
}
