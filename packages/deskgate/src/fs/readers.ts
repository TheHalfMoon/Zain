// Adapted from wonderwhy-er/DesktopCommanderMCP@db3430f23c1fd487f66412e93f7022b8c34ccd6f (MIT).
// SPDX-License-Identifier: MIT

import { detectLineEnding, type LineEndingStyle } from "./lineEndings.ts";

export interface DecodedReadResult {
  readonly kind: "text" | "binary" | "image";
  readonly content: string;
  readonly mimeType?: string | undefined;
  readonly totalLines?: number | undefined;
  readonly linesReturned?: number | undefined;
  readonly hasMore?: boolean | undefined;
  readonly lineEnding?: LineEndingStyle | undefined;
}

export const DEFAULT_READ_LINE_LIMIT = 1000;

export function detectImageMimeType(bytes: Uint8Array, filePath: string): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".svg")) {
    const preview = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 512))).toString("utf8");
    if (preview.includes("<svg")) {
      return "image/svg+xml";
    }
  }
  return undefined;
}

export function isBinaryBuffer(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const sampleLen = Math.min(bytes.length, 8192);
  let nonPrintable = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = bytes[i]!;
    if (b === 0) return true;
    const isAsciiWhitespace = b === 9 || b === 10 || b === 13;
    const isControl = (b < 32 && !isAsciiWhitespace) || b === 127;
    if (isControl) nonPrintable++;
  }
  return nonPrintable / sampleLen > 0.25;
}

export function sliceTextLines(
  text: string,
  offset = 0,
  length = DEFAULT_READ_LINE_LIMIT,
): {
  readonly content: string;
  readonly totalLines: number;
  readonly linesReturned: number;
  readonly hasMore: boolean;
  readonly lineEnding: LineEndingStyle;
} {
  const lineEnding = detectLineEnding(text);
  const lines = text.length === 0 ? [] : text.split(/\r\n|\n|\r/u);
  const totalLines = lines.length;
  const effectiveLength = Math.max(0, Math.floor(length));

  if (totalLines === 0 || effectiveLength === 0) {
    return {
      content: "",
      totalLines,
      linesReturned: 0,
      hasMore: totalLines > 0 && effectiveLength === 0,
      lineEnding,
    };
  }

  let start: number;
  let end: number;
  if (offset < 0) {
    const tailCount = Math.min(totalLines, Math.abs(Math.floor(offset)));
    start = Math.max(0, totalLines - tailCount);
    end = Math.min(totalLines, start + effectiveLength);
  } else {
    start = Math.min(totalLines, Math.max(0, Math.floor(offset)));
    end = Math.min(totalLines, start + effectiveLength);
  }

  const sliced = lines.slice(start, end);
  return {
    content: sliced.join("\n"),
    totalLines,
    linesReturned: sliced.length,
    hasMore: end < totalLines,
    lineEnding,
  };
}

export function decodeReadBytes(
  bytes: Uint8Array,
  filePath: string,
  offset = 0,
  length = DEFAULT_READ_LINE_LIMIT,
): DecodedReadResult {
  const imageMime = detectImageMimeType(bytes, filePath);
  if (imageMime !== undefined) {
    return {
      kind: "image",
      content: Buffer.from(bytes).toString("base64"),
      mimeType: imageMime,
    };
  }
  if (isBinaryBuffer(bytes)) {
    return {
      kind: "binary",
      content: Buffer.from(bytes).toString("base64"),
      mimeType: "application/octet-stream",
    };
  }
  const text = Buffer.from(bytes).toString("utf8");
  const sliced = sliceTextLines(text, offset, length);
  return {
    kind: "text",
    content: sliced.content,
    mimeType: "text/plain",
    totalLines: sliced.totalLines,
    linesReturned: sliced.linesReturned,
    hasMore: sliced.hasMore,
    lineEnding: sliced.lineEnding,
  };
}
