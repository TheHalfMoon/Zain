// @effect-diagnostics preferSchemaOverJson:off - Protocol NDJSON framing uses bounded JSON lines matching zain-harness-api.
import { ZainEngineClientError } from "./errors.ts";

/** Hard ceiling matching Rust `zain_engine::DEFAULT_MAX_FRAME_BYTES` (1 MiB). */
export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;

/**
 * Linear O(N) byte-bounded NDJSON frame decoder.
 * Avoids quadratic string concatenation and rejects frames exceeding `maxFrameBytes`
 * before JSON parsing.
 */
export class NdjsonDecoder {
  private readonly maxFrameBytes: number;
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;

  constructor(maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Buffer | string): unknown[] {
    const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (incoming.length === 0) {
      return [];
    }

    const out: unknown[] = [];
    let offset = 0;

    while (offset < incoming.length) {
      const nl = incoming.indexOf(0x0a, offset);
      if (nl === -1) {
        const tailLen = incoming.length - offset;
        if (this.bufferedBytes + tailLen > this.maxFrameBytes) {
          this.reset();
          throw new ZainEngineClientError(
            "frame_too_large",
            `incoming NDJSON frame exceeded ${this.maxFrameBytes} bytes`,
          );
        }
        this.chunks.push(incoming.subarray(offset));
        this.bufferedBytes += tailLen;
        break;
      }

      const segment = incoming.subarray(offset, nl);
      const totalLineBytes = this.bufferedBytes + segment.length;
      if (totalLineBytes > this.maxFrameBytes) {
        this.reset();
        throw new ZainEngineClientError(
          "frame_too_large",
          `incoming NDJSON frame (${totalLineBytes} bytes) exceeded ${this.maxFrameBytes} bytes`,
        );
      }

      const fullLineBuffer =
        this.chunks.length === 0
          ? segment
          : Buffer.concat([...this.chunks, segment], totalLineBytes);
      this.chunks = [];
      this.bufferedBytes = 0;

      const line = fullLineBuffer.toString("utf8").trim();
      if (line.length > 0) {
        try {
          out.push(JSON.parse(line) as unknown);
        } catch (cause) {
          throw new ZainEngineClientError("protocol_error", "malformed NDJSON payload", cause);
        }
      }

      offset = nl + 1;
    }

    return out;
  }

  private reset(): void {
    this.chunks = [];
    this.bufferedBytes = 0;
  }
}

export function encodeFrame(
  frame: unknown,
  maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES,
): string {
  const serialized = `${JSON.stringify(frame)}\n`;
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength > maxFrameBytes) {
    throw new ZainEngineClientError(
      "frame_too_large",
      `outgoing NDJSON frame (${byteLength} bytes) exceeded ${maxFrameBytes} bytes`,
    );
  }
  return serialized;
}
