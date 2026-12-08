// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Pure Node IPC client using node:net, backoff retries, and request timeouts.
import * as NodeNet from "node:net";

import { ZainEngineClientError } from "./errors.ts";
import { DEFAULT_MAX_FRAME_BYTES, NdjsonDecoder, encodeFrame } from "./framing.ts";
import {
  API_VERSION_MAJOR,
  type ApiEvent,
  type ApiRequest,
  type HistoryMessage,
  type ImageAttachment,
  type RuntimeCommand,
  type ServerFrame,
  type SessionInfo,
  type SessionToolDefinition,
  type ToolConfiguration,
} from "./protocol.ts";
import { transportEndpoint } from "./sockets.ts";

export interface EngineTransport {
  write(data: string): void;
  onData(listener: (chunk: Buffer | string) => void): void;
  onClose(listener: (error?: Error) => void): void;
  close(): void;
}

export interface ConnectEngineOptions {
  readonly socketPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly authToken?: string;
  readonly clientName?: string;
  readonly supportsUserResponse?: boolean;
  readonly transport?: EngineTransport;
  readonly connectTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maxFrameBytes?: number;
}

interface PendingRequest {
  readonly resolve: (frame: ServerFrame) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

const RETRYABLE_IPC_ERROR_CODES = new Set(["EBUSY", "ENOENT", "ECONNREFUSED", "EPIPE"]);

function dialOnce(
  socketPath: string,
  endpoint: string,
): Promise<
  | { readonly ok: true; readonly transport: EngineTransport }
  | { readonly ok: false; readonly err: NodeJS.ErrnoException }
> {
  return new Promise((resolve) => {
    const socket = NodeNet.createConnection(endpoint);
    socket.setNoDelay(true);
    const onConnectError = (cause: NodeJS.ErrnoException) => {
      socket.destroy();
      resolve({ ok: false, err: cause });
    };
    socket.once("error", onConnectError);
    socket.once("connect", () => {
      socket.removeListener("error", onConnectError);
      // Keep an error listener attached for the socket's lifetime so async EPIPE/reset
      // surfaces as request rejection rather than an unhandled Node 'error' throw.
      socket.on("error", () => {});
      resolve({
        ok: true,
        transport: {
          write: (data: string) => {
            if (socket.destroyed || socket.writableEnded) {
              throw new ZainEngineClientError("disconnected", "engine connection closed");
            }
            try {
              socket.write(data, () => {});
            } catch (cause) {
              throw new ZainEngineClientError(
                "disconnected",
                `engine socket write failed: ${String(cause)}`,
                cause,
              );
            }
          },
          onData: (listener) => socket.on("data", listener),
          onClose: (listener) => {
            socket.on("close", () => listener());
            socket.on("error", (err) => listener(err));
          },
          close: () => socket.destroy(),
        },
      });
    });
  });
}

export async function localIpcTransport(
  socketPath: string,
  platform: NodeJS.Platform,
  connectTimeoutMs: number = 5_000,
): Promise<EngineTransport> {
  const endpoint = transportEndpoint(socketPath, platform);
  const deadline = Date.now() + connectTimeoutMs;

  while (true) {
    const attempt = await dialOnce(socketPath, endpoint);
    if (attempt.ok) {
      return attempt.transport;
    }
    const code = attempt.err.code ?? "";
    if (!RETRYABLE_IPC_ERROR_CODES.has(code) || Date.now() >= deadline) {
      throw new ZainEngineClientError(
        "connect_failed",
        `could not connect to ${socketPath} (${endpoint}): ${attempt.err.message}`,
        attempt.err,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export class ZainEngineClient {
  private readonly transport: EngineTransport;
  private readonly decoder: NdjsonDecoder;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly eventListeners = new Set<(event: ServerFrame) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private readonly requestTimeoutMs: number;
  private readonly maxFrameBytes: number;
  private nextId = 1;
  private closed = false;
  private closeError: Error | undefined;

  readonly server: string;
  readonly capabilities: readonly string[];

  private constructor(
    transport: EngineTransport,
    requestTimeoutMs: number,
    maxFrameBytes: number,
    server: string,
    capabilities: readonly string[],
  ) {
    this.transport = transport;
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxFrameBytes = maxFrameBytes;
    this.decoder = new NdjsonDecoder(maxFrameBytes);
    this.server = server;
    this.capabilities = capabilities;

    transport.onData((chunk) => this.ingest(chunk));
    transport.onClose((err) => this.handleClose(err));
  }

  static async connect(options: ConnectEngineOptions = {}): Promise<ZainEngineClient> {
    if (!options.transport && (!options.socketPath || !options.platform)) {
      throw new ZainEngineClientError(
        "invalid_socket_path",
        "either transport or both socketPath and platform must be provided",
      );
    }
    const transport =
      options.transport ??
      (await localIpcTransport(options.socketPath!, options.platform!, options.connectTimeoutMs));
    const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    const client = new ZainEngineClient(
      transport,
      options.requestTimeoutMs ?? 30_000,
      maxFrameBytes,
      "",
      [],
    );

    try {
      const reply = await client.request({
        req: "hello",
        min_version: API_VERSION_MAJOR,
        max_version: API_VERSION_MAJOR,
        client: options.clientName ?? "zain-native-engine-client/0.1.0",
        ...(options.supportsUserResponse ? { supports_user_response: true } : {}),
        ...(options.authToken !== undefined ? { auth_token: options.authToken } : {}),
      });

      if (reply.ev !== "hello_ok") {
        const msg =
          reply.ev === "error"
            ? `${reply.code}: ${reply.message}`
            : `unexpected handshake reply: ${reply.ev}`;
        throw new ZainEngineClientError("handshake_failed", msg);
      }

      return Object.assign(client, {
        server: reply.server,
        capabilities: reply.capabilities ?? [],
      });
    } catch (err) {
      client.close();
      throw err;
    }
  }

  onEvent(listener: (event: ServerFrame) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  request(req: ApiRequest): Promise<ServerFrame> {
    if (this.closed) {
      return Promise.reject(
        this.closeError ?? new ZainEngineClientError("disconnected", "engine connection closed"),
      );
    }

    const id = this.nextId++;
    const line = encodeFrame({ v: API_VERSION_MAJOR, id, ...req }, this.maxFrameBytes);

    return new Promise((resolve, reject) => {
      const timer =
        this.requestTimeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(
                new ZainEngineClientError(
                  "timeout",
                  `request ${req.req} (id=${id}) timed out after ${this.requestTimeoutMs}ms`,
                ),
              );
            }, this.requestTimeoutMs)
          : undefined;

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.transport.write(line);
      } catch (err) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async requestOrThrow<E extends ApiEvent["ev"]>(
    req: ApiRequest,
    expectedEvent: E,
  ): Promise<Extract<ServerFrame, { ev: E }>> {
    const reply = await this.request(req);
    if (reply.ev === expectedEvent) {
      return reply as Extract<ServerFrame, { ev: E }>;
    }
    if (reply.ev === "error") {
      throw new ZainEngineClientError("protocol_error", `${reply.code}: ${reply.message}`);
    }
    throw new ZainEngineClientError(
      "protocol_error",
      `expected event '${expectedEvent}', received '${reply.ev}'`,
    );
  }

  async ping(): Promise<void> {
    await this.requestOrThrow({ req: "ping" }, "pong");
  }

  async createSession(options?: {
    readonly workingDir?: string;
    readonly systemPrompt?: string;
  }): Promise<SessionInfo> {
    const reply = await this.requestOrThrow(
      {
        req: "create_session",
        ...(options?.workingDir !== undefined ? { working_dir: options.workingDir } : {}),
        ...(options?.systemPrompt !== undefined ? { system_prompt: options.systemPrompt } : {}),
      },
      "attached",
    );
    return reply.session;
  }

  async listSessions(options?: {
    readonly includeArchived?: boolean;
    readonly limit?: number;
  }): Promise<SessionInfo[]> {
    const reply = await this.requestOrThrow(
      {
        req: "list_sessions",
        ...(options?.includeArchived ? { include_archived: true } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      },
      "sessions",
    );
    return reply.sessions;
  }

  async attachSession(sessionId: string): Promise<SessionInfo> {
    const reply = await this.requestOrThrow(
      { req: "attach_session", session_id: sessionId },
      "attached",
    );
    return reply.session;
  }

  async detachSession(sessionId: string): Promise<void> {
    await this.requestOrThrow({ req: "detach_session", session_id: sessionId }, "ok");
  }

  async archiveSession(sessionId: string): Promise<void> {
    await this.requestOrThrow({ req: "archive_session", session_id: sessionId }, "ok");
  }

  async restoreSession(sessionId: string): Promise<void> {
    await this.requestOrThrow({ req: "restore_session", session_id: sessionId }, "ok");
  }

  async forkSession(sessionId: string): Promise<SessionInfo> {
    const reply = await this.requestOrThrow(
      { req: "fork_session", session_id: sessionId },
      "session_forked",
    );
    return reply.session;
  }

  async transferSession(sessionId: string): Promise<SessionInfo> {
    const reply = await this.requestOrThrow(
      { req: "transfer_session", session_id: sessionId },
      "session_forked",
    );
    return reply.session;
  }

  async peekSession(sessionId: string, limit?: number): Promise<HistoryMessage[]> {
    const reply = await this.requestOrThrow(
      {
        req: "peek_session",
        session_id: sessionId,
        ...(limit !== undefined ? { limit } : {}),
      },
      "history",
    );
    return reply.messages;
  }

  async softInterrupt(
    sessionId: string,
    content: string,
    options?: {
      readonly images?: ReadonlyArray<ImageAttachment>;
      readonly urgent?: boolean;
      readonly clientId?: string;
    },
  ): Promise<void> {
    await this.requestOrThrow(
      {
        req: "soft_interrupt",
        session_id: sessionId,
        content,
        ...(options?.images && options.images.length > 0 ? { images: options.images } : {}),
        ...(options?.urgent !== undefined ? { urgent: options.urgent } : {}),
        ...(options?.clientId !== undefined ? { client_id: options.clientId } : {}),
      },
      "ok",
    );
  }

  async cancelSoftInterrupts(
    sessionId: string,
    clientIds?: ReadonlyArray<string>,
  ): Promise<{ readonly cancelled: string[]; readonly not_queued: string[] }> {
    if (clientIds === undefined) {
      await this.requestOrThrow({ req: "cancel_soft_interrupts", session_id: sessionId }, "ok");
      return { cancelled: [], not_queued: [] };
    }
    const reply = await this.requestOrThrow(
      { req: "cancel_soft_interrupts", session_id: sessionId, client_ids: clientIds },
      "soft_interrupts_cancelled",
    );
    return { cancelled: reply.cancelled, not_queued: reply.not_queued };
  }

  async configureTools(sessionId: string, tools: ToolConfiguration): Promise<void> {
    await this.requestOrThrow({ req: "configure_tools", session_id: sessionId, tools }, "ok");
  }

  async listTools(sessionId: string): Promise<SessionToolDefinition[]> {
    const reply = await this.requestOrThrow({ req: "list_tools", session_id: sessionId }, "tools");
    return reply.tools;
  }

  async getHistory(sessionId: string): Promise<HistoryMessage[]> {
    const reply = await this.requestOrThrow(
      { req: "get_history", session_id: sessionId },
      "history",
    );
    return reply.messages;
  }

  async sendMessage(
    sessionId: string,
    content: string,
    options?: {
      readonly systemReminder?: string;
      readonly images?: ReadonlyArray<ImageAttachment>;
      readonly noReply?: boolean;
    },
  ): Promise<void> {
    await this.requestOrThrow(
      {
        req: "send_message",
        session_id: sessionId,
        content,
        ...(options?.systemReminder !== undefined
          ? { system_reminder: options.systemReminder }
          : {}),
        ...(options?.images !== undefined ? { images: options.images } : {}),
        ...(options?.noReply ? { no_reply: true } : {}),
      },
      "ok",
    );
  }

  async sendToolResult(input: {
    readonly sessionId: string;
    readonly callId: string;
    readonly output: string;
    readonly error?: string;
  }): Promise<void> {
    await this.requestOrThrow(
      {
        req: "tool_result",
        session_id: input.sessionId,
        call_id: input.callId,
        output: input.output,
        ...(input.error !== undefined ? { error: input.error } : {}),
      },
      "ok",
    );
  }

  async cancel(sessionId: string): Promise<void> {
    await this.requestOrThrow({ req: "cancel", session_id: sessionId }, "ok");
  }

  async runtimeCommand(
    sessionId: string,
    command: RuntimeCommand,
    args?: ReadonlyArray<string>,
  ): Promise<Extract<ServerFrame, { ev: "runtime_command_result" }>> {
    return this.requestOrThrow(
      {
        req: "runtime_command",
        session_id: sessionId,
        command,
        ...(args !== undefined ? { args } : {}),
      },
      "runtime_command_result",
    );
  }

  async getRuntimeInfo(sessionId: string): Promise<Extract<ServerFrame, { ev: "runtime_info" }>> {
    return this.requestOrThrow({ req: "get_runtime_info", session_id: sessionId }, "runtime_info");
  }

  async listModels(sessionId: string): Promise<Extract<ServerFrame, { ev: "models" }>> {
    return this.requestOrThrow({ req: "list_models", session_id: sessionId }, "models");
  }

  async setContextCap(
    sessionId: string,
    maxContextTokens: number | null,
  ): Promise<Extract<ServerFrame, { ev: "context_cap_changed" }>> {
    return this.requestOrThrow(
      {
        req: "set_context_cap",
        session_id: sessionId,
        max_context_tokens: maxContextTokens,
      },
      "context_cap_changed",
    );
  }

  async compact(sessionId: string): Promise<Extract<ServerFrame, { ev: "compacted" }>> {
    return this.requestOrThrow({ req: "compact", session_id: sessionId }, "compacted");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const disconnectErr = new ZainEngineClientError("disconnected", "engine client closed");
    this.closeError = disconnectErr;
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(disconnectErr);
    }
    this.pending.clear();
    this.transport.close();
  }

  private ingest(chunk: Buffer | string): void {
    let frames: unknown[];
    try {
      frames = this.decoder.push(chunk);
    } catch (err) {
      const failure =
        err instanceof Error ? err : new ZainEngineClientError("protocol_error", String(err), err);
      this.handleClose(failure);
      this.transport.close();
      return;
    }

    for (const raw of frames) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        this.handleClose(
          new ZainEngineClientError("protocol_error", "expected JSON object frame from engine"),
        );
        this.transport.close();
        return;
      }
      const frame = raw as ServerFrame;
      if (typeof frame.reply_to === "number") {
        const waiter = this.pending.get(frame.reply_to);
        if (waiter) {
          this.pending.delete(frame.reply_to);
          if (waiter.timer) clearTimeout(waiter.timer);
          waiter.resolve(frame);
          continue;
        }
      }
      for (const listener of this.eventListeners) {
        listener(frame);
      }
    }
  }

  private handleClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const finalError =
      error ?? new ZainEngineClientError("disconnected", "engine connection closed");
    this.closeError = finalError;
    for (const [, waiter] of this.pending) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(finalError);
    }
    this.pending.clear();
    for (const listener of this.closeListeners) {
      listener(finalError);
    }
  }
}
