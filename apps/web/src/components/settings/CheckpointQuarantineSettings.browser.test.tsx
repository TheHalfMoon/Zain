import { RegistryProvider } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@thehalfmoon/contracts";
import { Atom } from "effect/reactivity";
import { StrictMode, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const state = vi.hoisted(() => {
  const canRestore = Atom.make(true);
  return {
    active: {
      environmentId: EnvironmentId.make("env-1"),
      cwd: "/repo",
      projectName: "Demo",
      threadRef: {
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("thread-1"),
      },
    } as null | {
      environmentId: EnvironmentId;
      cwd: string;
      projectName: string;
      threadRef: { environmentId: EnvironmentId; threadId: ThreadId };
    },
    canRestore,
    list: vi.fn(),
    restore: vi.fn(),
  };
});

vi.mock(import("../../hooks/useActiveProjectTarget"), async (original) => ({
  ...(await original()),
  useActiveProjectTarget: () => state.active,
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useOptionalSettingsScope: () => null,
}));

vi.mock("../../state/vcs", () => ({
  vcsEnvironment: {
    listCheckpointQuarantines: { kind: "list" },
    restoreCheckpointQuarantineEntry: {
      kind: "restore",
      permissionAtom: () => state.canRestore,
    },
  },
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { kind?: string }) =>
    command.kind === "list" ? state.list : state.restore) as never,
}));

vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: vi.fn() } };
});

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsSection: (({
    title,
    children,
    headerAction,
  }: {
    title?: string;
    children: ReactNode;
    headerAction?: ReactNode;
  }) => (
    <section>
      <h2>{title}</h2>
      {headerAction}
      {children}
    </section>
  )) as never,
}));

import { CheckpointQuarantineSettingsSection } from "./CheckpointQuarantineSettings";

describe("checkpoint quarantine settings", () => {
  it("lists quarantines and restores the selected entry", async () => {
    state.active = {
      environmentId: EnvironmentId.make("env-1"),
      cwd: "/repo",
      projectName: "Demo",
      threadRef: {
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("thread-1"),
      },
    };
    const listed = {
      _tag: "Success" as const,
      value: {
        quarantines: [
          {
            createdAt: "2026-11-21T12:00:00.000Z",
            workspaceCwd: "/repo",
            checkpointRef: "refs/zain/checkpoints/demo",
            quarantineDirectory: "/repo/.git/zain-checkpoint-quarantine/stamp",
            entries: [
              {
                relativePath: "notes.txt",
                quarantinePath: "/repo/.git/zain-checkpoint-quarantine/stamp/notes.txt",
                bytes: 12,
              },
            ],
          },
        ],
      },
    };
    state.list
      .mockReset()
      .mockResolvedValueOnce(listed)
      .mockResolvedValue({ _tag: "Success", value: { quarantines: [] } });
    state.restore.mockReset().mockResolvedValue({
      _tag: "Success",
      value: { restoredPath: "/repo/notes.txt" },
    });

    await using _screen = await render(
      <StrictMode>
        <RegistryProvider>
          <CheckpointQuarantineSettingsSection />
        </RegistryProvider>
      </StrictMode>,
    );

    await userEvent.click(page.getByRole("button", { name: "List quarantines" }));
    expect(state.list).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("env-1"),
      input: { cwd: "/repo" },
    });
    await expect.element(page.getByRole("button", { name: /notes\.txt/ })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: /notes\.txt/ }));
    await userEvent.click(page.getByRole("button", { name: "Restore selected file" }));
    expect(state.restore).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("env-1"),
      input: {
        cwd: "/repo",
        quarantineDirectory: "/repo/.git/zain-checkpoint-quarantine/stamp",
        relativePath: "notes.txt",
      },
    });
  });
});
