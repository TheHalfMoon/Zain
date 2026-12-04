// @effect-diagnostics nodeBuiltinImport:off - mock OpenAI-compatible HTTP server for probe tests.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { probeAndRecordLocalRoute, probeLocalOpenAiCompatible } from "./CapabilityProbeRunner.ts";
import {
  defaultBudgetFields,
  ModelRouteRegistry,
  unprobedResult,
  type LocalOpenAiCompatibleRoute,
} from "./ModelRouteRegistry.ts";

type MockMode =
  | "tool_ok"
  | "tool_missing"
  | "schema_ok"
  | "schema_bad"
  | "fim_ok"
  | "fim_empty"
  | "hang"
  | "500";

function readJsonBody(request: NodeHttp.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

async function startMockServer(mode: MockMode): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = NodeHttp.createServer((request, response) => {
    void (async () => {
      if (
        request.method !== "POST" ||
        (!request.url?.endsWith("/chat/completions") && !request.url?.endsWith("/completions"))
      ) {
        response.writeHead(404);
        response.end();
        return;
      }

      if (mode === "hang") {
        // Leave the request open until the client aborts / server closes.
        return;
      }

      if (mode === "500") {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "boom" }));
        return;
      }

      if (!request.url.endsWith("/chat/completions") && request.url.endsWith("/completions")) {
        const payload =
          mode === "fim_ok" ? { choices: [{ text: "a + b" }] } : { choices: [{ text: "   " }] };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
        return;
      }

      const body = (await readJsonBody(request)) as {
        tools?: unknown;
        response_format?: unknown;
      };

      let payload: unknown;
      if (mode === "tool_ok" && body.tools) {
        payload = {
          choices: [
            {
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "probe_ping", arguments: '{"message":"hello"}' },
                  },
                ],
              },
            },
          ],
        };
      } else if (mode === "tool_missing" && body.tools) {
        payload = {
          choices: [{ message: { role: "assistant", content: "no tools here" } }],
        };
      } else if (mode === "schema_ok" && body.response_format) {
        payload = {
          choices: [{ message: { role: "assistant", content: '{"ok":true}' } }],
        };
      } else if (mode === "schema_bad" && body.response_format) {
        payload = {
          choices: [{ message: { role: "assistant", content: "not-json" } }],
        };
      } else if (body.tools) {
        // Combined modes: tool pass by default when schema modes also serve tools.
        payload = {
          choices: [
            {
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "probe_ping", arguments: '{"message":"hello"}' },
                  },
                ],
              },
            },
          ],
        };
      } else {
        payload = { choices: [{ message: { role: "assistant", content: "{}" } }] };
      }

      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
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

const localRoute = (baseUrl: string): LocalOpenAiCompatibleRoute => ({
  id: "local-mock",
  kind: "local_openai_compatible",
  label: "Mock local",
  baseUrl,
  processImage: null,
  allowedProcessImageNames: ["ollama.exe"],
  sessionToken: null,
  data_classes_allowed: ["public", "private-plan", "private-code"],
  probe: unprobedResult("local"),
  ...defaultBudgetFields(),
});

describe("Z-11 CapabilityProbeRunner", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  it("records tool_calls pass against a mock OpenAI-compatible server", async () => {
    const mock = await startMockServer("tool_ok");
    closers.push(mock.close);

    const registry = new ModelRouteRegistry([localRoute(mock.baseUrl)]);
    const probe = await probeAndRecordLocalRoute(registry, "local-mock", { timeoutMs: 1_000 });

    expect(probe).not.toBeNull();
    expect(probe?.tool_calls).toBe("pass");
    expect(probe?.json_schema).toBe("unprobed");
    expect(probe?.latency_p50_ms).not.toBeNull();
    expect(registry.get("local-mock")?.probe.tool_calls).toBe("pass");
  });

  it("fails closed when the completion omits tool_calls", async () => {
    const mock = await startMockServer("tool_missing");
    closers.push(mock.close);

    const result = await probeLocalOpenAiCompatible(mock.baseUrl, { timeoutMs: 1_000 });
    expect(result.tool_calls).toBe("fail");
    expect(result.latency_p50_ms).toBeNull();
  });

  it("optionally probes json_schema and records pass", async () => {
    const mock = await startMockServer("schema_ok");
    closers.push(mock.close);

    const registry = new ModelRouteRegistry([localRoute(mock.baseUrl)]);
    const probe = await probeAndRecordLocalRoute(registry, "local-mock", {
      timeoutMs: 1_000,
      checkJsonSchema: true,
    });

    expect(probe?.tool_calls).toBe("pass");
    expect(probe?.json_schema).toBe("pass");
    expect(registry.get("local-mock")?.probe.json_schema).toBe("pass");
  });

  it("fails json_schema when content is not schema-shaped JSON", async () => {
    const mock = await startMockServer("schema_bad");
    closers.push(mock.close);

    const result = await probeLocalOpenAiCompatible(mock.baseUrl, {
      timeoutMs: 1_000,
      checkJsonSchema: true,
    });
    expect(result.tool_calls).toBe("pass");
    expect(result.json_schema).toBe("fail");
  });

  it("fails closed on HTTP errors", async () => {
    const mock = await startMockServer("500");
    closers.push(mock.close);

    const result = await probeLocalOpenAiCompatible(mock.baseUrl, { timeoutMs: 1_000 });
    expect(result.tool_calls).toBe("fail");
  });

  it("fails closed on timeout / unreachable endpoint", async () => {
    const hang = await startMockServer("hang");
    closers.push(hang.close);

    const result = await probeLocalOpenAiCompatible(hang.baseUrl, { timeoutMs: 80 });
    expect(result.tool_calls).toBe("fail");

    const unreachable = await probeLocalOpenAiCompatible("http://127.0.0.1:9", {
      timeoutMs: 80,
    });
    expect(unreachable.tool_calls).toBe("fail");
  });

  it("uses an injected fetch stub without a real server", async () => {
    const fetchStub: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "call_stub",
                    type: "function",
                    function: { name: "probe_ping", arguments: '{"message":"hi"}' },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const result = await probeLocalOpenAiCompatible("http://stub.local/v1", {
      fetch: fetchStub,
      timeoutMs: 500,
    });
    expect(result.tool_calls).toBe("pass");
    expect(result.fim).toBe("unprobed");
  });

  it("probes fim on /v1/completions and records pass vs fail fail-closed", async () => {
    const fimOkMock = await startMockServer("fim_ok");
    closers.push(fimOkMock.close);
    const registry = new ModelRouteRegistry([localRoute(fimOkMock.baseUrl)]);
    const okProbe = await probeAndRecordLocalRoute(registry, "local-mock", {
      timeoutMs: 1_000,
      checkFim: true,
    });
    expect(okProbe?.fim).toBe("pass");
    expect(registry.get("local-mock")?.probe.fim).toBe("pass");

    const fimEmptyMock = await startMockServer("fim_empty");
    closers.push(fimEmptyMock.close);
    const failRes = await probeLocalOpenAiCompatible(fimEmptyMock.baseUrl, {
      timeoutMs: 1_000,
      checkFim: true,
    });
    expect(failRes.fim).toBe("fail");
  });
});
