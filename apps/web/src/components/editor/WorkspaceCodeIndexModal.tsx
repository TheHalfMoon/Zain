import type {
  CodeIndexContextChunk,
  CodeIndexStatusResult,
  CodeIndexSymbol,
  CodeIndexTextMatch,
} from "@thehalfmoon/contracts";
import { Loader2Icon, RefreshCwIcon, SearchIcon, SparklesIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  fetchCodeIndexStatus,
  retrieveCodeIndexContext,
  searchCodeIndexSymbols,
  searchCodeIndexText,
  triggerCodeIndexBuild,
} from "./codeIndexClient";

type CodeIndexModalTab = "symbols" | "text" | "context";

export interface WorkspaceCodeIndexModalProps {
  readonly cwd: string;
  readonly activeRelativePath: string | null;
  readonly onSelectLocation: (relativePath: string, lineNumber: number) => void;
  readonly onClose: () => void;
}

export function WorkspaceCodeIndexModal({
  cwd,
  activeRelativePath,
  onSelectLocation,
  onClose,
}: WorkspaceCodeIndexModalProps) {
  const [tab, setTab] = useState<CodeIndexModalTab>("symbols");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<CodeIndexStatusResult | null>(null);
  const [symbols, setSymbols] = useState<ReadonlyArray<CodeIndexSymbol>>([]);
  const [matches, setMatches] = useState<ReadonlyArray<CodeIndexTextMatch>>([]);
  const [chunks, setChunks] = useState<ReadonlyArray<CodeIndexContextChunk>>([]);
  const [budgetSummary, setBudgetSummary] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [building, setBuilding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const requestSeqRef = useRef(0);

  const loadStatus = async () => {
    try {
      const next = await fetchCodeIndexStatus(cwd);
      setStatus(next);
    } catch {
      // Status indicator remains optional before initial index build.
    }
  };

  const executeQuery = async (activeTab: CodeIndexModalTab, searchQuery: string) => {
    const seq = ++requestSeqRef.current;
    const trimmed = searchQuery.trim();
    if (activeTab !== "symbols" && trimmed.length === 0) {
      setMatches([]);
      setChunks([]);
      setBudgetSummary(null);
      setBusy(false);
      setError(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (activeTab === "symbols") {
        const res = await searchCodeIndexSymbols({
          cwd,
          query: trimmed,
          limit: 60,
        });
        if (requestSeqRef.current !== seq) return;
        setSymbols(res.symbols);
        setSelectedIndex(0);
      } else if (activeTab === "text") {
        const res = await searchCodeIndexText({
          cwd,
          query: trimmed,
          limit: 60,
        });
        if (requestSeqRef.current !== seq) return;
        setMatches(res.matches);
        setSelectedIndex(0);
      } else {
        const res = await retrieveCodeIndexContext({
          cwd,
          query: trimmed,
          ...(activeRelativePath ? { activeFilePath: activeRelativePath } : {}),
          maxChunks: 6,
        });
        if (requestSeqRef.current !== seq) return;
        setChunks(res.chunks);
        setBudgetSummary(
          `${res.budgetTokensUsed} / ${res.budgetTokensLimit} tokens (${res.elapsedMs}ms)`,
        );
        setSelectedIndex(0);
      }
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : "Code index query failed.");
    } finally {
      if (requestSeqRef.current === seq) {
        setBusy(false);
      }
    }
  };

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- focuses input and fetches initial workspace index state on modal mount
  useEffect(() => {
    let cancelled = false;
    inputRef.current?.focus();
    const seq = ++requestSeqRef.current;
    void fetchCodeIndexStatus(cwd)
      .then((next) => {
        if (!cancelled) {
          setStatus(next);
        }
      })
      .catch(() => undefined);
    void searchCodeIndexSymbols({
      cwd,
      query: "",
      limit: 60,
    })
      .then((res) => {
        if (!cancelled && requestSeqRef.current === seq) {
          setSymbols(res.symbols);
          setSelectedIndex(0);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  const handleRebuild = async () => {
    if (building) return;
    setBuilding(true);
    setError(null);
    try {
      await triggerCodeIndexBuild({ cwd });
      await loadStatus();
      await executeQuery(tab, query);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to build local code index.");
    } finally {
      setBuilding(false);
    }
  };

  const activeItemsCount =
    tab === "symbols" ? symbols.length : tab === "text" ? matches.length : chunks.length;

  const activateItem = (index: number) => {
    if (tab === "symbols") {
      const sym = symbols[index];
      if (!sym) return;
      onSelectLocation(sym.relativePath, sym.startLine);
      onClose();
    } else if (tab === "text") {
      const match = matches[index];
      if (!match) return;
      onSelectLocation(match.relativePath, match.lineNumber);
      onClose();
    } else {
      const chunk = chunks[index];
      if (!chunk) return;
      onSelectLocation(chunk.relativePath, chunk.startLine);
      onClose();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Workspace Code Index"
      data-testid="workspace-code-index-modal"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-16"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        } else if (event.key === "ArrowDown" && activeItemsCount > 0) {
          event.preventDefault();
          setSelectedIndex((prev) => (prev + 1) % activeItemsCount);
        } else if (event.key === "ArrowUp" && activeItemsCount > 0) {
          event.preventDefault();
          setSelectedIndex((prev) => (prev - 1 + activeItemsCount) % activeItemsCount);
        } else if (
          event.key === "Enter" &&
          activeItemsCount > 0 &&
          !(event.target instanceof HTMLButtonElement)
        ) {
          event.preventDefault();
          activateItem(selectedIndex);
        }
      }}
    >
      <div className="flex max-h-[75vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-xl">
        <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
          <div className="flex items-center gap-2">
            <SearchIcon className="size-4 text-muted-foreground" />
            <span className="text-xs font-medium">Local Code Index</span>
            <Badge variant="outline" size="sm" data-testid="workspace-code-index-embeddings-badge">
              Embeddings: Deferred (ADR-006)
            </Badge>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={building}
              data-testid="workspace-code-index-rebuild-button"
              onClick={() => void handleRebuild()}
            >
              {building ? (
                <Loader2Icon className="size-3 animate-spin" />
              ) : (
                <RefreshCwIcon className="size-3" />
              )}
              <span>{building ? "Indexing..." : "Build / Refresh"}</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label="Close workspace code index"
              onClick={onClose}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        </div>

        <div className="flex items-center gap-1.5 border-b px-3 py-2">
          {(
            [
              ["symbols", "Symbols (tree-sitter)"],
              ["text", "Text (ripgrep)"],
              ["context", "Context Retrieval"],
            ] as const
          ).map(([id, label]) => (
            <Button
              key={id}
              type="button"
              size="xs"
              variant={tab === id ? "secondary" : "ghost"}
              data-testid={`workspace-code-index-tab-${id}`}
              onClick={() => {
                setTab(id);
                setSelectedIndex(0);
                void executeQuery(id, query);
              }}
            >
              {id === "context" ? <SparklesIcon className="size-3" /> : null}
              <span>{label}</span>
            </Button>
          ))}
          {status ? (
            <span
              data-testid="workspace-code-index-status-summary"
              className="ml-auto text-2xs text-muted-foreground"
            >
              {status.indexedFileCount} files, {status.symbolCount} symbols
              {status.watcherActive ? " (watcher live)" : ""}
            </span>
          ) : null}
        </div>

        <div className="border-b px-3 py-2">
          <Input
            ref={inputRef}
            data-testid="workspace-code-index-query-input"
            size="compact"
            value={query}
            onChange={(event) => {
              const nextQuery = event.target.value;
              setQuery(nextQuery);
              void executeQuery(tab, nextQuery);
            }}
            placeholder={
              tab === "symbols"
                ? "Search indexed symbols across TS/JS, Python, Rust, Go, C#..."
                : tab === "text"
                  ? "Search workspace files with ripgrep (respects .gitignore & .zainignore)..."
                  : "Enter a task query to preview budgeted prompt context chunks..."
            }
          />
          {budgetSummary && tab === "context" ? (
            <p className="mt-1 text-2xs text-muted-foreground">Budget: {budgetSummary}</p>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {error ? (
            <div className="rounded border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : busy && activeItemsCount === 0 ? (
            <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
              <Loader2Icon className="mr-2 size-3.5 animate-spin" />
              <span>Searching local index...</span>
            </div>
          ) : activeItemsCount === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              {tab === "symbols"
                ? "No symbols match yet. Click Build / Refresh to index this workspace offline."
                : "Type a query above to search locally."}
            </div>
          ) : tab === "symbols" ? (
            <div className="flex flex-col gap-1">
              {symbols.map((sym, idx) => (
                <button
                  key={`${sym.relativePath}:${sym.startLine}:${sym.startColumn}:${sym.name}`}
                  type="button"
                  data-testid="workspace-code-index-result-item"
                  className={`flex w-full items-center justify-between gap-2 rounded px-2.5 py-1.5 text-left text-xs ${
                    idx === selectedIndex
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-accent/50"
                  }`}
                  onClick={() => activateItem(idx)}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <Badge variant="outline" size="sm">
                        {sym.kind}
                      </Badge>
                      <span className="truncate font-mono font-medium">{sym.name}</span>
                      {sym.containerName ? (
                        <span className="truncate text-2xs text-muted-foreground">
                          in {sym.containerName}
                        </span>
                      ) : null}
                    </div>
                    <div className="truncate text-2xs text-muted-foreground">{sym.signature}</div>
                  </div>
                  <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                    {sym.relativePath}:{sym.startLine}
                  </span>
                </button>
              ))}
            </div>
          ) : tab === "text" ? (
            <div className="flex flex-col gap-1">
              {matches.map((match, idx) => (
                <button
                  key={`${match.relativePath}:${match.lineNumber}:${match.columnStart}`}
                  type="button"
                  data-testid="workspace-code-index-result-item"
                  className={`flex w-full items-center justify-between gap-2 rounded px-2.5 py-1.5 text-left text-xs ${
                    idx === selectedIndex
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-accent/50"
                  }`}
                  onClick={() => activateItem(idx)}
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-2xs">
                    {match.lineText.trim()}
                  </span>
                  <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                    {match.relativePath}:{match.lineNumber}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {chunks.map((chunk, idx) => (
                <button
                  key={`${chunk.relativePath}:${chunk.startLine}:${chunk.endLine}`}
                  type="button"
                  data-testid="workspace-code-index-result-item"
                  className={`flex w-full flex-col gap-1 rounded border p-2 text-left text-xs ${
                    idx === selectedIndex
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-accent/40"
                  }`}
                  onClick={() => activateItem(idx)}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="font-mono text-2xs font-medium">
                      {chunk.relativePath}:{chunk.startLine}-{chunk.endLine}
                    </span>
                    <Badge variant="outline" size="sm">
                      {chunk.reason} ({chunk.estimatedTokens} tok)
                    </Badge>
                  </div>
                  <pre className="max-h-24 overflow-hidden whitespace-pre-wrap font-mono text-2xs text-muted-foreground">
                    {chunk.snippet}
                  </pre>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
