export {
  localIpcTransport,
  ZainEngineClient,
  type ConnectEngineOptions,
  type EngineTransport,
} from "./client.ts";
export { ZainEngineClientError, type ZainEngineClientErrorCode } from "./errors.ts";
export { DEFAULT_MAX_FRAME_BYTES, NdjsonDecoder, encodeFrame } from "./framing.ts";
export {
  API_VERSION_MAJOR,
  API_VERSION_MINOR,
  type ApiEvent,
  type ApiRequest,
  type ClientFrame,
  type ErrorCode,
  type HistoryMessage,
  type HistoryTool,
  type ImageAttachment,
  type RuntimeCommand,
  type ServerFrame,
  type SessionInfo,
  type SessionToolDefinition,
  type ToolConfiguration,
  type TurnStopReason,
} from "./protocol.ts";
export { transportEndpoint, validateSocketPath, waitForEndpointReady } from "./sockets.ts";
