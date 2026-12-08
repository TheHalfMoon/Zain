/**
 * Wire types for `zain-harness-api` (protocol v1).
 */
export const API_VERSION_MAJOR = 1;
export const API_VERSION_MINOR = 11;

export type ErrorCode =
  | "unsupported_version"
  | "unknown_request"
  | "unknown_session"
  | "invalid_request"
  | "internal";

export type TurnStopReason =
  | "interrupted"
  | "failure"
  | "crash"
  | "provider_guardrail"
  | "limit_reached"
  | "unknown";

export type RuntimeCommand =
  | "skills"
  | "context"
  | "info"
  | "cache"
  | "memory"
  | "swarm"
  | "agents"
  | "autonomy"
  | "subagent_model"
  | "autoreview"
  | "autojudge"
  | "transport"
  | "fast"
  | "telemetry"
  | "subscription"
  | "overnight"
  | "productivity"
  | "initiatives"
  | "premium"
  | "provider_test_coverage"
  | "refresh_model_list"
  | "continue"
  | "resume_all"
  | "remote"
  | "server_reload"
  | "review"
  | "judge"
  | "subagent"
  | "auth"
  | "logout";

export interface ModelRouteInfo {
  readonly model: string;
  readonly provider: string;
  readonly api_method: string;
  readonly available: boolean;
  readonly detail: string;
  readonly usage?: unknown;
}

export interface SessionToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface ToolConfiguration {
  readonly enabled?: string[] | null;
  readonly disabled?: string[];
  readonly custom?: SessionToolDefinition[];
}

export interface SessionInfo {
  readonly session_id: string;
  readonly parent_session_id?: string;
  readonly agent_label?: string;
  readonly swarm_status?: string;
  readonly working_dir?: string;
  readonly title?: string;
  readonly status: string;
  readonly user_connected?: boolean;
  readonly transcript_bytes?: number;
  readonly archived?: boolean;
  readonly archived_at_ms?: number;
}

export interface HistoryTool {
  readonly id: string;
  readonly name: string;
  readonly input?: unknown;
}

export interface HistoryMessage {
  readonly role: string;
  readonly content: string;
  readonly tool?: HistoryTool;
}

export type ImageAttachment = readonly [string, string];

export type ApiRequest =
  | {
      readonly req: "hello";
      readonly min_version: number;
      readonly max_version: number;
      readonly client: string;
      readonly supports_user_response?: boolean;
      readonly auth_token?: string;
    }
  | { readonly req: "ping" }
  | {
      readonly req: "list_sessions";
      readonly include_archived?: boolean;
      readonly limit?: number;
    }
  | {
      readonly req: "create_session";
      readonly working_dir?: string;
      readonly system_prompt?: string;
    }
  | { readonly req: "attach_session"; readonly session_id: string }
  | { readonly req: "detach_session"; readonly session_id: string }
  | { readonly req: "archive_session"; readonly session_id: string }
  | { readonly req: "restore_session"; readonly session_id: string }
  | { readonly req: "fork_session"; readonly session_id: string }
  | {
      readonly req: "configure_tools";
      readonly session_id: string;
      readonly tools: ToolConfiguration;
    }
  | { readonly req: "list_tools"; readonly session_id: string }
  | { readonly req: "get_history"; readonly session_id: string }
  | { readonly req: "clear"; readonly session_id: string }
  | {
      readonly req: "send_message";
      readonly session_id: string;
      readonly content: string;
      readonly system_reminder?: string;
      readonly images?: ReadonlyArray<ImageAttachment>;
      readonly no_reply?: boolean;
    }
  | {
      readonly req: "tool_result";
      readonly session_id: string;
      readonly call_id: string;
      readonly output: string;
      readonly error?: string;
    }
  | { readonly req: "cancel"; readonly session_id: string }
  | {
      readonly req: "set_context_cap";
      readonly session_id: string;
      readonly max_context_tokens?: number | null;
    }
  | { readonly req: "compact"; readonly session_id: string }
  | {
      readonly req: "runtime_command";
      readonly session_id: string;
      readonly command: RuntimeCommand;
      readonly args?: ReadonlyArray<string>;
    }
  | { readonly req: "get_runtime_info"; readonly session_id: string }
  | { readonly req: "list_models"; readonly session_id: string }
  | { readonly req: "transfer_session"; readonly session_id: string }
  | {
      readonly req: "peek_session";
      readonly session_id: string;
      readonly limit?: number;
    }
  | {
      readonly req: "soft_interrupt";
      readonly session_id: string;
      readonly content: string;
      readonly images?: ReadonlyArray<ImageAttachment>;
      readonly urgent?: boolean;
      readonly client_id?: string;
    }
  | {
      readonly req: "cancel_soft_interrupts";
      readonly session_id: string;
      readonly client_ids?: ReadonlyArray<string>;
    };

