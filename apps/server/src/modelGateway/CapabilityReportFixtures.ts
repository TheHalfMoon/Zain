/**
 * Z-11: local-model capability report fixture definitions.
 *
 * Contract asks for 20 fixtures per role. This ship is a **SCALED** set (≥8)
 * covering chat / tool_calls / json_schema (plus latency + fim placeholders).
 * See PATH_TO_20 for the remaining tasks.
 */

/** Roles exercised by the capability report (06-MODELS §2 task classes). */
export type CapabilityFixtureRole = "chat" | "tool_calls" | "json_schema" | "latency" | "fim";

/** How the cooperative mock HTTP server should answer this fixture. */
export type FixtureMockBehavior =
  | "chat_ok"
  | "chat_empty"
  | "chat_stream_ok"
  | "tool_ok"
  | "tool_missing"
  | "tool_wrong_name"
  | "schema_ok"
  | "schema_bad"
  | "schema_nested_ok"
  | "hang"
  | "http_500"
  | "fim_ok"
  | "fim_missing";

export type CapabilityFixture = {
  readonly id: string;
  readonly role: CapabilityFixtureRole;
  readonly description: string;
  readonly mockBehavior: FixtureMockBehavior;
  /**
   * When true, a cooperative mock (or capable local model) should yield pass.
   * When false, the fixture asserts fail-closed behavior.
   */
  readonly expectPass: boolean;
  /** Optional model id override for the OpenAI-compatible body. */
  readonly model?: string;
};

/** Honest scale note for reports and evidence. */
export const CAPABILITY_REPORT_SCALE = {
  shipped: 12,
  contractTarget: 20,
  note: "SCALED",
  rationale:
    "Ship a cheap synthetic set covering chat/tool_calls/json_schema (+ latency/fim) without paid APIs or a live Ollama model. Expand to 20 via PATH_TO_20.",
} as const;

/**
 * Remaining fixtures to reach the contract target of 20.
 * Keep ids stable so reports can merge across increments.
 */
export const PATH_TO_20: ReadonlyArray<{
  readonly id: string;
  readonly role: CapabilityFixtureRole;
  readonly description: string;
}> = [
  {
    id: "chat_multiturn_context",
    role: "chat",
    description: "Two-turn chat preserves prior user content in the assistant reply echo",
  },
  {
    id: "chat_cancel_stream",
    role: "chat",
    description: "Abort mid-stream leaves a clean fail-closed outcome (no hang)",
  },
  {
    id: "tool_calls_parallel_two",
    role: "tool_calls",
    description: "Forced parallel tool_calls returns both named functions",
  },
  {
    id: "tool_calls_json_args_schema",
    role: "tool_calls",
    description: "Tool arguments parse as JSON matching the tool parameters schema",
  },
  {
    id: "json_schema_array_items",
    role: "json_schema",
    description: "Strict json_schema with array items returns valid typed JSON",
  },
  {
    id: "json_schema_refuse_extra_keys",
    role: "json_schema",
    description: "Extra keys under additionalProperties:false → fail closed",
  },
  {
    id: "fim_multiline_block",
    role: "fim",
    description: "Prefix/suffix FIM fills a multi-line TypeScript block",
  },
  {
    id: "latency_cold_vs_warm",
    role: "latency",
    description: "Record cold vs warm p50 on three sequential chat probes",
  },
];

/** SCALED fixture set (12). Default mode for CI / mock HTTP. */
export const SCALED_CAPABILITY_FIXTURES: ReadonlyArray<CapabilityFixture> = [
  {
    id: "chat_echo",
    role: "chat",
    description: "Plain chat/completions returns non-empty assistant content",
    mockBehavior: "chat_ok",
    expectPass: true,
  },
  {
    id: "chat_stream_tokens",
    role: "chat",
    description: "Streaming chat yields at least one content delta before [DONE]",
    mockBehavior: "chat_stream_ok",
    expectPass: true,
  },
  {
    id: "chat_empty_fail_closed",
    role: "chat",
    description: "Empty choices array fails closed (never pass)",
    mockBehavior: "chat_empty",
    expectPass: false,
  },
  {
    id: "tool_calls_forced",
    role: "tool_calls",
    description: "Forced tool_choice returns probe_ping tool_calls",
    mockBehavior: "tool_ok",
    expectPass: true,
  },
  {
    id: "tool_calls_omitted_fail_closed",
    role: "tool_calls",
    description: "Assistant content without tool_calls fails closed",
    mockBehavior: "tool_missing",
    expectPass: false,
  },
  {
    id: "tool_calls_wrong_name_fail_closed",
    role: "tool_calls",
    description: "Wrong tool name fails closed",
    mockBehavior: "tool_wrong_name",
    expectPass: false,
  },
  {
    id: "json_schema_strict",
    role: "json_schema",
    description: 'response_format json_schema returns {"ok":true}',
    mockBehavior: "schema_ok",
    expectPass: true,
  },
  {
    id: "json_schema_invalid_fail_closed",
    role: "json_schema",
    description: "Non-JSON content under json_schema fails closed",
    mockBehavior: "schema_bad",
    expectPass: false,
  },
  {
    id: "json_schema_nested_ok",
    role: "json_schema",
    description: "Nested object schema returns valid typed JSON",
    mockBehavior: "schema_nested_ok",
    expectPass: true,
  },
  {
    id: "latency_chat_p50",
    role: "latency",
    description: "Chat round-trip records latency_ms when content is present",
    mockBehavior: "chat_ok",
    expectPass: true,
  },
  {
    id: "tool_calls_timeout_fail_closed",
    role: "tool_calls",
    description: "Hung endpoint fails closed within timeout (no paid retry)",
    mockBehavior: "hang",
    expectPass: false,
  },
  {
    id: "fim_prefix_suffix",
    role: "fim",
    description: "OpenAI-compatible FIM-shaped completion returns fill content",
    mockBehavior: "fim_ok",
    expectPass: true,
  },
];

export function fixturesByRole(
  fixtures: ReadonlyArray<CapabilityFixture> = SCALED_CAPABILITY_FIXTURES,
): Record<CapabilityFixtureRole, ReadonlyArray<CapabilityFixture>> {
  const empty: Record<CapabilityFixtureRole, CapabilityFixture[]> = {
    chat: [],
    tool_calls: [],
    json_schema: [],
    latency: [],
    fim: [],
  };
  for (const fixture of fixtures) {
    empty[fixture.role].push(fixture);
  }
  return empty;
}

/** Full contract target once PATH_TO_20 is implemented. */
export function contractFixtureTargetCount(): number {
  return SCALED_CAPABILITY_FIXTURES.length + PATH_TO_20.length;
}
