// Adapted from wonderwhy-er/DesktopCommanderMCP@db3430f23c1fd487f66412e93f7022b8c34ccd6f (MIT).
// SPDX-License-Identifier: MIT

export const MAX_SESSION_BUFFER_BYTES = 50 * 1024 * 1024;
export const MAX_TOTAL_BUFFER_BYTES = 512 * 1024 * 1024;
export const MAX_SINGLE_LINE_BYTES = 1 * 1024 * 1024;
export const MAX_PROCESS_WAIT_MS = 50_000;

interface BufferedLine {
  readonly text: string;
  readonly bytes: number;
}

export interface DeskGateOutputReadResult {
  readonly output: string;
  readonly totalLines: number;
  readonly hasMore: boolean;
  readonly evictedLines: number;
}

export class DeskGateOutputBuffer {
  private readonly lines: Array<BufferedLine> = [];
  private partialLine = "";
  private partialLineBytes = 0;
  private totalBytes_ = 0;
  private evictedLines_ = 0;
  private readonly maxSessionBytes: number;
  private readonly maxSingleLineBytes: number;

  constructor(options?: {
    readonly maxSessionBytes?: number | undefined;
    readonly maxSingleLineBytes?: number | undefined;
  }) {
    this.maxSessionBytes = options?.maxSessionBytes ?? MAX_SESSION_BUFFER_BYTES;
    this.maxSingleLineBytes = options?.maxSingleLineBytes ?? MAX_SINGLE_LINE_BYTES;
  }

  get totalBytes(): number {
    return this.totalBytes_ + this.partialLineBytes;
  }

  get evictedLines(): number {
    return this.evictedLines_;
  }

  get totalLines(): number {
    return this.lines.length + (this.partialLine.length > 0 ? 1 : 0);
  }

  get completedLines(): number {
    return this.lines.length;
  }

  append(chunk: string): void {
    if (chunk.length === 0) return;
    const normalized = chunk.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
    const combined = this.partialLine + normalized;
    const parts = combined.split("\n");
    this.partialLine = parts.pop() ?? "";
    this.partialLineBytes = Buffer.byteLength(this.partialLine, "utf8");
    if (this.partialLineBytes > this.maxSingleLineBytes) {
      this.partialLine = Buffer.from(this.partialLine, "utf8")
        .subarray(this.partialLineBytes - this.maxSingleLineBytes)
        .toString("utf8");
      this.partialLineBytes = Buffer.byteLength(this.partialLine, "utf8");
    }

    for (const part of parts) {
      let text = part;
      let bytes = Buffer.byteLength(text, "utf8");
      if (bytes > this.maxSingleLineBytes) {
        text = Buffer.from(text, "utf8").subarray(0, this.maxSingleLineBytes).toString("utf8");
        bytes = Buffer.byteLength(text, "utf8");
      }
      this.lines.push({ text, bytes });
      this.totalBytes_ += bytes;
    }

    while (this.totalBytes > this.maxSessionBytes && this.lines.length > 0) {
      const oldest = this.lines.shift()!;
      this.totalBytes_ -= oldest.bytes;
      this.evictedLines_++;
    }
  }

  evictOldestLine(): number {
    const oldest = this.lines.shift();
    if (oldest !== undefined) {
      this.totalBytes_ -= oldest.bytes;
      this.evictedLines_++;
      return oldest.bytes;
    }
    if (this.partialLineBytes > 0) {
      const freed = this.partialLineBytes;
      this.partialLine = "";
      this.partialLineBytes = 0;
      this.evictedLines_++;
      return freed;
    }
    return 0;
  }

  snapshotTail(maxChars = 4096): string {
    const allLines =
      this.partialLine.length > 0
        ? [...this.lines.map((l) => l.text), this.partialLine]
        : this.lines.map((l) => l.text);
    const joined = allLines.join("\n");
    return joined.length <= maxChars ? joined : joined.slice(joined.length - maxChars);
  }

  read(offset = 0, length = 1000): DeskGateOutputReadResult {
    const snapshot =
      this.partialLine.length > 0
        ? [...this.lines.map((l) => l.text), this.partialLine]
        : this.lines.map((l) => l.text);
    const totalLines = snapshot.length;
    const effectiveLength = Math.max(0, Math.floor(length));
    if (totalLines === 0 || effectiveLength === 0) {
      return {
        output: "",
        totalLines,
        hasMore: totalLines > 0 && effectiveLength === 0,
        evictedLines: this.evictedLines_,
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
    const slice = snapshot.slice(start, end);
    return {
      output: slice.join("\n"),
      totalLines,
      hasMore: end < totalLines,
      evictedLines: this.evictedLines_,
    };
  }
}

export class DeskGateOutputBufferRegistry {
  private readonly buffers = new Map<string, DeskGateOutputBuffer>();
  private readonly maxSessionBytes: number;
  private readonly maxTotalBytes: number;

  constructor(options?: {
    readonly maxSessionBytes?: number | undefined;
    readonly maxTotalBytes?: number | undefined;
  }) {
    this.maxSessionBytes = options?.maxSessionBytes ?? MAX_SESSION_BUFFER_BYTES;
    this.maxTotalBytes = options?.maxTotalBytes ?? MAX_TOTAL_BUFFER_BYTES;
  }

  getOrCreate(sessionId: string): DeskGateOutputBuffer {
    let buffer = this.buffers.get(sessionId);
    if (buffer === undefined) {
      buffer = new DeskGateOutputBuffer({ maxSessionBytes: this.maxSessionBytes });
      this.buffers.set(sessionId, buffer);
    }
    return buffer;
  }

  get(sessionId: string): DeskGateOutputBuffer | undefined {
    return this.buffers.get(sessionId);
  }

  delete(sessionId: string): void {
    this.buffers.delete(sessionId);
  }

  get totalBytes(): number {
    let sum = 0;
    for (const buf of this.buffers.values()) {
      sum += buf.totalBytes;
    }
    return sum;
  }

  append(sessionId: string, chunk: string): void {
    const target = this.getOrCreate(sessionId);
    target.append(chunk);
    // Evict oldest lines round-robin across sessions if total exceeds 512 MB cap.
    while (this.totalBytes > this.maxTotalBytes) {
      let freedAny = false;
      for (const buf of this.buffers.values()) {
        if (this.totalBytes <= this.maxTotalBytes) break;
        if (buf.evictOldestLine() > 0) {
          freedAny = true;
        }
      }
      if (!freedAny) break;
    }
  }
}