export type ClientFrame = ApiRequest & {
  readonly v: number;
  readonly id: number;
};

export type ApiEvent =
  | {
      readonly ev: "hello_ok";
      readonly version: number;
      readonly server: string;
      readonly capabilities?: string[];
    }
  | { readonly ev: "ok" }
  | { readonly ev: "pong" }
  | { readonly ev: "error"; readonly code: ErrorCode | string; readonly message: string }
  | { readonly ev: "sessions"; readonly sessions: SessionInfo[] }
  | { readonly ev: "attached"; readonly session: SessionInfo }
  | { readonly ev: "session_forked"; readonly session: SessionInfo }
  | { readonly ev: "tools"; readonly session_id: string; readonly tools: SessionToolDefinition[] }
  | { readonly ev: "history"; readonly session_id: string; readonly messages: HistoryMessage[] }
  | { readonly ev: "message_accepted"; readonly session_id: string }
  | {
      readonly ev: "session_status";
      readonly session_id: string;
      readonly status: string;
      readonly pending_soft_interrupts?: number;
    }
  | {
      readonly ev: "tool_start";
      readonly session_id: string;
      readonly call_id: string;
      readonly name: string;
    }
  | {
      readonly ev: "tool_call";
      readonly session_id: string;
      readonly call_id: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    }
  | {
      readonly ev: "tool_done";
      readonly session_id: string;
      readonly call_id: string;
      readonly name: string;
      readonly output: string;
      readonly error?: string;
    }
  | {
      readonly ev: "text_delta";
      readonly session_id: string;
      readonly text: string;
      readonly message_id?: string;
    }
  | { readonly ev: "text_done"; readonly session_id: string; readonly message_id?: string }
  | {
      readonly ev: "turn_stopped";
      readonly session_id: string;
      readonly reason: TurnStopReason | string;
      readonly message: string;
    }
  | {
      readonly ev: "turn_done";
      readonly session_id: string;
      readonly pending_soft_interrupts?: number;
    }
  | {
      readonly ev: "context_cap_changed";
      readonly session_id: string;
      readonly max_context_tokens?: number | null;
      readonly effective_budget: number;
    }
  | { readonly ev: "compacted"; readonly session_id: string; readonly message: string }
  | {
      readonly ev: "runtime_command_result";
      readonly session_id: string;
      readonly command: RuntimeCommand;
      readonly data: Record<string, unknown>;
      readonly message: string;
    }
  | {
      readonly ev: "runtime_info";
      readonly session_id: string;
      readonly provider?: string;
      readonly model?: string;
      readonly reasoning_effort?: string;
      readonly auth_method?: string;
      readonly account_label?: string;
      readonly routes: ModelRouteInfo[];
    }
  | {
      readonly ev: "models";
      readonly session_id: string;
      readonly models: string[];
      readonly current?: string;
    }
  | {
      readonly ev: "token_usage";
      readonly session_id: string;
      readonly input: number;
      readonly output: number;
      readonly cache_read_input?: number;
      readonly cache_creation_input?: number;
      readonly effective_budget?: number;
    }
  | {
      readonly ev: "soft_interrupt_injected";
      readonly session_id: string;
      readonly client_ids: string[];
      readonly point: string;
      readonly tools_skipped?: number;
      readonly display_role?: string;
    }
  | {
      readonly ev: "soft_interrupts_cancelled";
      readonly cancelled: string[];
      readonly not_queued: string[];
    };

export type ServerFrame = ApiEvent & {
  readonly v: number;
  readonly reply_to?: number;
};
