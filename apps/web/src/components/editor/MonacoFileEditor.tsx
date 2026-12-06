import type { CodeIndexSymbol, CodeReviewFinding, EnvironmentId } from "@thehalfmoon/contracts";
import * as monaco from "monaco-editor";
import { useEffect, useRef, useState } from "react";

import { fetchCodeIndexFileSymbols, notifyCodeIndexUpdate } from "./codeIndexClient";
import { requestEditorFimCompletion } from "./editorCompletionClient";
import type { MonacoLspBridge } from "./lspBridgeTypes";
import { MonacoInlineEditBar } from "./MonacoInlineEditBar";
import {
  LARGE_FILE_OPTIMIZATION_BYTES,
  MAX_MONACO_EDITABLE_BYTES,
  resolveMonacoLanguage,
} from "./monacoLanguageMap";
import { ensureMonacoEnvironment } from "./monacoWorkers";
import { relocateFindingInBuffer } from "../review/findingAnchorClient";
import { toSafeMonacoHoverMarkdown } from "../review/sanitizeFindingContent";
import {
  changeFileSaveSession,
  flushFileSaveSession,
  useFileSaveSession,
} from "../files/fileSaveSessions";
import { setProjectFileQueryData } from "../files/projectFilesQueryState";

const ZAIN_REVIEW_MARKER_OWNER = "zain-code-review";
const TEXT_ENCODER = new TextEncoder();
const EMPTY_FINDINGS: ReadonlyArray<CodeReviewFinding> = [];
const SYMBOL_INDEX_LANGUAGE_IDS = new Set([
  "typescript",
  "javascript",
  "python",
  "rust",
  "go",
  "csharp",
]);

function mapCodeIndexSymbolKind(kind: CodeIndexSymbol["kind"]): monaco.languages.SymbolKind {
  switch (kind) {
    case "function":
      return monaco.languages.SymbolKind.Function;
    case "method":
      return monaco.languages.SymbolKind.Method;
    case "class":
      return monaco.languages.SymbolKind.Class;
    case "interface":
    case "trait":
      return monaco.languages.SymbolKind.Interface;
    case "type":
      return monaco.languages.SymbolKind.TypeParameter;
    case "enum":
      return monaco.languages.SymbolKind.Enum;
    case "struct":
      return monaco.languages.SymbolKind.Struct;
    case "impl":
    case "namespace":
      return monaco.languages.SymbolKind.Namespace;
    case "module":
      return monaco.languages.SymbolKind.Module;
    case "constant":
      return monaco.languages.SymbolKind.Constant;
    case "variable":
      return monaco.languages.SymbolKind.Variable;
  }
}

export interface MonacoFileEditorHandle {
  applyTextEditForBenchmark(newText: string): void;
  flushSave(): void;
  openInlineEdit(): void;
  isReadOnly(): boolean;
  getValue(): string;
  getMarkerPositions(): ReadonlyArray<{
    readonly findingCode: string;
    readonly startLine: number;
    readonly endLine: number;
  }>;
}

export interface MonacoFileEditorProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly contents: string;
  readonly byteLength?: number | undefined;
  readonly resolvedTheme: "light" | "dark";
  readonly wordWrap: boolean;
  readonly readOnly?: boolean | undefined;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  readonly findings?: ReadonlyArray<CodeReviewFinding> | undefined;
  readonly lspBridge?: MonacoLspBridge | undefined;
  readonly localFimEnabled?: boolean | undefined;
  readonly allowFimAboveThreshold?: boolean | undefined;
  readonly openInlineEditSignal?: number | undefined;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
  readonly onOpenWorkspaceSymbolSearch?: (() => void) | undefined;
  readonly onRequestLineComment?:
    | ((range: { startLine: number; endLine: number }) => void)
    | undefined;
  readonly onEditorReadyForTest?: ((handle: MonacoFileEditorHandle | null) => void) | undefined;
}

interface InlineEditTarget {
  readonly range: monaco.Range;
  readonly startLine: number;
  readonly endLine: number;
  readonly selectionText: string;
  readonly prefix: string;
  readonly suffix: string;
}

const FIM_DEBOUNCE_MS = 250;
const FIM_CONTEXT_PREFIX_CHARS = 4_000;
const FIM_CONTEXT_SUFFIX_CHARS = 1_500;

