import * as Schema from "effect/Schema";

export const DeskGateErrorCode = Schema.Literals([
  "core_unavailable",
  "core_denied",
  "approval_required",
  "assertion_invalid",
  "operation_input_conflict",
  "config_immutable",
  "session_not_found",
  "session_scope_denied",
  "ownership_denied",
  "outside_workspace",
  "reparse_rejected",
  "not_found",
  "already_exists",
  "invalid_argument",
  "execution_failed",
]);

export type DeskGateErrorCode = typeof DeskGateErrorCode.Type;

export class DeskGateError extends Schema.TaggedError<DeskGateError>()("DeskGateError", {
  code: DeskGateErrorCode,
  message: Schema.String,
  proposalId: Schema.optional(Schema.String),
  logicalOperationId: Schema.optional(Schema.String),
}) {}

export const DeskGateWebAuthnAssertionSchema = Schema.Struct({
  proposalId: Schema.String,
  challengeId: Schema.optional(Schema.String),
  credentialId: Schema.String,
  authenticatorData: Schema.String,
  clientDataJSON: Schema.String,
  signature: Schema.String,
});

export type DeskGateWebAuthnAssertion = typeof DeskGateWebAuthnAssertionSchema.Type;

export const DeskGateReceiptSchema = Schema.Struct({
  decision: Schema.String,
  grantId: Schema.optional(Schema.String),
  dispatchId: Schema.optional(Schema.String),
  logicalOperationId: Schema.optional(Schema.String),
  replayClass: Schema.optional(Schema.String),
  preimageSha256: Schema.optional(Schema.String),
  postimageSha256: Schema.optional(Schema.String),
});

export type DeskGateReceipt = typeof DeskGateReceiptSchema.Type;

export const ReadFileInput = Schema.Struct({
  path: Schema.String.annotate({ description: "File path to read." }),
  is_url: Schema.optional(Schema.Boolean),
  offset: Schema.optional(Schema.Number),
  length: Schema.optional(Schema.Number),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const ReadFileResult = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["text", "binary", "image"]),
  content: Schema.String,
  mimeType: Schema.optional(Schema.String),
  totalLines: Schema.optional(Schema.Number),
  linesReturned: Schema.optional(Schema.Number),
  hasMore: Schema.optional(Schema.Boolean),
  lineEnding: Schema.optional(Schema.Literals(["CRLF", "LF", "CR", "NONE"])),
  receipt: DeskGateReceiptSchema,
});

export const ReadMultipleFilesInput = Schema.Struct({
  paths: Schema.Array(Schema.String).annotate({ description: "Paths to read in one batch." }),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const ReadMultipleFilesResult = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      ok: Schema.Boolean,
      kind: Schema.optional(Schema.Literals(["text", "binary", "image"])),
      content: Schema.optional(Schema.String),
      mimeType: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
    }),
  ),
  receipt: DeskGateReceiptSchema,
});

