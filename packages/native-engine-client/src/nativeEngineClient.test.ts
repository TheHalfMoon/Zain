// @effect-diagnostics nodeBuiltinImport:off - Unit tests for pure-Node native engine IPC client.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_MAX_FRAME_BYTES,
  NdjsonDecoder,
  ZainEngineClient,
  ZainEngineClientError,
  encodeFrame,
  transportEndpoint,
  validateSocketPath,
  type EngineTransport,
  type ServerFrame,
} from "./index.ts";

class MockDuplexTransport implements EngineTransport {
  private dataListeners = new Set<(chunk: Buffer | string) => void>();
  private closeListeners = new Set<(error?: Error) => void>();
  readonly sentFrames: unknown[] = [];
  closed = false;

  onSend?: (frame: Record<string, unknown>, pushServer: (ev: ServerFrame) => void) => void;

  write(data: string): void {
    const parsed = JSON.parse(data.trim()) as Record<string, unknown>;
    this.sentFrames.push(parsed);
    this.onSend?.(parsed, (ev) => {
      const encoded = `${JSON.stringify(ev)}\n`;
      for (const listener of this.dataListeners) {
        listener(encoded);
      }
    });
  }

  pushRaw(chunk: Buffer | string): void {
    for (const listener of this.dataListeners) {
      listener(chunk);
    }
  }

  onData(listener: (chunk: Buffer | string) => void): void {
    this.dataListeners.add(listener);
  }

  onClose(listener: (error?: Error) => void): void {
    this.closeListeners.add(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) {
      listener();
    }
  }
}

