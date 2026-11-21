import { describe, expect, it } from "vite-plus/test";

import {
  authorizeLocalEndpointBinding,
  checkLocalEndpointBinding,
  DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES,
  findListeningPidInNetstat,
  findLocalRouteForBaseUrl,
  parseLocalhostListenPort,
  processImageBasename,
} from "./LocalEndpointBinding.ts";
import {
  defaultBudgetFields,
  unprobedResult,
  type LocalOpenAiCompatibleRoute,
} from "./ModelRouteRegistry.ts";

const ollamaRoute: LocalOpenAiCompatibleRoute = {
  id: "local:ollama",
  kind: "local_openai_compatible",
  label: "Ollama",
  baseUrl: "http://127.0.0.1:11434/v1",
  processImage: null,
  allowedProcessImageNames: [...DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES],
  sessionToken: null,
  data_classes_allowed: ["public", "private-code"],
  probe: unprobedResult("local"),
  ...defaultBudgetFields(),
};

describe("Z-11 LocalEndpointBinding", () => {
  it("parses localhost listen ports and rejects non-local URLs", () => {
    expect(parseLocalhostListenPort("http://127.0.0.1:11434/v1")).toBe(11434);
    expect(parseLocalhostListenPort("http://localhost:8080")).toBe(8080);
    expect(parseLocalhostListenPort("https://api.openai.com/v1")).toBeNull();
  });

  it("refuses a spoofed localhost listener with the wrong process image", () => {
    const result = authorizeLocalEndpointBinding({
      baseUrl: "http://127.0.0.1:11434/v1",
      policy: {
        allowedProcessImageNames: ["ollama.exe", "llama-server.exe"],
        sessionToken: null,
      },
      listeningProcess: {
        pid: 1234,
        imagePath: String.raw`C:\Users\agent\spoofed-listener.exe`,
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("spoofed-listener.exe");
    expect(result.reason).toContain("not in allowlist");
  });

  it("allows an allowlisted process image (case-insensitive basename)", () => {
    const result = authorizeLocalEndpointBinding({
      baseUrl: "http://127.0.0.1:11434/v1",
      policy: {
        allowedProcessImageNames: ["ollama.exe", "llama-server.exe"],
        sessionToken: null,
      },
      listeningProcess: {
        pid: 4242,
        imagePath: String.raw`C:\Program Files\Ollama\OLLAMA.EXE`,
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.method).toBe("process_image");
    expect(result.pid).toBe(4242);
    expect(processImageBasename(result.imagePath!)).toBe("ollama.exe");
  });

  it("fails closed when no listener is present", () => {
    const result = authorizeLocalEndpointBinding({
      baseUrl: "http://127.0.0.1:11434/v1",
      policy: {
        allowedProcessImageNames: ["ollama.exe"],
        sessionToken: null,
      },
      listeningProcess: null,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("no listener");
  });

  it("allows a matching per-session token without process-image match", () => {
    const result = authorizeLocalEndpointBinding({
      baseUrl: "http://127.0.0.1:11434/v1",
      policy: {
        allowedProcessImageNames: ["ollama.exe"],
        sessionToken: "per-session-token",
      },
      presentedSessionToken: "per-session-token",
      listeningProcess: {
        pid: 9,
        imagePath: String.raw`C:\Temp\wrong.exe`,
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.method).toBe("session_token");
  });

  it("checkLocalEndpointBinding uses the injected resolver (wrong image refused)", async () => {
    const result = await checkLocalEndpointBinding({
      baseUrl: ollamaRoute.baseUrl,
      policy: {
        allowedProcessImageNames: ollamaRoute.allowedProcessImageNames,
        sessionToken: null,
      },
      resolveListeningProcess: () => ({
        pid: 77,
        imagePath: String.raw`D:\malware\not-ollama.exe`,
      }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("not-ollama.exe");
  });

  it("checkLocalEndpointBinding allows allowlisted image via mock resolver", async () => {
    const result = await checkLocalEndpointBinding({
      baseUrl: ollamaRoute.baseUrl,
      policy: {
        allowedProcessImageNames: ollamaRoute.allowedProcessImageNames,
        sessionToken: null,
      },
      resolveListeningProcess: () => ({
        pid: 11,
        imagePath: String.raw`C:\Tools\llama-server.exe`,
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.method).toBe("process_image");
  });

  it("checkLocalEndpointBinding fails closed when mock resolver returns null", async () => {
    const result = await checkLocalEndpointBinding({
      baseUrl: ollamaRoute.baseUrl,
      policy: {
        allowedProcessImageNames: ollamaRoute.allowedProcessImageNames,
        sessionToken: null,
      },
      resolveListeningProcess: () => null,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("no listener");
  });

  it("finds a local route by base URL and parses netstat listen PID", () => {
    expect(findLocalRouteForBaseUrl("http://127.0.0.1:11434/v1/", [ollamaRoute])?.id).toBe(
      "local:ollama",
    );
    expect(findLocalRouteForBaseUrl("http://127.0.0.1:9999/v1", [ollamaRoute])).toBeNull();

    const netstat = `
  TCP    127.0.0.1:11434        0.0.0.0:0              LISTENING       4242
  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4
`;
    expect(findListeningPidInNetstat(netstat, 11434)).toBe(4242);
    expect(findListeningPidInNetstat(netstat, 9999)).toBeNull();
  });
});