export const WriteFileInput = Schema.Struct({
  path: Schema.String.annotate({ description: "Destination file path." }),
  content: Schema.String.annotate({ description: "Text content to write." }),
  mode: Schema.optional(Schema.Literals(["rewrite", "append"])),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const WriteFileResult = Schema.Struct({
  path: Schema.String,
  bytesWritten: Schema.Number,
  lineCount: Schema.Number,
  receipt: DeskGateReceiptSchema,
});

export const EditBlockInput = Schema.Struct({
  file_path: Schema.String.annotate({ description: "Path to edit." }),
  old_string: Schema.String.annotate({ description: "Exact substring to replace." }),
  new_string: Schema.String.annotate({ description: "Replacement substring." }),
  expected_replacements: Schema.optional(Schema.Number),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const EditBlockResult = Schema.Struct({
  path: Schema.String,
  applied: Schema.Boolean,
  replacements: Schema.Number,
  lineEnding: Schema.Literals(["CRLF", "LF", "CR", "NONE"]),
  fuzzyDiff: Schema.optional(Schema.String),
  similarity: Schema.optional(Schema.Number),
  message: Schema.String,
  receipt: Schema.optional(DeskGateReceiptSchema),
});

export const CreateDirectoryInput = Schema.Struct({
  path: Schema.String.annotate({ description: "Directory path to create recursively." }),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const CreateDirectoryResult = Schema.Struct({
  path: Schema.String,
  created: Schema.Boolean,
  receipt: DeskGateReceiptSchema,
});

export const ListDirectoryInput = Schema.Struct({
  path: Schema.String.annotate({ description: "Directory path to list." }),
  depth: Schema.optional(Schema.Number),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const ListDirectoryResult = Schema.Struct({
  path: Schema.String,
  entries: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      kind: Schema.Literals(["file", "directory", "reparse"]),
      sizeBytes: Schema.Number,
    }),
  ),
  truncated: Schema.Boolean,
  receipt: DeskGateReceiptSchema,
});

export const MoveFileInput = Schema.Struct({
  source: Schema.String.annotate({ description: "Source path." }),
  destination: Schema.String.annotate({ description: "Destination path." }),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const MoveFileResult = Schema.Struct({
  source: Schema.String,
  destination: Schema.String,
  moved: Schema.Boolean,
  receipt: DeskGateReceiptSchema,
});

export const GetFileInfoInput = Schema.Struct({
  path: Schema.String.annotate({ description: "Path to inspect." }),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const GetFileInfoResult = Schema.Struct({
  path: Schema.String,
  exists: Schema.Boolean,
  isFile: Schema.Boolean,
  isDirectory: Schema.Boolean,
  sizeBytes: Schema.Number,
  modifiedAtMs: Schema.NullOr(Schema.Number),
  receipt: DeskGateReceiptSchema,
});

export const StartProcessInput = Schema.Struct({
  command: Schema.String.annotate({ description: "Command or shell command to start." }),
  timeout_ms: Schema.optional(Schema.Number),
  shell: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const StartProcessResult = Schema.Struct({
  sessionId: Schema.String,
  pid: Schema.Number,
  shell: Schema.String,
  state: Schema.Literals(["waiting_for_input", "running", "exited"]),
  output: Schema.String,
  exitCode: Schema.NullOr(Schema.Number),
  executionContextCoverage: Schema.Literals(["UNKNOWN"]),
  receipt: DeskGateReceiptSchema,
});

export const InteractWithProcessInput = Schema.Struct({
  sessionId: Schema.String.annotate({ description: "DeskGate process session id." }),
  input: Schema.String.annotate({ description: "Input text to send to the session." }),
  timeout_ms: Schema.optional(Schema.Number),
  wait_for_prompt: Schema.optional(Schema.Boolean),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const InteractWithProcessResult = Schema.Struct({
  sessionId: Schema.String,
  state: Schema.Literals(["waiting_for_input", "running", "exited"]),
  output: Schema.String,
  exitCode: Schema.NullOr(Schema.Number),
  redactedPreview: Schema.String,
  receipt: DeskGateReceiptSchema,
});

export const ReadProcessOutputInput = Schema.Struct({
  sessionId: Schema.String.annotate({ description: "DeskGate process session id." }),
  timeout_ms: Schema.optional(Schema.Number),
  offset: Schema.optional(Schema.Number),
  length: Schema.optional(Schema.Number),
});

export const ReadProcessOutputResult = Schema.Struct({
  sessionId: Schema.String,
  state: Schema.Literals(["waiting_for_input", "running", "exited"]),
  output: Schema.String,
  totalLines: Schema.Number,
  hasMore: Schema.Boolean,
  evictedLines: Schema.Number,
  exitCode: Schema.NullOr(Schema.Number),
});

export const ForceTerminateInput = Schema.Struct({
  sessionId: Schema.String.annotate({ description: "DeskGate process session id to terminate." }),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const ForceTerminateResult = Schema.Struct({
  sessionId: Schema.String,
  terminated: Schema.Boolean,
  receipt: DeskGateReceiptSchema,
});

export const ListSessionsResult = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({
      sessionId: Schema.String,
      pid: Schema.Number,
      command: Schema.String,
      cwd: Schema.String,
      state: Schema.Literals(["waiting_for_input", "running", "exited"]),
      exitCode: Schema.NullOr(Schema.Number),
    }),
  ),
});

export const ListProcessesInput = Schema.Struct({
  includeSystem: Schema.optional(Schema.Boolean),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const ListProcessesResult = Schema.Struct({
  processes: Schema.Array(
    Schema.Struct({
      pid: Schema.Number,
      sessionId: Schema.optional(Schema.String),
      command: Schema.String,
      ownedByZain: Schema.Boolean,
    }),
  ),
  receipt: Schema.optional(DeskGateReceiptSchema),
});

export const KillProcessInput = Schema.Struct({
  pid: Schema.Number.annotate({ description: "Zain-owned OS process id to terminate." }),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const KillProcessResult = Schema.Struct({
  pid: Schema.Number,
  terminated: Schema.Boolean,
  receipt: DeskGateReceiptSchema,
});

export const GetConfigResult = Schema.Struct({
  readOnly: Schema.Boolean,
  policyMode: Schema.String,
  criticalScopes: Schema.Array(Schema.String),
  mediationEnforced: Schema.Boolean,
  maxSessionBufferBytes: Schema.Number,
  maxTotalBufferBytes: Schema.Number,
  maxProcessWaitMs: Schema.Number,
});

export const SetConfigValueInput = Schema.Struct({
  key: Schema.String.annotate({ description: "Policy or configuration key." }),
  value: Schema.Unknown.annotate({ description: "Requested value (always refused)." }),
});

export const SetConfigValueResult = Schema.Struct({
  refused: Schema.Boolean,
  code: Schema.String,
  message: Schema.String,
});

export const SearchResultEntrySchema = Schema.Struct({
  file: Schema.String,
  line: Schema.optional(Schema.Number),
  match: Schema.optional(Schema.String),
});

export const StartSearchInput = Schema.Struct({
  path: Schema.String.annotate({
    description: "Workspace-relative or granted directory path to search.",
  }),
  pattern: Schema.String.annotate({
    description:
      "Search pattern (regex or literal substring for content, glob/substring for files).",
  }),
  searchType: Schema.optional(Schema.Literals(["files", "content"])).annotate({
    description: "Search mode: 'content' searches inside files; 'files' finds paths.",
  }),
  filePattern: Schema.optional(Schema.String).annotate({
    description: "Optional ripgrep glob pattern (e.g. '*.ts').",
  }),
  ignoreCase: Schema.optional(Schema.Boolean),
  maxResults: Schema.optional(Schema.Number),
  includeHidden: Schema.optional(Schema.Boolean),
  contextLines: Schema.optional(Schema.Number),
  literalSearch: Schema.optional(Schema.Boolean),
  timeout_ms: Schema.optional(Schema.Number),
  operationKey: Schema.optional(Schema.String),
  approvalGrantId: Schema.optional(Schema.String),
  webAuthnAssertion: Schema.optional(DeskGateWebAuthnAssertionSchema),
});

export const StartSearchResult = Schema.Struct({
  sessionId: Schema.String,
  isComplete: Schema.Boolean,
  results: Schema.Array(SearchResultEntrySchema),
  totalResults: Schema.Number,
  hasMore: Schema.Boolean,
  runtimeMs: Schema.Number,
  truncated: Schema.Boolean,
  fsReadReceipt: DeskGateReceiptSchema,
  receipt: DeskGateReceiptSchema,
});

export const GetMoreSearchResultsInput = Schema.Struct({
  sessionId: Schema.String.annotate({ description: "DeskGate search session id." }),
  offset: Schema.optional(Schema.Number),
  length: Schema.optional(Schema.Number),
});

export const GetMoreSearchResultsResult = Schema.Struct({
  sessionId: Schema.String,
  results: Schema.Array(SearchResultEntrySchema),
  totalResults: Schema.Number,
  hasMore: Schema.Boolean,
  isComplete: Schema.Boolean,
  runtimeMs: Schema.Number,
  truncated: Schema.Boolean,
});

export const StopSearchInput = Schema.Struct({
  sessionId: Schema.String.annotate({ description: "DeskGate search session id to stop." }),
});

export const StopSearchResult = Schema.Struct({
  sessionId: Schema.String,
  stopped: Schema.Boolean,
  totalResults: Schema.Number,
});

export const ListSearchesResult = Schema.Struct({
  searches: Schema.Array(
    Schema.Struct({
      sessionId: Schema.String,
      path: Schema.String,
      pattern: Schema.String,
      searchType: Schema.Literals(["files", "content"]),
      isComplete: Schema.Boolean,
      totalResults: Schema.Number,
      runtimeMs: Schema.Number,
    }),
  ),
});
