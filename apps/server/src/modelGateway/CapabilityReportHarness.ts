/**
 * Z-11: local-model capability report harness.
 * Default: cooperative mock OpenAI-compatible HTTP (CI, no paid APIs).
 * Optional: --base-url against a real local runtime (Ollama / llama.cpp).
 * Fail closed on transport / parse / timeout.
 */

// @effect-diagnostics nodeBuiltinImport:off - mock HTTP + report FS for capability harness.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import {
  CAPABILITY_REPORT_SCALE,
  PATH_TO_20,
  SCALED_CAPABILITY_FIXTURES,
  type CapabilityFixture,
  type CapabilityFixtureRole,
  type FixtureMockBehavior,
} from "./CapabilityReportFixtures.ts";
import {
  probeLocalOpenAiCompatible,
  type CapabilityProbeOptions,
  type ProbeFetch,
} from "./CapabilityProbeRunner.ts";

const TOOL_NAME = "probe_ping";
const DEFAULT_OUT_DIR = "D:\\zain-build\\model-gateway";
const DEFAULT_TIMEOUT_MS = 2_500;

export type CapabilityFixtureOutcome = "pass" | "fail" | "error";

export type CapabilityFixtureResult = {
  readonly id: string;
  readonly role: CapabilityFixtureRole;
  readonly description: string;
  readonly expectPass: boolean;
  readonly outcome: CapabilityFixtureOutcome;
  readonly matchedExpectation: boolean;
  readonly latency_ms: number | null;
  readonly detail: string;
};

export type CapabilityReportMode = "mock" | "live";

export type CapabilityReportSummary = {
  readonly generatedAt: string;
  readonly mode: CapabilityReportMode;
  readonly baseUrl: string;
  readonly scale: typeof CAPABILITY_REPORT_SCALE.note;
  readonly fixtureCount: number;
  readonly contractTarget: number;
  readonly pathTo20Count: number;
  readonly matched: number;
  readonly mismatched: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly errorCount: number;
  readonly roles: ReadonlyArray<{
    readonly role: CapabilityFixtureRole;
    readonly count: number;
    readonly matched: number;
  }>;
  readonly pathTo20: typeof PATH_TO_20;
  readonly results: ReadonlyArray<CapabilityFixtureResult>;
  readonly csvPath: string;
  readonly jsonPath: string;
};

export type RunCapabilityReportOptions = {
  readonly outDir?: string;
  /** When set, talk to a real OpenAI-compatible base URL (no mock). */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetch?: ProbeFetch;
  readonly fixtures?: ReadonlyArray<CapabilityFixture>;
  readonly model?: string;
  /** Override run id (default ISO timestamp). */
  readonly runId?: string;
};

function chatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

function completionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/completions`;
}

function readJsonBody(request: NodeHttp.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw.length === 0 ? {} : JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function toolOkPayload(): unknown {
  return {
    choices: [
      {
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: TOOL_NAME, arguments: '{"message":"hello"}' },
            },
          ],
        },
      },
    ],
  };
}

function payloadForBehavior(
  behavior: FixtureMockBehavior,
  body: Record<string, unknown>,
): { readonly status: number; readonly payload: unknown; readonly stream?: boolean } {
  switch (behavior) {
    case "hang":
      return { status: 200, payload: null };
    case "http_500":
      return { status: 500, payload: { error: "boom" } };
    case "chat_ok":
      return {
        status: 200,
        payload: {
          choices: [{ message: { role: "assistant", content: "pong: capability fixture" } }],
        },
      };
    case "chat_empty":
      return { status: 200, payload: { choices: [] } };
    case "chat_stream_ok":
      return {
        status: 200,
        stream: true,
        payload: [
          { choices: [{ delta: { role: "assistant", content: "pong" } }] },
          { choices: [{ delta: { content: "-stream" } }] },
        ],
      };
    case "tool_ok":
      return { status: 200, payload: toolOkPayload() };
    case "tool_missing":
      return {
        status: 200,
        payload: { choices: [{ message: { role: "assistant", content: "no tools" } }] },
      };
    case "tool_wrong_name":
      return {
        status: 200,
        payload: {
          choices: [
            {
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "call_x",
                    type: "function",
                    function: { name: "other_tool", arguments: "{}" },
                  },
                ],
              },
            },
          ],
        },
      };
    case "schema_ok":
      return {
        status: 200,
        payload: { choices: [{ message: { role: "assistant", content: '{"ok":true}' } }] },
      };
    case "schema_bad":
      return {
        status: 200,
        payload: { choices: [{ message: { role: "assistant", content: "not-json" } }] },
      };
    case "schema_nested_ok":
      return {
        status: 200,
        payload: {
          choices: [
            {
              message: {
                role: "assistant",
                content: '{"ok":true,"meta":{"role":"json_schema"}}',
              },
            },
          ],
        },
      };
    case "fim_ok": {
      const prompt = typeof body.prompt === "string" ? body.prompt : "";
      return {
        status: 200,
        payload: {
          choices: [{ text: prompt.includes("<FILL>") ? "filled" : "fim-content", index: 0 }],
        },
      };
    }
    case "fim_missing":
      return { status: 200, payload: { choices: [{ text: "", index: 0 }] } };
  }
}

/**
 * Mock OpenAI-compatible server that switches behavior via
 * `x-zain-fixture-behavior` header (set by the harness fetch wrapper).
 */
export async function startCapabilityMockServer(): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  const server = NodeHttp.createServer((request, response) => {
    void (async () => {
      const behaviorHeader = request.headers["x-zain-fixture-behavior"];
      const behavior = (
        typeof behaviorHeader === "string" ? behaviorHeader : "chat_ok"
      ) as FixtureMockBehavior;

      if (behavior === "hang") {
        return;
      }

      const url = request.url ?? "";
      const isChat = request.method === "POST" && url.endsWith("/chat/completions");
      const isCompletions = request.method === "POST" && url.endsWith("/completions");
      if (!isChat && !isCompletions) {
        response.writeHead(404);
        response.end();
        return;
      }

      const body = (await readJsonBody(request)) as Record<string, unknown>;
      const shaped = payloadForBehavior(behavior, body);

      if (shaped.stream) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const chunks = shaped.payload as ReadonlyArray<unknown>;
        for (const chunk of chunks) {
          response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
        response.write("data: [DONE]\n\n");
        response.end();
        return;
      }

      response.writeHead(shaped.status, { "content-type": "application/json" });
      response.end(JSON.stringify(shaped.payload));
    })().catch(() => {
      response.writeHead(500);
      response.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as NodeNet.AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function behaviorFetch(behavior: FixtureMockBehavior, baseFetch: ProbeFetch): ProbeFetch {
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("x-zain-fixture-behavior", behavior);
    return baseFetch(input, { ...init, headers });
  };
}

async function postJson(
  url: string,
  body: Record<string, unknown>,
  options: { readonly timeoutMs: number; readonly fetch: ProbeFetch },
): Promise<
  { readonly ok: true; readonly json: unknown } | { readonly ok: false; readonly reason: string }
> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await options.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, reason: `http_${response.status}` };
    const json: unknown = await response.json();
    return { ok: true, json };
  } catch (error) {
    const reason = error instanceof Error ? error.name : "error";
    return { ok: false, reason };
  } finally {
    clearTimeout(timer);
  }
}

async function postStreamChat(
  url: string,
  body: Record<string, unknown>,
  options: { readonly timeoutMs: number; readonly fetch: ProbeFetch },
): Promise<
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string }
> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await options.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ ...body, stream: true }),
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, reason: `http_${response.status}` };
    const text = await response.text();
    return { ok: true, text };
  } catch (error) {
    const reason = error instanceof Error ? error.name : "error";
    return { ok: false, reason };
  } finally {
    clearTimeout(timer);
  }
}

function messageContent(json: unknown): string | null {
  if (json === null || typeof json !== "object") return null;
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (first === null || typeof first !== "object") return null;
  const message = (first as { message?: unknown }).message;
  if (message === null || typeof message !== "object") return null;
  const content = (message as { content?: unknown }).content;
  return typeof content === "string" ? content : null;
}

function completionText(json: unknown): string | null {
  if (json === null || typeof json !== "object") return null;
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (first === null || typeof first !== "object") return null;
  const text = (first as { text?: unknown }).text;
  return typeof text === "string" ? text : null;
}

function hasNestedSchemaPayload(json: unknown): boolean {
  const content = messageContent(json);
  if (!content) return false;
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed === null || typeof parsed !== "object") return false;
    const meta = (parsed as { meta?: unknown }).meta;
    return (
      typeof (parsed as { ok?: unknown }).ok === "boolean" &&
      meta !== null &&
      typeof meta === "object" &&
      typeof (meta as { role?: unknown }).role === "string"
    );
  } catch {
    return false;
  }
}

function streamHasContent(text: string): boolean {
  if (!text.includes("data:")) return false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice(5).trim();
    if (data === "[DONE]") continue;
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed === null || typeof parsed !== "object") continue;
      const choices = (parsed as { choices?: unknown }).choices;
      if (!Array.isArray(choices) || choices.length === 0) continue;
      const delta = (choices[0] as { delta?: { content?: unknown } } | undefined)?.delta;
      if (delta && typeof delta.content === "string" && delta.content.length > 0) return true;
    } catch {
      // keep scanning
    }
  }
  return false;
}

async function runOneFixture(
  fixture: CapabilityFixture,
  baseUrl: string,
  options: {
    readonly timeoutMs: number;
    readonly fetch: ProbeFetch;
    readonly model: string;
    readonly mode: CapabilityReportMode;
  },
): Promise<CapabilityFixtureResult> {
  const started = Date.now();
  const model = fixture.model ?? options.model;
  const fetchImpl =
    options.mode === "mock" ? behaviorFetch(fixture.mockBehavior, options.fetch) : options.fetch;

  try {
    let outcome: CapabilityFixtureOutcome = "fail";
    let detail = "";

    switch (fixture.role) {
      case "tool_calls": {
        const measured = await probeLocalOpenAiCompatible(baseUrl, {
          timeoutMs: options.timeoutMs,
          fetch: fetchImpl,
          model,
          checkJsonSchema: false,
        } satisfies CapabilityProbeOptions);
        outcome = measured.tool_calls === "pass" ? "pass" : "fail";
        detail = `tool_calls=${measured.tool_calls}`;
        break;
      }
      case "json_schema": {
        if (fixture.mockBehavior === "schema_nested_ok" && options.mode === "mock") {
          const result = await postJson(
            chatCompletionsUrl(baseUrl),
            {
              model,
              messages: [{ role: "user", content: "Return nested JSON." }],
              response_format: {
                type: "json_schema",
                json_schema: {
                  name: "nested",
                  schema: {
                    type: "object",
                    properties: {
                      ok: { type: "boolean" },
                      meta: {
                        type: "object",
                        properties: { role: { type: "string" } },
                        required: ["role"],
                      },
                    },
                    required: ["ok", "meta"],
                  },
                },
              },
            },
            { timeoutMs: options.timeoutMs, fetch: fetchImpl },
          );
          if (!result.ok) {
            outcome = "fail";
            detail = result.reason;
          } else {
            outcome = hasNestedSchemaPayload(result.json) ? "pass" : "fail";
            detail = outcome === "pass" ? "nested_schema_ok" : "nested_schema_mismatch";
          }
        } else {
          const measured = await probeLocalOpenAiCompatible(baseUrl, {
            timeoutMs: options.timeoutMs,
            fetch: fetchImpl,
            model,
            checkJsonSchema: true,
          });
          outcome = measured.json_schema === "pass" ? "pass" : "fail";
          detail = `json_schema=${measured.json_schema};tool_calls=${measured.tool_calls}`;
        }
        break;
      }
      case "chat":
      case "latency": {
        if (fixture.mockBehavior === "chat_stream_ok" || fixture.id === "chat_stream_tokens") {
          const result = await postStreamChat(
            chatCompletionsUrl(baseUrl),
            {
              model,
              messages: [{ role: "user", content: "Say pong." }],
            },
            { timeoutMs: options.timeoutMs, fetch: fetchImpl },
          );
          if (!result.ok) {
            outcome = "fail";
            detail = result.reason;
          } else {
            outcome = streamHasContent(result.text) ? "pass" : "fail";
            detail = outcome === "pass" ? "stream_delta_ok" : "stream_missing_content";
          }
        } else {
          const result = await postJson(
            chatCompletionsUrl(baseUrl),
            {
              model,
              messages: [{ role: "user", content: "Reply with pong." }],
            },
            { timeoutMs: options.timeoutMs, fetch: fetchImpl },
          );
          if (!result.ok) {
            outcome = "fail";
            detail = result.reason;
          } else {
            const content = messageContent(result.json);
            outcome = content !== null && content.trim().length > 0 ? "pass" : "fail";
            detail = content === null ? "empty_choices" : `content_len=${content.trim().length}`;
          }
        }
        break;
      }
      case "fim": {
        const result = await postJson(
          completionsUrl(baseUrl),
          {
            model,
            prompt: "function add(a,b){<FILL>}",
            suffix: "}",
            max_tokens: 32,
          },
          { timeoutMs: options.timeoutMs, fetch: fetchImpl },
        );
        if (!result.ok) {
          outcome = "fail";
          detail = result.reason;
        } else {
          const text = completionText(result.json);
          outcome = text !== null && text.trim().length > 0 ? "pass" : "fail";
          detail = text === null ? "fim_empty" : `fim_len=${text.trim().length}`;
        }
        break;
      }
    }

    const latency_ms = Date.now() - started;
    const matchedExpectation =
      (fixture.expectPass && outcome === "pass") || (!fixture.expectPass && outcome === "fail");

    return {
      id: fixture.id,
      role: fixture.role,
      description: fixture.description,
      expectPass: fixture.expectPass,
      outcome,
      matchedExpectation,
      latency_ms,
      detail,
    };
  } catch (error) {
    return {
      id: fixture.id,
      role: fixture.role,
      description: fixture.description,
      expectPass: fixture.expectPass,
      outcome: "error",
      matchedExpectation: false,
      latency_ms: Date.now() - started,
      detail: error instanceof Error ? error.message : "unknown_error",
    };
  }
}

function csvEscape(value: string | number | boolean | null): string {
  const s = value === null ? "" : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

function writeCsv(path: string, results: ReadonlyArray<CapabilityFixtureResult>): void {
  const header = [
    "id",
    "role",
    "expect_pass",
    "outcome",
    "matched_expectation",
    "latency_ms",
    "detail",
    "description",
  ];
  const lines = [header.join(",")];
  for (const row of results) {
    lines.push(
      [
        row.id,
        row.role,
        row.expectPass,
        row.outcome,
        row.matchedExpectation,
        row.latency_ms,
        row.detail,
        row.description,
      ]
        .map(csvEscape)
        .join(","),
    );
  }
  NodeFS.writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
}

function summarizeRoles(
  results: ReadonlyArray<CapabilityFixtureResult>,
): CapabilityReportSummary["roles"] {
  const roles: CapabilityFixtureRole[] = ["chat", "tool_calls", "json_schema", "latency", "fim"];
  return roles.map((role) => {
    const subset = results.filter((r) => r.role === role);
    return {
      role,
      count: subset.length,
      matched: subset.filter((r) => r.matchedExpectation).length,
    };
  });
}

/**
 * Run the scaled fixture set against mock HTTP (default) or a live --base-url.
 * Always writes CSV + JSON under outDir (default D:\zain-build\model-gateway).
 */
export async function runCapabilityReport(
  options: RunCapabilityReportOptions = {},
): Promise<CapabilityReportSummary> {
  const outDir = NodePath.resolve(options.outDir ?? DEFAULT_OUT_DIR);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fixtures = options.fixtures ?? SCALED_CAPABILITY_FIXTURES;
  const model = options.model ?? "capability-probe";
  const runId = options.runId ?? new Date().toISOString().replace(/[:.]/g, "-");
  const mode: CapabilityReportMode = options.baseUrl ? "live" : "mock";

  NodeFS.mkdirSync(outDir, { recursive: true });

  let baseUrl = options.baseUrl?.replace(/\/+$/, "") ?? "";
  let closeMock: (() => Promise<void>) | null = null;
  const baseFetch = options.fetch ?? globalThis.fetch.bind(globalThis);

  if (mode === "mock") {
    const mock = await startCapabilityMockServer();
    baseUrl = mock.baseUrl;
    closeMock = mock.close;
  }

  try {
    const results: CapabilityFixtureResult[] = [];
    for (const fixture of fixtures) {
      // Live mode: skip fixtures that only assert mock fail-closed shapes unless they
      // are still meaningful (timeouts / empty). Negative mock-only shapes still run
      // against live endpoints and are expected to fail closed when the model is weak.
      results.push(
        await runOneFixture(fixture, baseUrl, {
          timeoutMs,
          fetch: baseFetch,
          model,
          mode,
        }),
      );
    }

    const csvPath = NodePath.join(outDir, `z11-capability-report-${runId}.csv`);
    const jsonPath = NodePath.join(outDir, `z11-capability-report-${runId}.json`);
    writeCsv(csvPath, results);

    const matched = results.filter((r) => r.matchedExpectation).length;
    const summary: CapabilityReportSummary = {
      generatedAt: new Date().toISOString(),
      mode,
      baseUrl,
      scale: CAPABILITY_REPORT_SCALE.note,
      fixtureCount: results.length,
      contractTarget: CAPABILITY_REPORT_SCALE.contractTarget,
      pathTo20Count: PATH_TO_20.length,
      matched,
      mismatched: results.length - matched,
      passCount: results.filter((r) => r.outcome === "pass").length,
      failCount: results.filter((r) => r.outcome === "fail").length,
      errorCount: results.filter((r) => r.outcome === "error").length,
      roles: summarizeRoles(results),
      pathTo20: PATH_TO_20,
      results,
      csvPath,
      jsonPath,
    };

    NodeFS.writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    return summary;
  } finally {
    if (closeMock) await closeMock();
  }
}

/** Exit code helper: 0 when every fixture matched expectation; else 1 (fail closed). */
export function capabilityReportExitCode(summary: CapabilityReportSummary): number {
  return summary.mismatched === 0 && summary.errorCount === 0 ? 0 : 1;
}
