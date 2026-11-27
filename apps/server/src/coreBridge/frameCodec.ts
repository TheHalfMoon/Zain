/**
 * Length-prefixed JSON frames matching `crates/contracts` (`LENGTH_PREFIX_BYTES=4`,
 * big-endian u32 payload length, max 65_536 payload bytes).
 */

export const LENGTH_PREFIX_BYTES = 4;
export const MAX_PAYLOAD_BYTES = 65_536;

export class FrameCodecError extends Error {
  readonly reason:
    | "truncated_prefix"
    | "empty_payload"
    | "payload_too_large"
    | "truncated_payload"
    | "invalid_json";

  constructor(
    reason:
      | "truncated_prefix"
      | "empty_payload"
      | "payload_too_large"
      | "truncated_payload"
      | "invalid_json",
    message: string,
  ) {
    super(message);
    this.name = "FrameCodecError";
    this.reason = reason;
  }
}

export const encodeFrame = (value: unknown): Buffer => {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (payload.length === 0) {
    throw new FrameCodecError("empty_payload", "serialized payload is empty");
  }
  if (payload.length > MAX_PAYLOAD_BYTES) {
    throw new FrameCodecError(
      "payload_too_large",
      `payload ${payload.length} exceeds max ${MAX_PAYLOAD_BYTES}`,
    );
  }
  const prefix = Buffer.alloc(LENGTH_PREFIX_BYTES);
  prefix.writeUInt32BE(payload.length, 0);
  return Buffer.concat([prefix, payload]);
};

export const tryDecodeFrames = (
  buffer: Buffer,
): { readonly frames: unknown[]; readonly rest: Buffer } => {
  const frames: unknown[] = [];
  let offset = 0;
  while (buffer.length - offset >= LENGTH_PREFIX_BYTES) {
    const declared = buffer.readUInt32BE(offset);
    if (declared === 0) {
      throw new FrameCodecError("empty_payload", "declared payload length is 0");
    }
    if (declared > MAX_PAYLOAD_BYTES) {
      throw new FrameCodecError(
        "payload_too_large",
        `declared payload ${declared} exceeds max ${MAX_PAYLOAD_BYTES}`,
      );
    }
    if (buffer.length - offset - LENGTH_PREFIX_BYTES < declared) {
      break;
    }
    const start = offset + LENGTH_PREFIX_BYTES;
    const end = start + declared;
    const payload = buffer.subarray(start, end);
    try {
      frames.push(JSON.parse(payload.toString("utf8")));
    } catch {
      throw new FrameCodecError("invalid_json", "frame payload is not valid JSON");
    }
    offset = end;
  }
  return { frames, rest: buffer.subarray(offset) };
};