describe("@thehalfmoon/native-engine-client", () => {
  it("matches Rust zain-transport Windows named pipe golden hash vector", () => {
    const winPath = String.raw`C:\Users\zain\AppData\Local\zain\run\zain-engine-api.sock`;
    const forwardPath = "c:/Users/Zain/AppData/Local/Zain/run/zain-engine-api.sock";
    const expectedHash = NodeCrypto.createHash("sha256")
      .update("c:/users/zain/appdata/local/zain/run/zain-engine-api.sock")
      .digest("hex")
      .slice(0, 16);

    const pipeA = transportEndpoint(winPath, "win32");
    const pipeB = transportEndpoint(forwardPath, "win32");

    expect(pipeA).toBe(`\\\\.\\pipe\\zain-engine-api-${expectedHash}`);
    expect(pipeB).toBe(pipeA);
    expect(transportEndpoint("...", "win32")).toMatch(/^\\\\\.\\pipe\\zain-[0-9a-f]{16}$/);
    expect(transportEndpoint("/tmp/zain.sock", "linux")).toBe("/tmp/zain.sock");
  });

  it("rejects empty, NUL-byte, and parent-traversal socket paths", () => {
    for (const bad of [
      "",
      "   ",
      "bad\0path.sock",
      "../escape.sock",
      String.raw`C:\dir\..\x.sock`,
    ]) {
      expect(() => validateSocketPath(bad)).toThrowError(ZainEngineClientError);
    }
  });

  it("decodes split UTF-8 chunks linearly and enforces maxFrameBytes ceiling", () => {
    const decoder = new NdjsonDecoder(128);
    const msg =
      JSON.stringify({ v: 1, ev: "text_delta", session_id: "s1", text: "Hello 世界" }) + "\n";
    const buf = Buffer.from(msg, "utf8");
    const splitAt = buf.indexOf(0xe4) + 1;

    expect(decoder.push(buf.subarray(0, splitAt))).toEqual([]);
    const frames = decoder.push(buf.subarray(splitAt)) as ServerFrame[];
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ ev: "text_delta", text: "Hello 世界" });

    expect(() => decoder.push(Buffer.alloc(129, 0x61))).toThrowError(/frame_too_large/);
    expect(() => encodeFrame({ data: "a".repeat(DEFAULT_MAX_FRAME_BYTES) })).toThrowError(
      /frame_too_large/,
    );
  });

  it("performs authenticated Hello handshake, correlates replies, and streams ToolCall events", async () => {
    const transport = new MockDuplexTransport();
    transport.onSend = (req, push) => {
      const id = Number(req.id);
      if (req.req === "hello") {
        if (req.auth_token !== "token-123") {
          push({ v: 1, reply_to: id, ev: "error", code: "invalid_request", message: "bad token" });
          return;
        }
        push({
          v: 1,
          reply_to: id,
          ev: "hello_ok",
          version: 1,
          server: "zain-engine/0.1.0",
          capabilities: ["auth_token"],
        });
      } else if (req.req === "ping") {
        push({ v: 1, reply_to: id, ev: "pong" });
      } else if (req.req === "create_session") {
        push({
          v: 1,
          reply_to: id,
          ev: "attached",
          session: { session_id: "sess-1", status: "idle" },
        });
      } else if (req.req === "send_message") {
        push({ v: 1, reply_to: id, ev: "ok" });
        push({
          v: 1,
          ev: "tool_call",
          session_id: "sess-1",
          call_id: "call-1",
          name: "fs_read",
          input: { path: "README.md" },
        });
      } else if (req.req === "tool_result") {
        push({ v: 1, reply_to: id, ev: "ok" });
        push({ v: 1, ev: "turn_done", session_id: "sess-1" });
      }
    };

    // Wrong token fails closed.
    await expect(
      ZainEngineClient.connect({
        transport: (() => {
          const bad = new MockDuplexTransport();
          bad.onSend = transport.onSend;
          return bad;
        })(),
        authToken: "wrong",
      }),
    ).rejects.toMatchObject({ code: "handshake_failed" });

    // Correct token succeeds.
    const client = await ZainEngineClient.connect({
      transport,
      authToken: "token-123",
    });
    expect(client.server).toBe("zain-engine/0.1.0");
    await client.ping();
    const session = await client.createSession();
    expect(session.session_id).toBe("sess-1");

    const seen: ServerFrame[] = [];
    client.onEvent((ev) => seen.push(ev));
    await client.sendMessage("sess-1", "/tool fs_read {}");
    await client.sendToolResult({ sessionId: "sess-1", callId: "call-1", output: "ok" });

    expect(seen.map((e) => e.ev)).toEqual(["tool_call", "turn_done"]);
    client.close();
  });

  it("executes runtimeCommand, getRuntimeInfo, and listModels round-trips cleanly", async () => {
    const transport = new MockDuplexTransport();
    transport.onSend = (req, push) => {
      const id = Number(req.id);
      if (req.req === "hello") {
        push({
          v: 1,
          reply_to: id,
          ev: "hello_ok",
          version: 1,
          server: "zain-engine/0.1.0",
          capabilities: ["auth_token", "runtime_commands", "swarm_coordinator"],
        });
      } else if (req.req === "runtime_command") {
        if (req.command === "swarm") {
          push({
            v: 1,
            reply_to: id,
            ev: "runtime_command_result",
            session_id: String(req.session_id),
            command: "swarm",
            data: { dispatchable_ids: ["t1"], conflict_deferred_ids: [] },
            message: "ok",
          });
          return;
        }
        push({ v: 1, reply_to: id, ev: "error", code: "invalid_request", message: "unsupported" });
      } else if (req.req === "get_runtime_info") {
        push({
          v: 1,
          reply_to: id,
          ev: "runtime_info",
          session_id: String(req.session_id),
          provider: "zain-engine-advisory",
          routes: [],
        });
      } else if (req.req === "list_models") {
        push({
          v: 1,
          reply_to: id,
          ev: "models",
          session_id: String(req.session_id),
          models: ["claude-sonnet-4-5"],
          current: "claude-sonnet-4-5",
        });
      } else if (req.req === "set_context_cap") {
        push({
          v: 1,
          reply_to: id,
          ev: "context_cap_changed",
          session_id: String(req.session_id),
          max_context_tokens:
            typeof req.max_context_tokens === "number" ? req.max_context_tokens : null,
          effective_budget:
            typeof req.max_context_tokens === "number" ? req.max_context_tokens : 200_000,
        });
      } else if (req.req === "compact") {
        push({
          v: 1,
          reply_to: id,
          ev: "compacted",
          session_id: String(req.session_id),
          message: "compacted 128000 -> 4200 tokens in 3.20ms",
        });
      }
    };

    const client = await ZainEngineClient.connect({ transport, authToken: "token-123" });
    const swarmRes = await client.runtimeCommand("sess-1", "swarm", ["status"]);
    expect(swarmRes.data).toEqual({ dispatchable_ids: ["t1"], conflict_deferred_ids: [] });

    const info = await client.getRuntimeInfo("sess-1");
    expect(info.provider).toBe("zain-engine-advisory");

    const models = await client.listModels("sess-1");
    expect(models.models).toEqual(["claude-sonnet-4-5"]);

    const cap = await client.setContextCap("sess-1", 128_000);
    expect(cap.effective_budget).toBe(128_000);

    const compacted = await client.compact("sess-1");
    expect(compacted.message).toContain("compacted");

    await expect(client.runtimeCommand("sess-1", "skills")).rejects.toMatchObject({
      code: "protocol_error",
    });
    client.close();
  });

  it("closes cleanly with protocol_error on non-object NDJSON frames", async () => {
    const transport = new MockDuplexTransport();
    transport.onSend = (req, push) => {
      const id = Number(req.id);
      if (req.req === "hello") {
        push({ v: 1, reply_to: id, ev: "hello_ok", version: 1, server: "zain-engine/0.1.0" });
      }
    };
    const client = await ZainEngineClient.connect({ transport, authToken: "token-123" });
    const closedErrors: Array<Error | undefined> = [];
    client.onClose((err) => {
      closedErrors.push(err);
    });

    const pendingPing = client.ping();
    transport.pushRaw("null\n");
    await expect(pendingPing).rejects.toMatchObject({ code: "protocol_error" });
    expect(closedErrors).toHaveLength(1);
    expect(closedErrors[0]?.message).toContain("expected JSON object frame");
  });

  it("supports transferSession, peekSession, softInterrupt, and cancelSoftInterrupts", async () => {
    const transport = new MockDuplexTransport();
    transport.onSend = (req, push) => {
      const id = Number(req.id);
      if (req.req === "hello") {
        push({
          v: 1,
          reply_to: id,
          ev: "hello_ok",
          version: 1,
          server: "zain-engine/0.1.0",
          capabilities: ["auth_token", "soft_interrupt_ids", "session_transfer", "peek_session"],
        });
      } else if (req.req === "transfer_session") {
        push({
          v: 1,
          reply_to: id,
          ev: "session_forked",
          session: {
            session_id: "sess-xfer-2",
            parent_session_id: String(req.session_id),
            status: "idle",
          },
        });
      } else if (req.req === "peek_session") {
        push({
          v: 1,
          reply_to: id,
          ev: "history",
          session_id: String(req.session_id),
          messages: [{ role: "assistant", content: "tail-msg" }],
        });
      } else if (req.req === "soft_interrupt") {
        push({ v: 1, reply_to: id, ev: "ok" });
      } else if (req.req === "cancel_soft_interrupts") {
        if (Array.isArray(req.client_ids)) {
          push({
            v: 1,
            reply_to: id,
            ev: "soft_interrupts_cancelled",
            cancelled: ["c1"],
            not_queued: ["c2"],
          });
        } else {
          push({ v: 1, reply_to: id, ev: "ok" });
        }
      }
    };

    const client = await ZainEngineClient.connect({ transport, authToken: "token-123" });
    const xfer = await client.transferSession("sess-1");
    expect(xfer.session_id).toBe("sess-xfer-2");
    expect(xfer.parent_session_id).toBe("sess-1");

    const peek = await client.peekSession("sess-1", 5);
    expect(peek).toHaveLength(1);
    expect(peek[0]?.content).toBe("tail-msg");

    await client.softInterrupt("sess-1", "urgent check", { urgent: true, clientId: "c1" });
    const cancelled = await client.cancelSoftInterrupts("sess-1", ["c1", "c2"]);
    expect(cancelled).toEqual({ cancelled: ["c1"], not_queued: ["c2"] });

    const clearAll = await client.cancelSoftInterrupts("sess-1");
    expect(clearAll).toEqual({ cancelled: [], not_queued: [] });
    client.close();
  });
});
