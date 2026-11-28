import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import * as ClaudeResetCredits from "./claudeResetCredits.ts";

const NOW = Date.parse("2026-09-22T12:00:00.000Z");
const grant = (overrides: Record<string, unknown>) => ({
  id: "grant_a",
  resets_left: 1,
  usable_now: true,
  ...overrides,
});

const makeTrackedCredentialsFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  yield* fs.writeFileString(
    path.join(directory, ".credentials.json"),
    '{"claudeAiOauth":{"accessToken":"oauth-token"}}',
  );
  const accountConfigPath = path.join(directory, ".claude.json");
  yield* fs.writeFileString(accountConfigPath, '{"oauthAccount":{"organizationUuid":"org-1"}}');

  const accessedPaths: string[] = [];
  const recordPath = (targetPath: string): void => {
    accessedPaths.push(targetPath);
  };
  const auditedFs: FileSystem.FileSystem = {
    ...fs,
    access: (targetPath, options) => {
      recordPath(targetPath);
      return fs.access(targetPath, options);
    },
    exists: (targetPath) => {
      recordPath(targetPath);
      return fs.exists(targetPath);
    },
    open: (targetPath, options) => {
      recordPath(targetPath);
      return fs.open(targetPath, options);
    },
    readFile: (targetPath) => {
      recordPath(targetPath);
      return fs.readFile(targetPath);
    },
    readFileString: (targetPath, encoding) => {
      recordPath(targetPath);
      return fs.readFileString(targetPath, encoding);
    },
    stat: (targetPath) => {
      recordPath(targetPath);
      return fs.stat(targetPath);
    },
  };

  return { configDir: directory, accountConfigPath, accessedPaths, auditedFs };
});

describe("claudeResetCreditsToContract", () => {
  it("counts live grants and pins the next usable one", () => {
    expect(
      ClaudeResetCredits.claudeResetCreditsToContract(
        {
          eligible: true,
          next_grant_id: "grant_a",
          grants: [
            grant({ resets_left: 2, ends_at: "2026-10-01T00:00:00Z" }),
            grant({ id: "paused", paused: true }),
            grant({ id: "expired", ends_at: "2026-09-01T00:00:00Z" }),
            grant({ id: "garbled", ends_at: "not a date" }),
            grant({ id: "date_only", ends_at: "2026-10-01" }),
            grant({ id: "impossible", ends_at: "2027-02-30T00:00:00Z" }),
            grant({ id: "empty", ends_at: "" }),
            grant({ id: "Not Valid" }),
            grant({ id: "grant_b", resets_left: 3, usable_now: false }),
          ],
        },
        NOW,
      ),
    ).toEqual({
      availableCount: 2,
      nextCreditId: "grant_a",
      nextExpiresAt: "2026-10-01T00:00:00.000Z",
    });
  });

  it("offers nothing to redeem without a usable next grant or an eligible account", () => {
    expect(
      ClaudeResetCredits.claudeResetCreditsToContract(
        { eligible: true, next_grant_id: "grant_a", grants: [grant({ usable_now: false })] },
        NOW,
      ),
    ).toEqual({ availableCount: 0 });
    expect(
      ClaudeResetCredits.claudeResetCreditsToContract({ eligible: true, grants: [grant({})] }, NOW),
    ).toEqual({
      availableCount: 0,
    });
    expect(
      ClaudeResetCredits.claudeResetCreditsToContract(
        { eligible: false, grants: [grant({})] },
        NOW,
      ),
    ).toBeUndefined();
    expect(ClaudeResetCredits.claudeResetCreditsToContract(undefined, NOW)).toBeUndefined();
  });
});

effectIt.layer(NodeServices.layer)("readClaudeResetCredits (T7 no-read enforcement)", (it) => {
  it.effect("returns undefined without reading .credentials.json", () =>
    Effect.gen(function* () {
      const { configDir, accessedPaths, auditedFs } = yield* makeTrackedCredentialsFixture;
      const credits = yield* ClaudeResetCredits.readClaudeResetCredits(configDir, "2.1.0").pipe(
        Effect.provideService(FileSystem.FileSystem, auditedFs),
      );
      expect(credits).toBeUndefined();
      expect(accessedPaths.some((p) => p.endsWith(".credentials.json"))).toBe(false);
    }),
  );
});

effectIt.layer(NodeServices.layer)("consumeClaudeResetCredit (T7 no-read enforcement)", (it) => {
  it.effect("fails closed as signedOut without reading .credentials.json", () =>
    Effect.gen(function* () {
      const { configDir, accountConfigPath, accessedPaths, auditedFs } =
        yield* makeTrackedCredentialsFixture;
      const result = yield* ClaudeResetCredits.consumeClaudeResetCredit({
        configDir,
        accountConfigPath,
        version: "2.1.0",
        grantId: "grant_a",
        requestId: "r-1",
      }).pipe(Effect.provideService(FileSystem.FileSystem, auditedFs), Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.reason).toBe("signedOut");
        expect(ClaudeResetCredits.isSettledClaudeResetCreditFailure(result.failure)).toBe(true);
      }
      expect(accessedPaths.some((p) => p.endsWith(".credentials.json"))).toBe(false);
    }),
  );

  it.effect("refuses malformed ids before failing closed", () =>
    Effect.gen(function* () {
      const { configDir, accountConfigPath, accessedPaths, auditedFs } =
        yield* makeTrackedCredentialsFixture;
      for (const ids of [
        { grantId: "Bad Grant", requestId: "r-1" },
        { grantId: "grant_a", requestId: "has space" },
      ]) {
        const result = yield* ClaudeResetCredits.consumeClaudeResetCredit({
          configDir,
          accountConfigPath,
          version: "2.1.0",
          ...ids,
        }).pipe(Effect.provideService(FileSystem.FileSystem, auditedFs), Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.reason).toBe("malformedCredit");
        }
      }
      expect(accessedPaths.some((p) => p.endsWith(".credentials.json"))).toBe(false);
    }),
  );
});
