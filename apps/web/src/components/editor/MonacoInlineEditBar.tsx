import { CheckIcon, Loader2Icon, SparklesIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { requestEditorInlineEdit } from "./editorCompletionClient";

export interface MonacoInlineEditBarProps {
  readonly cwd: string;
  readonly relativePath: string;
  readonly languageId: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly selectionText: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly onAcceptReplacement: (replacement: string) => void;
  readonly onClose: () => void;
}

export function MonacoInlineEditBar({
  cwd,
  relativePath,
  languageId,
  startLine,
  endLine,
  selectionText,
  prefix,
  suffix,
  onAcceptReplacement,
  onClose,
}: MonacoInlineEditBarProps) {
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<{
    readonly replacement: string;
    readonly latencyMs: number;
    readonly model: string;
  } | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- abort any in-flight inline-edit fetch on unmount or target change
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  const handleGenerate = async () => {
    const trimmed = instruction.trim();
    if (!trimmed || busy) return;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setBusy(true);
    setError(null);
    setProposal(null);
    try {
      const result = await requestEditorInlineEdit(
        {
          cwd,
          relativePath,
          languageId,
          prefix,
          selection: selectionText,
          suffix,
          instruction: trimmed,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setProposal({
        replacement: result.replacement,
        latencyMs: result.latencyMs,
        model: result.model,
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Inline edit failed.");
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        setBusy(false);
      }
    }
  };

  const handleCancelOrClose = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    onClose();
  };

  const removedBlock = selectionText
    .split(/\r?\n/u)
    .map((line) => `- ${line}`)
    .join("\n");
  const addedBlock = proposal
    ? proposal.replacement
        .split(/\r?\n/u)
        .map((line) => `+ ${line}`)
        .join("\n")
    : "";

  return (
    <div
      data-testid="monaco-inline-edit-bar"
      className="zain-inline-edit-bar shrink-0 border-b border-border/80 bg-muted/40 px-3 py-2"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          handleCancelOrClose();
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground">
          <SparklesIcon className="size-3" />
          Inline Edit · Lines {startLine}-{endLine}
        </span>
        <form
          className="flex min-w-48 flex-1 items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void handleGenerate();
          }}
        >
          <Input
            autoFocus
            size="compact"
            font="mono"
            aria-label="Inline edit instruction"
            placeholder="Describe change for selected lines (Enter to generate, Esc to close)"
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            disabled={busy}
          />
          <Button
            size="xs"
            type="submit"
            data-testid="inline-edit-submit"
            disabled={busy || instruction.trim().length === 0}
          >
            {busy ? <Loader2Icon className="mr-1 size-3 animate-spin" /> : null}
            Generate
          </Button>
          <Button
            size="xs"
            type="button"
            variant="ghost-muted"
            data-testid="inline-edit-close"
            onClick={handleCancelOrClose}
          >
            <XIcon className="size-3.5" />
          </Button>
        </form>
      </div>

      {error ? (
        <p className="mt-1.5 text-2xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      {proposal ? (
        <div
          data-testid="inline-edit-diff-preview"
          className="zain-inline-edit-diff mt-2 rounded border border-border bg-background p-2"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2 text-2xs text-muted-foreground">
            <span>
              Proposed diff · {proposal.model} · {proposal.latencyMs} ms
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                type="button"
                variant="outline"
                data-testid="inline-edit-reject"
                onClick={handleCancelOrClose}
              >
                <XIcon className="mr-1 size-3" />
                Reject
              </Button>
              <Button
                size="xs"
                type="button"
                data-testid="inline-edit-accept"
                onClick={() => onAcceptReplacement(proposal.replacement)}
              >
                <CheckIcon className="mr-1 size-3" />
                Accept
              </Button>
            </div>
          </div>
          <pre className="max-h-40 overflow-auto rounded bg-muted/30 p-1.5 font-mono text-2xs leading-relaxed">
            <div className="zain-inline-diff-del whitespace-pre">{removedBlock}</div>
            <div className="zain-inline-diff-add whitespace-pre">{addedBlock}</div>
          </pre>
        </div>
      ) : null}
    </div>
  );
}
