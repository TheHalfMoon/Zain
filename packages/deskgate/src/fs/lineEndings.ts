// Adapted from wonderwhy-er/DesktopCommanderMCP@db3430f23c1fd487f66412e93f7022b8c34ccd6f (MIT).
// SPDX-License-Identifier: MIT

export type LineEndingStyle = "CRLF" | "LF" | "CR" | "NONE";

export function detectLineEnding(content: string): LineEndingStyle {
  if (content.includes("\r\n")) return "CRLF";
  if (content.includes("\n")) return "LF";
  if (content.includes("\r")) return "CR";
  return "NONE";
}

export function normalizeLineEndingsToLf(content: string): string {
  return content.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

export function applyLineEnding(content: string, style: LineEndingStyle): string {
  const lf = normalizeLineEndingsToLf(content);
  if (style === "CRLF") {
    return lf.replace(/\n/gu, "\r\n");
  }
  if (style === "CR") {
    return lf.replace(/\n/gu, "\r");
  }
  return lf;
}
