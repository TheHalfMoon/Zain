/**
 * Architectural Option B (`Z-20` / `GATE-IDE-01`) LSP Bridge types for R2 (`I-01`).
 *
 * Uses thin JSON-RPC language server sessions (tsserver, pyright, rust-analyzer)
 * adapted directly onto `monaco-editor` models and `monaco.languages.*` providers,
 * avoiding a heavy `@codingame/monaco-vscode-api` workbench shell runtime.
 */

export type LspDiagnosticSeverity = "error" | "warning" | "info" | "hint";

export interface LspDiagnostic {
  readonly uri: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly severity: LspDiagnosticSeverity;
  readonly message: string;
  readonly source?: string;
  readonly code?: string;
}

export interface LspPosition {
  readonly line: number;
  readonly column: number;
}

export interface LspDocumentSyncAdapter {
  didOpen(uri: string, languageId: string, version: number, text: string): void;
  didChange(uri: string, version: number, text: string): void;
  didSave(uri: string): void;
  didClose(uri: string): void;
}

export interface LspDiagnosticsSink {
  publishDiagnostics(uri: string, diagnostics: ReadonlyArray<LspDiagnostic>): void;
}

export interface MonacoLspBridge extends LspDocumentSyncAdapter {
  readonly serverId: string;
  readonly supportedLanguages: ReadonlyArray<string>;
  requestHover(uri: string, position: LspPosition): Promise<string | null>;
  requestDefinition(
    uri: string,
    position: LspPosition,
  ): Promise<ReadonlyArray<{ readonly uri: string; readonly startLine: number }> | null>;
  dispose(): void;
}
