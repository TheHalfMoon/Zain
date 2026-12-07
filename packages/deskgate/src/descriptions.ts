export const DESKGATE_TOOL_DESCRIPTIONS = {
  read_file:
    "Read a file inside the workspace or an explicitly granted path with line offsets (negative offset reads from tail) via Zain Core fs-gate.",
  read_multiple_files: "Read multiple files in a single fs-gate batch with Core mediation.",
  write_file:
    "Write or append text to a file via Zain Core atomic fs-gate with preimage verification and ledger receipt.",
  edit_block:
    "Apply an exact substring replacement preserving line endings via Core fs-gate; returns fuzzy diff suggestions without writing when no exact match exists.",
  create_directory: "Create directories handle-relatively via Core fs-gate.",
  list_directory:
    "List direct entries in a directory via Core fs-gate without following symlinks or junctions.",
  move_file: "Rename or move a file within the granted root handle-relatively via Core fs-gate.",
  get_file_info: "Inspect file metadata (size, type, modified timestamp) via Core fs-gate.",
  start_process:
    "Start an interactive shell or process on the single Zain node-pty host after Core process.spawn authorization (execution context coverage is UNKNOWN).",
  interact_with_process:
    "Send input to a caller-owned DeskGate PTY session after Core terminal.input authorization and redact sensitive input in proposals.",
  read_process_output:
    "Read buffered output from a caller-owned DeskGate PTY session with positive/negative line paging.",
  force_terminate:
    "Terminate a caller-owned DeskGate process tree on the node-pty host via Core process.signal.",
  list_sessions: "List DeskGate process sessions owned by the caller mission.",
  list_processes:
    "List caller-owned Zain process sessions (system-wide introspection requires explicit Core grant).",
  kill_process:
    "Terminate a Zain-owned process tree for the caller mission (non-Zain PIDs are always refused).",
  get_config: "Return a read-only view of the active Core policy and buffer limits.",
  set_config_value:
    "Disabled in Zain: policy is controlled exclusively by Zain Core and WebAuthn approvals. Always refuses.",
  start_search:
    "Search files or file contents inside the granted root using ripgrep via Core fs.read and process.spawn mediation with realpath result confinement.",
  get_more_search_results: "Read paged results from a caller-owned DeskGate search session.",
  stop_search:
    "Terminate an active caller-owned DeskGate search session and its ripgrep process tree.",
  list_searches: "List DeskGate search sessions owned by the caller mission.",
} as const;