function resolveMarkerSeverity(severity: CodeReviewFinding["severity"]): monaco.MarkerSeverity {
  switch (severity) {
    case "critical":
    case "high":
      return monaco.MarkerSeverity.Error;
    case "medium":
      return monaco.MarkerSeverity.Warning;
    case "low":
      return monaco.MarkerSeverity.Info;
  }
}

function resolveGlyphClassName(severity: CodeReviewFinding["severity"]): string {
  switch (severity) {
    case "critical":
      return "zain-review-glyph-critical";
    case "high":
      return "zain-review-glyph-high";
    case "medium":
      return "zain-review-glyph-medium";
    case "low":
      return "zain-review-glyph-low";
  }
}

function buildModelUri(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): monaco.Uri {
  const normalizedRel = relativePath.replaceAll("\\", "/").replace(/^\/+/u, "");
  return monaco.Uri.from({
    scheme: "zain-workspace",
    path: `/${encodeURIComponent(environmentId)}/${encodeURIComponent(cwd)}/${normalizedRel}`,
  });
}

interface PositionedFinding {
  readonly finding: CodeReviewFinding;
  readonly startLine: number;
  readonly endLine: number;
  readonly status: "exact" | "relocated" | "stale";
}

function computePositionedFindings(
  findings: ReadonlyArray<CodeReviewFinding>,
  modelValue: string,
  isDirty: boolean,
): ReadonlyArray<PositionedFinding> {
  return findings.map((finding) => {
    const relocated = relocateFindingInBuffer(finding.anchor, modelValue, isDirty);
    return {
      finding,
      startLine: relocated.startLine,
      endLine: relocated.endLine,
      status: relocated.status,
    };
  });
}

function applyFindingsToModel(
  model: monaco.editor.ITextModel,
  decorations: monaco.editor.IEditorDecorationsCollection,
  findings: ReadonlyArray<CodeReviewFinding>,
  isDirty: boolean,
): ReadonlyArray<PositionedFinding> {
  const maxLines = model.getLineCount();
  const positioned = computePositionedFindings(findings, model.getValue(), isDirty);
  const markers: monaco.editor.IMarkerData[] = positioned.map(
    ({ finding, startLine, endLine, status }) => {
      const clampedStart = Math.max(1, Math.min(startLine, maxLines));
      const clampedEnd = Math.max(clampedStart, Math.min(endLine, maxLines));
      const endColumn = Math.max(1, model.getLineMaxColumn(clampedEnd));
      const tagPrefix = status === "stale" ? "[stale anchor] " : "";
      return {
        severity: resolveMarkerSeverity(finding.severity),
        startLineNumber: clampedStart,
        startColumn: 1,
        endLineNumber: clampedEnd,
        endColumn,
        source: "Zain Code Review",
        code: finding.findingId,
        message: `${tagPrefix}[${finding.severity.toUpperCase()} · ${finding.category}] ${finding.content}`,
      };
    },
  );
  monaco.editor.setModelMarkers(model, ZAIN_REVIEW_MARKER_OWNER, markers);

  const decorationSpecs: monaco.editor.IModelDeltaDecoration[] = positioned.map(
    ({ finding, startLine, endLine }) => {
      const clampedStart = Math.max(1, Math.min(startLine, maxLines));
      const clampedEnd = Math.max(clampedStart, Math.min(endLine, maxLines));
      return {
        range: new monaco.Range(clampedStart, 1, clampedEnd, 1),
        options: {
          isWholeLine: true,
          className:
            finding.severity === "critical"
              ? "zain-review-finding-line zain-review-finding-line-critical"
              : "zain-review-finding-line",
          glyphMarginClassName: resolveGlyphClassName(finding.severity),
          glyphMarginHoverMessage: toSafeMonacoHoverMarkdown(finding),
        },
      };
    },
  );
  decorations.set(decorationSpecs);
  return positioned;
}

