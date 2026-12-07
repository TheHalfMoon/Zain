import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import { DESKGATE_TOOL_DESCRIPTIONS } from "./descriptions.ts";
import { DeskGateHost } from "./host.ts";
import {
  CreateDirectoryInput,
  CreateDirectoryResult,
  DeskGateError,
  EditBlockInput,
  EditBlockResult,
  ForceTerminateInput,
  ForceTerminateResult,
  GetConfigResult,
  GetFileInfoInput,
  GetFileInfoResult,
  GetMoreSearchResultsInput,
  GetMoreSearchResultsResult,
  InteractWithProcessInput,
  InteractWithProcessResult,
  KillProcessInput,
  KillProcessResult,
  ListDirectoryInput,
  ListDirectoryResult,
  ListProcessesInput,
  ListProcessesResult,
  ListSearchesResult,
  ListSessionsResult,
  MoveFileInput,
  MoveFileResult,
  ReadFileInput,
  ReadFileResult,
  ReadMultipleFilesInput,
  ReadMultipleFilesResult,
  ReadProcessOutputInput,
  ReadProcessOutputResult,
  SetConfigValueInput,
  SetConfigValueResult,
  StartProcessInput,
  StartProcessResult,
  StartSearchInput,
  StartSearchResult,
  StopSearchInput,
  StopSearchResult,
  WriteFileInput,
  WriteFileResult,
} from "./schemas.ts";

export function makeDeskGateToolkit<ExtraId = never, ExtraShape = never>(
  extraDependency?: Context.Key<ExtraId, ExtraShape>,
) {
  const dependencies: Array<typeof DeskGateHost | Context.Key<ExtraId, ExtraShape>> =
    extraDependency !== undefined ? [DeskGateHost, extraDependency] : [DeskGateHost];

  const readFile = Tool.make("read_file", {
    description: DESKGATE_TOOL_DESCRIPTIONS.read_file,
    parameters: ReadFileInput,
    success: ReadFileResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Read file")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const readMultipleFiles = Tool.make("read_multiple_files", {
    description: DESKGATE_TOOL_DESCRIPTIONS.read_multiple_files,
    parameters: ReadMultipleFilesInput,
    success: ReadMultipleFilesResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Read multiple files")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const writeFile = Tool.make("write_file", {
    description: DESKGATE_TOOL_DESCRIPTIONS.write_file,
    parameters: WriteFileInput,
    success: WriteFileResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Write file")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false);

  const editBlock = Tool.make("edit_block", {
    description: DESKGATE_TOOL_DESCRIPTIONS.edit_block,
    parameters: EditBlockInput,
    success: EditBlockResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Edit file block")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false);

  const createDirectory = Tool.make("create_directory", {
    description: DESKGATE_TOOL_DESCRIPTIONS.create_directory,
    parameters: CreateDirectoryInput,
    success: CreateDirectoryResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Create directory")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const listDirectory = Tool.make("list_directory", {
    description: DESKGATE_TOOL_DESCRIPTIONS.list_directory,
    parameters: ListDirectoryInput,
    success: ListDirectoryResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "List directory")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const moveFile = Tool.make("move_file", {
    description: DESKGATE_TOOL_DESCRIPTIONS.move_file,
    parameters: MoveFileInput,
    success: MoveFileResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Move file")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false);

  const getFileInfo = Tool.make("get_file_info", {
    description: DESKGATE_TOOL_DESCRIPTIONS.get_file_info,
    parameters: GetFileInfoInput,
    success: GetFileInfoResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Get file info")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const startProcess = Tool.make("start_process", {
    description: DESKGATE_TOOL_DESCRIPTIONS.start_process,
    parameters: StartProcessInput,
    success: StartProcessResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Start process")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true);

  const interactWithProcess = Tool.make("interact_with_process", {
    description: DESKGATE_TOOL_DESCRIPTIONS.interact_with_process,
    parameters: InteractWithProcessInput,
    success: InteractWithProcessResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Interact with process")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true);

  const readProcessOutput = Tool.make("read_process_output", {
    description: DESKGATE_TOOL_DESCRIPTIONS.read_process_output,
    parameters: ReadProcessOutputInput,
    success: ReadProcessOutputResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Read process output")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const forceTerminate = Tool.make("force_terminate", {
    description: DESKGATE_TOOL_DESCRIPTIONS.force_terminate,
    parameters: ForceTerminateInput,
    success: ForceTerminateResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Force terminate process session")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const listSessions = Tool.make("list_sessions", {
    description: DESKGATE_TOOL_DESCRIPTIONS.list_sessions,
    parameters: Schema.Struct({
      sessionId: Schema.optional(Schema.String),
    }),
    success: ListSessionsResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "List process sessions")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const listProcesses = Tool.make("list_processes", {
    description: DESKGATE_TOOL_DESCRIPTIONS.list_processes,
    parameters: ListProcessesInput,
    success: ListProcessesResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "List processes")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const killProcess = Tool.make("kill_process", {
    description: DESKGATE_TOOL_DESCRIPTIONS.kill_process,
    parameters: KillProcessInput,
    success: KillProcessResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Kill Zain process")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const getConfig = Tool.make("get_config", {
    description: DESKGATE_TOOL_DESCRIPTIONS.get_config,
    parameters: Schema.Struct({
      section: Schema.optional(Schema.String),
    }),
    success: GetConfigResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Get DeskGate config")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const setConfigValue = Tool.make("set_config_value", {
    description: DESKGATE_TOOL_DESCRIPTIONS.set_config_value,
    parameters: SetConfigValueInput,
    success: SetConfigValueResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Refused config setter")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false);

  const startSearch = Tool.make("start_search", {
    description: DESKGATE_TOOL_DESCRIPTIONS.start_search,
    parameters: StartSearchInput,
    success: StartSearchResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Start file or content search")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false);

  const getMoreSearchResults = Tool.make("get_more_search_results", {
    description: DESKGATE_TOOL_DESCRIPTIONS.get_more_search_results,
    parameters: GetMoreSearchResultsInput,
    success: GetMoreSearchResultsResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Get more search results")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const stopSearch = Tool.make("stop_search", {
    description: DESKGATE_TOOL_DESCRIPTIONS.stop_search,
    parameters: StopSearchInput,
    success: StopSearchResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "Stop search session")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  const listSearches = Tool.make("list_searches", {
    description: DESKGATE_TOOL_DESCRIPTIONS.list_searches,
    parameters: Schema.Struct({
      sessionId: Schema.optional(Schema.String),
    }),
    success: ListSearchesResult,
    failure: DeskGateError,
    failureMode: "return",
    dependencies,
  })
    .annotate(Tool.Title, "List search sessions")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false);

  return Toolkit.make(
    readFile,
    readMultipleFiles,
    writeFile,
    editBlock,
    createDirectory,
    listDirectory,
    moveFile,
    getFileInfo,
    startProcess,
    interactWithProcess,
    readProcessOutput,
    forceTerminate,
    listSessions,
    listProcesses,
    killProcess,
    getConfig,
    setConfigValue,
    startSearch,
    getMoreSearchResults,
    stopSearch,
    listSearches,
  );
}

export const DeskGateToolkit = makeDeskGateToolkit();
