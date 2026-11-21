import { CheckIcon, Undo2Icon, XIcon } from "lucide-react";
import type { FileDiffMetadata } from "@pierre/diffs";
import { type MouseEvent } from "react";

import { resolveFileDiffPath } from "~/lib/diffRendering";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  hunkActionLabels,
  isAccepted,
  type CheckpointAcceptKey,
} from "./checkpointSelectionActions.logic";

export interface CheckpointDiffFileActionsProps {
  readonly fileDiff: FileDiffMetadata;
  readonly accepted: ReadonlySet<string>;
  readonly busyPath: string | null;
  readonly canWrite: boolean;
  readonly onAccept: (selection: CheckpointAcceptKey) => void;
  readonly onReject: (selection: CheckpointAcceptKey) => void;
}

export function CheckpointDiffFileActions({
  fileDiff,
  accepted,
  busyPath,
  canWrite,
  onAccept,
  onReject,
}: CheckpointDiffFileActionsProps) {
  const relativePath = resolveFileDiffPath(fileDiff);
  const hunkLabels = hunkActionLabels(fileDiff.hunks.length);
  const fileAccepted = isAccepted(accepted, { kind: "file", relativePath });
  const busy = busyPath === relativePath;
  const disabled = !canWrite || busy;

  const stop = (event: MouseEvent) => {
    event.stopPropagation();
  };

  return (
    <span
      data-checkpoint-diff-actions=""
      className="ms-1 inline-flex shrink-0 items-center gap-0.5"
      onClick={stop}
      onMouseDown={stop}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              size="icon-micro"
              variant="ghost"
              aria-label={
                fileAccepted
                  ? `Accepted ${relativePath} (left on disk)`
                  : `Accept ${relativePath} (leave current bytes)`
              }
              disabled={disabled || fileAccepted}
              onClick={() => onAccept({ kind: "file", relativePath })}
            />
          }
        >
          <CheckIcon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup side="top">
          {fileAccepted ? "Accepted: left on disk" : "Accept: leave current bytes"}
        </TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              size="icon-micro"
              variant="ghost"
              aria-label={`Reject ${relativePath}`}
              disabled={disabled}
              onClick={() => onReject({ kind: "file", relativePath })}
            />
          }
        >
          <XIcon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup side="top">Reject file: restore from checkpoint</TooltipPopup>
      </Tooltip>
      {hunkLabels.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                size="icon-micro"
                variant="ghost"
                aria-label={`Hunk actions for ${relativePath}`}
                aria-haspopup="menu"
              />
            }
            disabled={disabled}
            title="Hunk accept / reject"
          >
            <Undo2Icon className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            {hunkLabels.map((entry) => {
              const hunkKey = {
                kind: "hunk" as const,
                relativePath,
                hunkIndex: entry.hunkIndex,
              };
              const hunkAccepted = isAccepted(accepted, hunkKey);
              return (
                <DropdownMenuItem
                  key={`reject-${entry.hunkIndex}`}
                  disabled={disabled || hunkAccepted}
                  onClick={() => onReject(hunkKey)}
                >
                  {hunkAccepted ? `${entry.label} (accepted)` : entry.label}
                </DropdownMenuItem>
              );
            })}
            <DropdownMenuSeparator />
            {hunkLabels.map((entry) => {
              const hunkKey = {
                kind: "hunk" as const,
                relativePath,
                hunkIndex: entry.hunkIndex,
              };
              const hunkAccepted = isAccepted(accepted, hunkKey);
              const label =
                hunkLabels.length === 1
                  ? "Accept hunk: leave bytes"
                  : `Accept hunk ${entry.hunkIndex + 1}: leave bytes`;
              return (
                <DropdownMenuItem
                  key={`accept-${entry.hunkIndex}`}
                  disabled={disabled || hunkAccepted}
                  onClick={() => onAccept(hunkKey)}
                >
                  {hunkAccepted ? `${label} (done)` : label}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </span>
  );
}
