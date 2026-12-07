/**
 * Stable error type for `@thehalfmoon/native-engine-client`.
 */
export type ZainEngineClientErrorCode =
  | "invalid_socket_path"
  | "connect_failed"
  | "handshake_failed"
  | "frame_too_large"
  | "disconnected"
  | "protocol_error"
  | "timeout";

export class ZainEngineClientError extends Error {
  readonly code: ZainEngineClientErrorCode;

  constructor(code: ZainEngineClientErrorCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`, cause !== undefined ? { cause } : undefined);
    this.code = code;
    this.name = "ZainEngineClientError";
  }
}
