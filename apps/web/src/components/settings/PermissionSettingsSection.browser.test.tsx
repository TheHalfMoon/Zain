import {
  type CoreGrantSummary,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@thehalfmoon/contracts";
import { StrictMode, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const state = vi.hoisted(() => {
  let settings: ServerSettings | null = null;
  let grantsSnapshot: {
    readonly grants: ReadonlyArray<CoreGrantSummary>;
    readonly loadError: string | null;
  } = { grants: [], loadError: null };
  const revokedIds: Array<string> = [];
  const patches: Array<ServerSettingsPatch> = [];
  const listeners = new Set<() => void>();
  return {
    patches,
    revokedIds,
    getSettings(fallback: ServerSettings): ServerSettings {
      return settings ?? fallback;
    },
    getGrantsSnapshot() {
      return grantsSnapshot;
    },
    setGrants(next: ReadonlyArray<CoreGrantSummary>) {
      grantsSnapshot = { grants: next, loadError: null };
      for (const listener of listeners) listener();
    },
    setSettings(next: ServerSettings) {
      settings = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset(initial: ServerSettings) {
      patches.length = 0;
      revokedIds.length = 0;
      grantsSnapshot = { grants: [], loadError: null };
      settings = initial;
      for (const listener of listeners) listener();
    },
  };
});

vi.mock(import("./coreGrantsClient"), async () => {
  const React = await import("react");
  return {
    refreshPersistentCoreGrants: async () => {},
    usePersistentCoreGrants: () =>
      React.useSyncExternalStore(
        state.subscribe,
        () => state.getGrantsSnapshot(),
        () => state.getGrantsSnapshot(),
      ),
    revokePersistentCoreGrant: async (request) => {
      if (request.grantId !== undefined) {
        state.revokedIds.push(request.grantId);
        state.setGrants(
          state.getGrantsSnapshot().grants.filter((entry) => entry.grantId !== request.grantId),
        );
      }
      return {
        revokedGrants: [],
        restartedSessionIds: ["session-1"],
        fencingEpoch: 2,
      };
    },
  };
});

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "all" },
    environments: [],
    connectedEnvironments: [],
    targets: [],
    target: null,
  })) as never,
}));

vi.mock(import("./useScopedSettings"), async (original) => {
  const React = await import("react");
  const { DEFAULT_SERVER_SETTINGS: defaults } = await import("@thehalfmoon/contracts");
  const { applyServerSettingsPatch } = await import("@thehalfmoon/shared/serverSettings");
  return {
    ...(await original()),
    useScopedSettings: (() =>
      React.useSyncExternalStore(state.subscribe, () => state.getSettings(defaults))) as never,
    useScopedSettingsMixed: () => false,
    useUpdateScopedSettings: () => (patch: ServerSettingsPatch) => {
      state.patches.push(patch);
      const current = state.getSettings(defaults);
      state.setSettings(applyServerSettingsPatch(current, patch));
    },
  };
});

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsSection: (({ title, children }: { title?: string; children: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  )) as never,
  SettingsRow: ({
    title,
    description,
    resetAction,
    control,
    children,
  }: {
    title: ReactNode;
    description?: ReactNode;
    resetAction?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {resetAction}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: (() => null) as never,
}));

import { PermissionSettingsSection } from "./PermissionSettingsSection";

describe("PermissionSettingsSection browser", () => {
  it("supports Manual/Auto/Skip without full-access and updates built-in and custom rules", async () => {
    state.reset(DEFAULT_SERVER_SETTINGS);

    await using screen = await render(
      <StrictMode>
        <PermissionSettingsSection />
      </StrictMode>,
    );

    const modeTrigger = screen.getByRole("combobox", { name: "Core permission mode" });
    await expect.element(modeTrigger).toHaveTextContent("Manual (Supervised)");

    await userEvent.click(modeTrigger);
    await expect.element(page.getByRole("option", { name: /Manual \(Supervised\)/ })).toBeVisible();
    await expect
      .element(page.getByRole("option", { name: /Auto \(Workspace edits\)/ }))
      .toBeVisible();
    await expect
      .element(page.getByRole("option", { name: /Skip routine prompts \(Core-mediated\)/ }))
      .toBeVisible();
    expect(page.getByRole("option", { name: /Full access/i }).query()).toBeNull();

    await userEvent.click(
      page.getByRole("option", { name: /Skip routine prompts \(Core-mediated\)/ }),
    );
    expect(state.patches).toContainEqual({
      corePermissionMode: "skip",
      defaultRuntimeMode: "auto",
    });

    await userEvent.click(screen.getByRole("combobox", { name: "Git push permission" }));
    await userEvent.click(page.getByRole("option", { name: "Needs approval" }));
    expect(state.patches.at(-1)).toEqual({
      permissionToolRules: [
        {
          id: "builtin:git_push",
          toolId: "git_push",
          effectClassPrefix: "git.push",
          effect: "ask",
        },
      ],
    });

    await screen.getByRole("textbox", { name: "Custom rule effect prefix" }).fill("process.spawn");
    await screen.getByRole("textbox", { name: "Custom rule target filter" }).fill("rm -rf");
    await userEvent.click(screen.getByRole("button", { name: "Add permission rule" }));

    const latestPatch = state.patches.at(-1);
    expect(latestPatch?.permissionToolRules).toHaveLength(2);
    expect(latestPatch?.permissionToolRules?.[1]).toMatchObject({
      toolId: "custom",
      effectClassPrefix: "process.spawn",
      targetContains: "rm -rf",
      effect: "ask",
    });
  });

  it("renders standing persistent grants and revokes one on click", async () => {
    state.reset(DEFAULT_SERVER_SETTINGS);
    state.setGrants([
      {
        grantId: "grant-pers-ui-1",
        logicalOperationId: "op-pers-ui-1",
        projectId: "proj-ui",
        effectClass: "provider.grant.shell.exec",
        exactTarget: "pnpm test",
        principalId: "claude:session:s1",
        missionId: "m-ui",
        scope: "persistent",
        approvalLevel: "A2",
        fencingEpoch: 1,
        dispatchedCount: 1,
        consumedChildCount: 0,
        revoked: false,
        createdSeq: 10,
      },
    ]);

    await using screen = await render(
      <StrictMode>
        <PermissionSettingsSection />
      </StrictMode>,
    );

    await expect.element(screen.getByText("shell.exec: pnpm test")).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "Revoke persistent grant grant-pers-ui-1" }),
    );
    expect(state.revokedIds).toEqual(["grant-pers-ui-1"]);
    await expect.element(screen.getByText("No active persistent grants.")).toBeVisible();
  });
});
