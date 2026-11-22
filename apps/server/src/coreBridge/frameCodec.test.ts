import { describe, expect, it } from "vite-plus/test";

import { encodeFrame, tryDecodeFrames, FrameCodecError, MAX_PAYLOAD_BYTES } from "./frameCodec.ts";

describe("coreBridge/frameCodec", () => {
  it("round-trips a health-shaped payload", () => {
    const value = {
      protocol_version: 1,
      kind: "request",
      principal: "desktop_host",
      launch_id: 7,
      request_id: 11,
      operation: "health",
      payload: {},
    };
    const wire = encodeFrame(value);
    expect(wire.readUInt32BE(0)).toBe(wire.length - 4);
    const { frames, rest } = tryDecodeFrames(wire);
    expect(rest.length).toBe(0);
    expect(frames).toEqual([value]);
  });

  it("rejects oversized payloads", () => {
    expect(() => encodeFrame({ pad: "x".repeat(MAX_PAYLOAD_BYTES) })).toThrow(FrameCodecError);
  });

  it("waits for a complete frame across chunks", () => {
    const wire = encodeFrame({ ok: true });
    const first = wire.subarray(0, 2);
    const second = wire.subarray(2);
    const partial = tryDecodeFrames(first);
    expect(partial.frames.length).toBe(0);
    const complete = tryDecodeFrames(Buffer.concat([partial.rest, second]));
    expect(complete.frames).toEqual([{ ok: true }]);
  });
});