export default function MonacoFileEditor({
  environmentId,
  cwd,
  relativePath,
  contents,
  byteLength,
  resolvedTheme,
  wordWrap,
  readOnly = false,
  revealLine,
  revealRequestId,
  findings = EMPTY_FINDINGS,
  lspBridge,
  localFimEnabled = false,
  allowFimAboveThreshold = false,
  openInlineEditSignal = 0,
  onPendingChange,
  onOpenWorkspaceSymbolSearch,
  onRequestLineComment,
  onEditorReadyForTest,
}: MonacoFileEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<monaco.editor.ITextModel | null>(null);
  const decorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const positionedFindingsRef = useRef<ReadonlyArray<PositionedFinding>>([]);
  const applyingExternalRef = useRef(false);
  const dirtyRef = useRef(false);
  const lastEmittedContentsRef = useRef<string | null>(null);
  const lastRevealedKeyRef = useRef<string | null>(null);
  const activeFimAbortRef = useRef<AbortController | null>(null);
  const lastInlineEditSignalRef = useRef<number>(openInlineEditSignal);
  const [inlineEditTarget, setInlineEditTarget] = useState<InlineEditTarget | null>(null);

  const effectiveByteLength = byteLength ?? TEXT_ENCODER.encode(contents).byteLength;
  const oversizedReadOnly = effectiveByteLength > MAX_MONACO_EDITABLE_BYTES;
  const effectiveReadOnly = readOnly || oversizedReadOnly;
  const largeFileOptimizations =
    effectiveByteLength >= LARGE_FILE_OPTIMIZATION_BYTES ||
    contents.length >= LARGE_FILE_OPTIMIZATION_BYTES;
  const languageId = resolveMonacoLanguage(relativePath);

  const latestStateRef = useRef({
    contents,
    effectiveReadOnly,
    wordWrap,
    resolvedTheme,
    largeFileOptimizations,
    findings,
    lspBridge,
    localFimEnabled,
    allowFimAboveThreshold,
    onOpenWorkspaceSymbolSearch,
    onRequestLineComment,
    onEditorReadyForTest,
    saveTarget: { environmentId, cwd, relativePath },
  });

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- keeps imperative callback/option refs fresh without re-mounting Monaco
  useEffect(() => {
    latestStateRef.current = {
      contents,
      effectiveReadOnly,
      wordWrap,
      resolvedTheme,
      largeFileOptimizations,
      findings,
      lspBridge,
      localFimEnabled,
      allowFimAboveThreshold,
      onOpenWorkspaceSymbolSearch,
      onRequestLineComment,
      onEditorReadyForTest,
      saveTarget: { environmentId, cwd, relativePath },
    };
  }, [
    allowFimAboveThreshold,
    contents,
    cwd,
    effectiveReadOnly,
    environmentId,
    findings,
    largeFileOptimizations,
    localFimEnabled,
    lspBridge,
    onEditorReadyForTest,
    onOpenWorkspaceSymbolSearch,
    onRequestLineComment,
    relativePath,
    resolvedTheme,
    wordWrap,
  ]);

  useFileSaveSession({ environmentId, cwd, relativePath }, onPendingChange);

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- owns imperative Monaco editor/model lifecycle
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    ensureMonacoEnvironment();
    const initial = latestStateRef.current;

    const modelUri = buildModelUri(environmentId, cwd, relativePath);
    const staleModel = monaco.editor.getModel(modelUri);
    if (staleModel) {
      monaco.editor.setModelMarkers(staleModel, ZAIN_REVIEW_MARKER_OWNER, []);
      staleModel.dispose();
    }

    const model = monaco.editor.createModel(initial.contents, languageId, modelUri);
    modelRef.current = model;
    dirtyRef.current = false;
    lastEmittedContentsRef.current = null;
    lastRevealedKeyRef.current = null;

    const editor = monaco.editor.create(container, {
      model,
      readOnly: initial.effectiveReadOnly,
      wordWrap: initial.wordWrap ? "on" : "off",
      theme: initial.resolvedTheme === "dark" ? "vs-dark" : "vs",
      automaticLayout: true,
      largeFileOptimizations: initial.largeFileOptimizations,
      minimap: { enabled: !initial.largeFileOptimizations },
      wordBasedSuggestions: initial.largeFileOptimizations ? "off" : "currentDocument",
      glyphMargin: true,
      scrollBeyondLastLine: false,
      renderWhitespace: "selection",
      tabSize: 2,
      fontSize: 13,
      lineNumbersMinChars: 4,
    });
    editorRef.current = editor;

    const decorations = editor.createDecorationsCollection();
    decorationsRef.current = decorations;

    const syncMarkers = () => {
      positionedFindingsRef.current = applyFindingsToModel(
        model,
        decorations,
        latestStateRef.current.findings,
        dirtyRef.current,
      );
    };
    syncMarkers();

    const contentSub = editor.onDidChangeModelContent(() => {
      if (applyingExternalRef.current) return;
      const nextValue = model.getValue();
      lastEmittedContentsRef.current = nextValue;
      dirtyRef.current = true;
      const target = latestStateRef.current.saveTarget;
      setProjectFileQueryData(target.environmentId, target.cwd, target.relativePath, nextValue);
      changeFileSaveSession(target, nextValue);
      latestStateRef.current.lspBridge?.didChange(
        modelUri.toString(),
        model.getVersionId(),
        nextValue,
      );
      syncMarkers();
    });

    const saveAction = editor.addAction({
      id: "zain.saveCurrentFile",
      label: "Save File",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
      run: () => {
        if (latestStateRef.current.effectiveReadOnly) return;
        const target = latestStateRef.current.saveTarget;
        flushFileSaveSession(target);
        latestStateRef.current.lspBridge?.didSave(modelUri.toString());
        void notifyCodeIndexUpdate({
          cwd: target.cwd,
          relativePaths: [target.relativePath],
        }).catch(() => undefined);
      },
    });

    const workspaceSymbolsAction = editor.addAction({
      id: "zain.openWorkspaceSymbolSearch",
      label: "Go to Symbol in Workspace",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyT],
      run: () => {
        latestStateRef.current.onOpenWorkspaceSymbolSearch?.();
      },
    });

    const commentAction = editor.addAction({
      id: "zain.addChatReviewComment",
      label: "Add Selection to Chat Review",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.5,
      run: (instance) => {
        const cb = latestStateRef.current.onRequestLineComment;
        if (!cb) return;
        const sel = instance.getSelection();
        if (!sel) return;
        cb({
          startLine: Math.min(sel.startLineNumber, sel.endLineNumber),
          endLine: Math.max(sel.startLineNumber, sel.endLineNumber),
        });
      },
    });

    const openInlineEditFromEditor = (instance: monaco.editor.ICodeEditor) => {
      if (latestStateRef.current.effectiveReadOnly) return;
      const activeModel = instance.getModel();
      if (!activeModel) return;
      const sel = instance.getSelection();
      const range =
        sel && !sel.isEmpty()
          ? new monaco.Range(sel.startLineNumber, sel.startColumn, sel.endLineNumber, sel.endColumn)
          : (() => {
              const pos = instance.getPosition() ?? new monaco.Position(1, 1);
              return new monaco.Range(
                pos.lineNumber,
                1,
                pos.lineNumber,
                activeModel.getLineMaxColumn(pos.lineNumber),
              );
            })();
      const fullText = activeModel.getValue();
      const startOffset = activeModel.getOffsetAt({
        lineNumber: range.startLineNumber,
        column: range.startColumn,
      });
      const endOffset = activeModel.getOffsetAt({
        lineNumber: range.endLineNumber,
        column: range.endColumn,
      });
      setInlineEditTarget({
        range,
        startLine: range.startLineNumber,
        endLine: range.endLineNumber,
        selectionText: activeModel.getValueInRange(range),
        prefix: fullText.slice(Math.max(0, startOffset - FIM_CONTEXT_PREFIX_CHARS), startOffset),
        suffix: fullText.slice(endOffset, endOffset + FIM_CONTEXT_SUFFIX_CHARS),
      });
    };

    const inlineEditAction = editor.addAction({
      id: "zain.inlineEdit",
      label: "Zain: Inline Edit Selection",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK],
      precondition: "!editorReadonly",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.6,
      run: (instance) => {
        openInlineEditFromEditor(instance);
      },
    });

    const hoverDisposable = monaco.languages.registerHoverProvider(languageId, {
      provideHover(targetModel, position) {
        if (targetModel !== model) return null;
        const matching = positionedFindingsRef.current.filter(
          (entry) => position.lineNumber >= entry.startLine && position.lineNumber <= entry.endLine,
        );
        if (matching.length === 0) return null;
        const first = matching[0]!;
        const last = matching[matching.length - 1]!;
        return {
          range: new monaco.Range(
            Math.min(first.startLine, last.startLine),
            1,
            Math.max(first.endLine, last.endLine),
            targetModel.getLineMaxColumn(
              Math.max(1, Math.min(last.endLine, targetModel.getLineCount())),
            ),
          ),
          contents: matching.map((entry) => toSafeMonacoHoverMarkdown(entry.finding)),
        };
      },
    });

    const documentSymbolDisposable = SYMBOL_INDEX_LANGUAGE_IDS.has(languageId)
      ? monaco.languages.registerDocumentSymbolProvider(languageId, {
          displayName: "Zain Tree-Sitter Index",
          async provideDocumentSymbols(targetModel, token) {
            if (
              targetModel.uri.toString() !== modelUri.toString() ||
              latestStateRef.current.largeFileOptimizations
            ) {
              return [];
            }
            const target = latestStateRef.current.saveTarget;
            const abortController = new AbortController();
            const cancelSub = token.onCancellationRequested(() => {
              abortController.abort();
            });
            try {
              const result = await fetchCodeIndexFileSymbols(
                {
                  cwd: target.cwd,
                  relativePath: target.relativePath,
                },
                abortController.signal,
              );
              return result.symbols.map((sym) => {
                const maxLine = targetModel.getLineCount();
                const startLine = Math.max(1, Math.min(sym.startLine, maxLine));
                const endLine = Math.max(startLine, Math.min(sym.endLine, maxLine));
                const startColumn = Math.max(1, sym.startColumn);
                const endColumn = Math.max(startColumn, sym.endColumn);
                const range = new monaco.Range(startLine, startColumn, endLine, endColumn);
                return {
                  name: sym.name,
                  detail: sym.signature,
                  kind: mapCodeIndexSymbolKind(sym.kind),
                  tags: [],
                  range,
                  selectionRange: range,
                  ...(sym.containerName ? { containerName: sym.containerName } : {}),
                };
              });
            } catch {
              return [];
            } finally {
              cancelSub.dispose();
            }
          },
        })
      : null;

    initial.onEditorReadyForTest?.({
      applyTextEditForBenchmark(newText: string) {
        if (editor.getRawOptions().readOnly) return;
        const fullRange = model.getFullModelRange();
        editor.executeEdits("zain-benchmark", [
          {
            range: fullRange,
            text: newText,
          },
        ]);
      },
      flushSave() {
        flushFileSaveSession(latestStateRef.current.saveTarget);
      },
      openInlineEdit() {
        openInlineEditFromEditor(editor);
      },
      isReadOnly() {
        return Boolean(editor.getRawOptions().readOnly);
      },
      getValue() {
        return model.getValue();
      },
      getMarkerPositions() {
        return positionedFindingsRef.current.map((entry) => ({
          findingCode: entry.finding.findingId,
          startLine: entry.startLine,
          endLine: entry.endLine,
        }));
      },
    });

    return () => {
      latestStateRef.current.onEditorReadyForTest?.(null);
      setInlineEditTarget(null);
      activeFimAbortRef.current?.abort();
      activeFimAbortRef.current = null;
      documentSymbolDisposable?.dispose();
      hoverDisposable.dispose();
      inlineEditAction.dispose();
      commentAction.dispose();
      workspaceSymbolsAction.dispose();
      saveAction.dispose();
      contentSub.dispose();
      decorations.clear();
      decorationsRef.current = null;
      lastEmittedContentsRef.current = null;
      lastRevealedKeyRef.current = null;
      monaco.editor.setModelMarkers(model, ZAIN_REVIEW_MARKER_OWNER, []);
      editor.updateOptions({ inlineSuggest: { enabled: false } });
      editor.dispose();
      editorRef.current = null;
      model.dispose();
      modelRef.current = null;
    };
  }, [environmentId, cwd, relativePath, languageId]);

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- manages LSP open/close lifecycle when an optional bridge attaches
  useEffect(() => {
    const model = modelRef.current;
    if (!model || !lspBridge) return;
    const uriStr = buildModelUri(environmentId, cwd, relativePath).toString();
    lspBridge.didOpen(uriStr, languageId, model.getVersionId(), model.getValue());
    return () => {
      lspBridge.didClose(uriStr);
    };
  }, [environmentId, cwd, relativePath, languageId, lspBridge]);

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- keeps imperative Monaco options synchronized with React props
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.updateOptions({
      readOnly: effectiveReadOnly,
      wordWrap: wordWrap ? "on" : "off",
      largeFileOptimizations,
      minimap: { enabled: !largeFileOptimizations },
      wordBasedSuggestions: largeFileOptimizations ? "off" : "currentDocument",
    });
    monaco.editor.setTheme(resolvedTheme === "dark" ? "vs-dark" : "vs");
  }, [effectiveReadOnly, largeFileOptimizations, resolvedTheme, wordWrap]);

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- syncs external file updates into Monaco model without clobbering active typing
  useEffect(() => {
    const model = modelRef.current;
    const editor = editorRef.current;
    if (!model || !editor) return;
    if (contents === lastEmittedContentsRef.current) {
      dirtyRef.current = false;
      return;
    }
    if (model.getValue() === contents) {
      dirtyRef.current = false;
      return;
    }
    if (dirtyRef.current || editor.hasTextFocus()) {
      return;
    }
    applyingExternalRef.current = true;
    dirtyRef.current = false;
    lastEmittedContentsRef.current = contents;
    model.setValue(contents);
    applyingExternalRef.current = false;
    latestStateRef.current.lspBridge?.didChange(
      model.uri.toString(),
      model.getVersionId(),
      contents,
    );
    if (decorationsRef.current) {
      positionedFindingsRef.current = applyFindingsToModel(
        model,
        decorationsRef.current,
        latestStateRef.current.findings,
        dirtyRef.current,
      );
    }
  }, [contents]);

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- reflects updated Code Review findings onto Monaco markers and gutter decorations
  useEffect(() => {
    const model = modelRef.current;
    const decorations = decorationsRef.current;
    if (!model || !decorations) return;
    positionedFindingsRef.current = applyFindingsToModel(
      model,
      decorations,
      findings,
      dirtyRef.current,
    );
  }, [findings]);

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- manages Z-12 local FIM inline completions provider and cancellation lifecycle
  useEffect(() => {
    const model = modelRef.current;
    if (!model || effectiveReadOnly || !localFimEnabled) {
      activeFimAbortRef.current?.abort();
      activeFimAbortRef.current = null;
      return;
    }

    const disposable = monaco.languages.registerInlineCompletionsProvider(languageId, {
      debounceDelayMs: 0,
      async provideInlineCompletions(targetModel, position, _context, token) {
        if (
          targetModel !== modelRef.current ||
          latestStateRef.current.effectiveReadOnly ||
          !latestStateRef.current.localFimEnabled
        ) {
          return { items: [] };
        }
        activeFimAbortRef.current?.abort();
        const controller = new AbortController();
        activeFimAbortRef.current = controller;
        const cancelSub = token.onCancellationRequested(() => {
          controller.abort();
        });

        try {
          await new Promise<void>((resolve) => {
            if (controller.signal.aborted) {
              resolve();
              return;
            }
            const timer = window.setTimeout(resolve, FIM_DEBOUNCE_MS);
            controller.signal.addEventListener(
              "abort",
              () => {
                window.clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          if (controller.signal.aborted || token.isCancellationRequested) {
            return { items: [] };
          }
          const fullText = targetModel.getValue();
          const offset = targetModel.getOffsetAt(position);
          const prefix = fullText.slice(Math.max(0, offset - FIM_CONTEXT_PREFIX_CHARS), offset);
          const suffix = fullText.slice(offset, offset + FIM_CONTEXT_SUFFIX_CHARS);
          const result = await requestEditorFimCompletion(
            {
              cwd,
              relativePath,
              languageId,
              prefix,
              suffix,
              allowAboveThreshold: latestStateRef.current.allowFimAboveThreshold,
            },
            controller.signal,
          );
          if (controller.signal.aborted || token.isCancellationRequested || !result.suggestion) {
            return { items: [] };
          }
          return {
            items: [
              {
                insertText: result.suggestion,
                range: new monaco.Range(
                  position.lineNumber,
                  position.column,
                  position.lineNumber,
                  position.column,
                ),
              },
            ],
          };
        } catch {
          return { items: [] };
        } finally {
          cancelSub.dispose();
          if (activeFimAbortRef.current === controller) {
            activeFimAbortRef.current = null;
          }
        }
      },
      disposeInlineCompletions() {
        // Specific request cancellation is handled by Monaco's CancellationToken,
        // next-call abort in provideInlineCompletions, and editor unmount cleanup.
      },
    });

    return () => {
      activeFimAbortRef.current?.abort();
      activeFimAbortRef.current = null;
      disposable.dispose();
    };
  }, [cwd, effectiveReadOnly, languageId, localFimEnabled, relativePath]);

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- opens inline-edit prompt when toolbar signal increments
  useEffect(() => {
    if (openInlineEditSignal === lastInlineEditSignalRef.current) return;
    lastInlineEditSignalRef.current = openInlineEditSignal;
    const editor = editorRef.current;
    const activeModel = editor?.getModel();
    if (!editor || !activeModel || latestStateRef.current.effectiveReadOnly) return;
    const sel = editor.getSelection();
    const range =
      sel && !sel.isEmpty()
        ? new monaco.Range(sel.startLineNumber, sel.startColumn, sel.endLineNumber, sel.endColumn)
        : (() => {
            const pos = editor.getPosition() ?? new monaco.Position(1, 1);
            return new monaco.Range(
              pos.lineNumber,
              1,
              pos.lineNumber,
              activeModel.getLineMaxColumn(pos.lineNumber),
            );
          })();
    const fullText = activeModel.getValue();
    const startOffset = activeModel.getOffsetAt({
      lineNumber: range.startLineNumber,
      column: range.startColumn,
    });
    const endOffset = activeModel.getOffsetAt({
      lineNumber: range.endLineNumber,
      column: range.endColumn,
    });
    setInlineEditTarget({
      range,
      startLine: range.startLineNumber,
      endLine: range.endLineNumber,
      selectionText: activeModel.getValueInRange(range),
      prefix: fullText.slice(Math.max(0, startOffset - FIM_CONTEXT_PREFIX_CHARS), startOffset),
      suffix: fullText.slice(endOffset, endOffset + FIM_CONTEXT_SUFFIX_CHARS),
    });
  }, [openInlineEditSignal]);

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- centers Monaco viewport on requested revealLine
  useEffect(() => {
    const editor = editorRef.current;
    const model = modelRef.current;
    if (!editor || !model || revealLine === null || revealLine < 1) return;
    const key = `${environmentId}:${cwd}:${relativePath}:${revealRequestId}:${revealLine}`;
    if (lastRevealedKeyRef.current === key) return;
    lastRevealedKeyRef.current = key;
    const clampedLine = Math.max(1, Math.min(revealLine, model.getLineCount()));
    editor.setPosition({ lineNumber: clampedLine, column: 1 });
    editor.revealLineInCenter(clampedLine, monaco.editor.ScrollType.Smooth);
  }, [environmentId, cwd, relativePath, revealLine, revealRequestId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="monaco-file-editor">
      {inlineEditTarget && !effectiveReadOnly ? (
        <MonacoInlineEditBar
          key={`${environmentId}:${cwd}:${relativePath}:${inlineEditTarget.startLine}:${inlineEditTarget.endLine}:${inlineEditTarget.selectionText}`}
          cwd={cwd}
          relativePath={relativePath}
          languageId={languageId}
          startLine={inlineEditTarget.startLine}
          endLine={inlineEditTarget.endLine}
          selectionText={inlineEditTarget.selectionText}
          prefix={inlineEditTarget.prefix}
          suffix={inlineEditTarget.suffix}
          onAcceptReplacement={(replacement) => {
            const editor = editorRef.current;
            if (!editor || latestStateRef.current.effectiveReadOnly) {
              setInlineEditTarget(null);
              return;
            }
            editor.pushUndoStop();
            editor.executeEdits("zain-inline-edit", [
              {
                range: inlineEditTarget.range,
                text: replacement,
                forceMoveMarkers: true,
              },
            ]);
            editor.pushUndoStop();
            setInlineEditTarget(null);
            editor.focus();
          }}
          onClose={() => {
            setInlineEditTarget(null);
            editorRef.current?.focus();
          }}
        />
      ) : null}
      {oversizedReadOnly ? (
        <div
          data-testid="monaco-readonly-50mb-banner"
          role="status"
          className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground"
        >
          File exceeds 50 MB; opened in read-only mode to protect responsiveness.
        </div>
      ) : null}
      <div
        ref={containerRef}
        className="min-h-0 flex-1 w-full"
        aria-label={`Code editor for ${relativePath}`}
      />
    </div>
  );
}
