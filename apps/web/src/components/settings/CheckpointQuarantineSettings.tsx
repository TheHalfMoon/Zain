import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@thehalfmoon/client-runtime/state/runtime";
import type { CheckpointQuarantineListing } from "@thehalfmoon/contracts";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useState } from "react";

import { useActiveProjectTarget } from "../../hooks/useActiveProjectTarget";
import { formatBytes } from "../../lib/formatBytes";
import { useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  parseQuarantineEntryKey,
  quarantineEntryKey,
  quarantineListingSummary,
  resolveQuarantineWorkspaceTarget,
  totalQuarantineEntryCount,
  type QuarantineWorkspaceTarget,
} from "./CheckpointQuarantineSettings.logic";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

function useQuarantineWorkspaceTarget(): QuarantineWorkspaceTarget | null {
  const activeThread = useActiveProjectTarget();
  const projects = useProjects();
  const settingsScope = useOptionalSettingsScope();

  const active: QuarantineWorkspaceTarget | null = activeThread
    ? {
        environmentId: activeThread.environmentId,
        cwd: activeThread.cwd,
        projectName: activeThread.projectName,
      }
    : null;

  let scopedMember: QuarantineWorkspaceTarget | null = null;
  if (
    settingsScope &&
    (settingsScope.scope.kind === "project" || settingsScope.scope.kind === "checkout")
  ) {
    const member = settingsScope.scope.members[0];
    if (member) {
      scopedMember = {
        environmentId: member.environmentId,
        cwd: member.workspaceRoot,
        projectName: settingsScope.scope.group.displayName,
      };
    }
  }

  const soleProject: QuarantineWorkspaceTarget | null =
    projects.length === 1
      ? {
          environmentId: projects[0]!.environmentId,
          cwd: projects[0]!.workspaceRoot,
          projectName: projects[0]!.title,
        }
      : null;

  return resolveQuarantineWorkspaceTarget({ active, scopedMember, soleProject });
}

export function CheckpointQuarantineSettingsSection() {
  const active = useQuarantineWorkspaceTarget();
  const [listings, setListings] = useState<ReadonlyArray<CheckpointQuarantineListing> | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<"list" | "restore" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const listQuarantines = useAtomCommand(vcsEnvironment.listCheckpointQuarantines, {
    reportFailure: false,
  });
  const restoreEntry = useAtomCommand(vcsEnvironment.restoreCheckpointQuarantineEntry, {
    reportFailure: false,
  });
  const canRestore = useAtomValue(
    vcsEnvironment.restoreCheckpointQuarantineEntry.permissionAtom(active?.environmentId ?? null),
  );

  const loadListings = async () => {
    if (!active) return;
    const result = await listQuarantines({
      environmentId: active.environmentId,
      input: { cwd: active.cwd },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setError(String(squashAtomCommandFailure(result)));
        setListings(null);
      }
      return;
    }
    setListings(result.value.quarantines);
    setSelectedKey(null);
  };

  const refresh = async () => {
    if (!active || busy !== null) return;
    setBusy("list");
    setError(null);
    try {
      await loadListings();
    } finally {
      setBusy(null);
    }
  };

  const restore = async () => {
    if (!active || selectedKey === null || busy !== null || !canRestore) return;
    const selection = parseQuarantineEntryKey(selectedKey);
    if (selection === null) return;
    setBusy("restore");
    setError(null);
    try {
      const result = await restoreEntry({
        environmentId: active.environmentId,
        input: {
          cwd: active.cwd,
          quarantineDirectory: selection.quarantineDirectory,
          relativePath: selection.relativePath,
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          setError(String(squashAtomCommandFailure(result)));
        }
        return;
      }
      toastManager.add({
        type: "success",
        title: "Restored quarantined file",
        description: result.value.restoredPath,
      });
      setBusy("list");
      await loadListings();
    } finally {
      setBusy(null);
    }
  };

  const entryCount = listings === null ? 0 : totalQuarantineEntryCount(listings);

  return (
    <SettingsSection
      id={searchableSetting("checkpoint-quarantine").id}
      title="Checkpoint quarantine"
      headerAction={
        active ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            onClick={() => void refresh()}
            disabled={busy !== null}
            aria-label="Refresh checkpoint quarantines"
          >
            <RefreshIcon refreshing={busy === "list"} />
          </Button>
        ) : null
      }
    >
      <div className="grid gap-3 px-4 py-3">
        <p className="text-sm text-muted-foreground">
          Files removed during a checkpoint restore are kept here so you can copy one back into the
          active workspace.
        </p>
        {active === null ? (
          <p className="text-sm text-muted-foreground">
            Open a project thread, or select a project in the settings scope, to list quarantines
            for that workspace.
          </p>
        ) : (
          <>
            <p className="truncate text-xs text-muted-foreground">
              {active.projectName} · {active.cwd}
            </p>
            {listings === null && busy !== "list" ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void refresh()}
                disabled={busy !== null}
              >
                List quarantines
              </Button>
            ) : null}
            {busy === "list" && listings === null ? (
              <p className="text-sm text-muted-foreground">Loading quarantines…</p>
            ) : null}
            {listings !== null && entryCount === 0 ? (
              <p className="text-sm text-muted-foreground">
                No quarantined files for this workspace.
              </p>
            ) : null}
            {listings !== null && entryCount > 0 ? (
              <ul className="grid gap-4">
                {listings.map((listing) => (
                  <li key={listing.quarantineDirectory} className="grid gap-2">
                    <div className="text-xs text-muted-foreground">
                      {quarantineListingSummary(listing)}
                    </div>
                    <ul className="grid gap-1">
                      {listing.entries.map((entry) => {
                        const key = quarantineEntryKey(
                          listing.quarantineDirectory,
                          entry.relativePath,
                        );
                        const selected = selectedKey === key;
                        return (
                          <li key={key}>
                            <button
                              type="button"
                              className={
                                selected
                                  ? "flex w-full items-baseline justify-between gap-3 border-b border-foreground/20 py-1.5 text-left text-sm"
                                  : "flex w-full items-baseline justify-between gap-3 border-b border-transparent py-1.5 text-left text-sm text-muted-foreground hover:text-foreground"
                              }
                              aria-pressed={selected}
                              onClick={() => setSelectedKey(key)}
                            >
                              <span className="min-w-0 truncate">{entry.relativePath}</span>
                              <span className="shrink-0 text-xs tabular-nums">
                                {formatBytes(entry.bytes)}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </li>
                ))}
              </ul>
            ) : null}
            {selectedKey !== null ? (
              <div>
                <Button
                  size="sm"
                  onClick={() => void restore()}
                  disabled={busy !== null || !canRestore}
                >
                  {busy === "restore" ? "Restoring…" : "Restore selected file"}
                </Button>
                {!canRestore ? (
                  <p className="mt-2 text-xs text-muted-foreground">
                    Source control write access is required to restore a file.
                  </p>
                ) : null}
              </div>
            ) : null}
            {error ? <p className="text-sm text-destructive">{error}</p> : null}
          </>
        )}
      </div>
    </SettingsSection>
  );
}
