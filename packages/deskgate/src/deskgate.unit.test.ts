import { expect, it } from "@effect/vitest";

import { applyEditBlock } from "./edit/editBlock.ts";
import { applyLineEnding, detectLineEnding } from "./fs/lineEndings.ts";
import { decodeReadBytes } from "./fs/readers.ts";
import { computeWorkspaceRelativePath, isSensitiveUserPathHint } from "./fs/targetPath.ts";
import { DeskGateOutputBuffer, DeskGateOutputBufferRegistry } from "./process/outputPaging.ts";
import {
  detectProcessState,
  redactTerminalInputForProposal,
  stripAnsiEscapes,
} from "./process/processState.ts";
import {
  matchesSearchFilePattern,
  paginateSearchResults,
  parseRipgrepJsonLine,
  validateSearchFilePattern,
} from "./search/searchState.ts";

it("detects and preserves CRLF/LF/CR line endings", () => {
  expect(detectLineEnding("a\r\nb\r\n")).toBe("CRLF");
  expect(detectLineEnding("a\nb\n")).toBe("LF");
  expect(detectLineEnding("a\rb\r")).toBe("CR");
  expect(detectLineEnding("singleline")).toBe("NONE");
  expect(applyLineEnding("one\ntwo", "CRLF")).toBe("one\r\ntwo");
});

it("applies exact edit_block preserving CRLF and returns fuzzy diff without write on miss", () => {
  const crlf = "const x = 1;\r\nconst y = 2;\r\n";
  const applied = applyEditBlock({
    originalContent: crlf,
    oldString: "const y = 2;",
    newString: "const y = 42;",
  });
  expect(applied.applied).toBe(true);
  expect(applied.replacements).toBe(1);
  expect(applied.lineEnding).toBe("CRLF");
  expect(applied.nextContent).toBe("const x = 1;\r\nconst y = 42;\r\n");

  const miss = applyEditBlock({
    originalContent: crlf,
    oldString: "const y = 999;",
    newString: "const y = 100;",
  });
  expect(miss.applied).toBe(false);
  expect(miss.nextContent).toBeUndefined();
  expect(miss.fuzzyDiff).toBeDefined();
  expect(miss.similarity).toBeGreaterThan(0.5);
});

it("decodes text with negative tail offsets, PNG images, and binary buffers", () => {
  const textBytes = Buffer.from("L1\nL2\nL3\nL4\nL5", "utf8");
  const head = decodeReadBytes(textBytes, "notes.txt", 1, 2);
  expect(head.kind).toBe("text");
  expect(head.content).toBe("L2\nL3");
  expect(head.hasMore).toBe(true);

  const tail = decodeReadBytes(textBytes, "notes.txt", -2, 10);
  expect(tail.content).toBe("L4\nL5");
  expect(tail.hasMore).toBe(false);

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const png = decodeReadBytes(pngBytes, "shot.png");
  expect(png.kind).toBe("image");
  expect(png.mimeType).toBe("image/png");

  const bin = decodeReadBytes(new Uint8Array([1, 2, 0, 3, 4]), "blob.bin");
  expect(bin.kind).toBe("binary");
});

it("detects REPL prompts cleanly after ANSI stripping and redacts secrets in terminal.input", () => {
  expect(stripAnsiEscapes("\u001b[32m>>> \u001b[0m")).toBe(">>> ");
  expect(
    detectProcessState({ tailText: "Python 3.12\n\u001b[32m>>> \u001b[0m", exited: false }),
  ).toBe("waiting_for_input");
  expect(detectProcessState({ tailText: "processing...", exited: false })).toBe("running");
  expect(detectProcessState({ tailText: "done\n>>> ", exited: true })).toBe("exited");

  const redacted = redactTerminalInputForProposal(
    "API_KEY=sk-secret987654321 OPENAI_API_KEY=sk-secret123456789 Bearer tokensecret12345\r\n",
  );
  expect(redacted).not.toContain("sk-secret987654321");
  expect(redacted).not.toContain("sk-secret123456789");
  expect(redacted).not.toContain("tokensecret12345");
  expect(redacted).toContain("API_KEY=[REDACTED]");
  expect(redacted).toContain("OPENAI_API_KEY=[REDACTED]");

  const extendedRedacted = redactTerminalInputForProposal(
    [
      "curl https://alice:superpass123@api.example.com/hook",
      "aws AKIAIOSFODNN7EXAMPLE",
      "gcp AIzaSyDummyGoogleApiKey1234567890123456",
      "gh github_pat_1234567890abcdefghij1234567890",
      "ghp ghp_1234567890abcdefghij1234567890",
      "ghu ghu_1234567890abcdefghij1234567890",
      "slack xoxe-1234567890-abcdef",
      "pypi_u pypi_1234567890abcdefghij1234",
      "npm npm_1234567890abcdefghij1234",
      "pypi pypi-1234567890abcdefghij1234",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig1234567890",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END PRIVATE KEY-----",
    ].join(" "),
  );
  expect(extendedRedacted).toContain("https://alice:[REDACTED]@api.example.com/hook");
  expect(extendedRedacted).not.toContain("superpass123");
  expect(extendedRedacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(extendedRedacted).not.toContain("AIzaSyDummyGoogleApiKey1234567890123456");
  expect(extendedRedacted).not.toContain("github_pat_1234567890abcdefghij1234567890");
  expect(extendedRedacted).not.toContain("ghp_1234567890abcdefghij1234567890");
  expect(extendedRedacted).not.toContain("ghu_1234567890abcdefghij1234567890");
  expect(extendedRedacted).not.toContain("xoxe-1234567890-abcdef");
  expect(extendedRedacted).not.toContain("pypi_1234567890abcdefghij1234");
  expect(extendedRedacted).not.toContain("npm_1234567890abcdefghij1234");
  expect(extendedRedacted).not.toContain("pypi-1234567890abcdefghij1234");
  expect(extendedRedacted).not.toContain("sig1234567890");
  expect(extendedRedacted).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQE");
  expect(extendedRedacted).toContain("[REDACTED_PRIVATE_KEY]");
});

it("DG-P05 & DG-B7: enforces per-session and global output buffer eviction caps with negative tail paging", () => {
  const buf = new DeskGateOutputBuffer({ maxSessionBytes: 1024 });
  for (let i = 0; i < 60; i++) {
    buf.append(`line-${String(i).padStart(2, "0")}-${"x".repeat(32)}\n`);
  }
  expect(buf.totalBytes).toBeLessThanOrEqual(1024);
  expect(buf.evictedLines).toBeGreaterThan(0);
  const tail = buf.read(-3, 5);
  expect(tail.output).toContain("line-59-");
  expect(tail.evictedLines).toBeGreaterThan(0);

  const registry = new DeskGateOutputBufferRegistry({ maxSessionBytes: 1024, maxTotalBytes: 1500 });
  registry.append("s1", `${"a".repeat(900)}\n`);
  registry.append("s2", `${"b".repeat(900)}\n`);
  expect(registry.totalBytes).toBeLessThanOrEqual(1500);
});

it("computes normalized workspace containment and sensitive user path hints", () => {
  expect(computeWorkspaceRelativePath("D:\\Repo\\Proj", "D:\\Repo\\Proj\\src\\a.ts")).toEqual({
    insideWorkspace: true,
    relativePath: "src/a.ts",
  });
  expect(computeWorkspaceRelativePath("D:\\Repo\\Proj", "D:\\Other\\b.ts")).toEqual({
    insideWorkspace: false,
    relativePath: "d:/Other/b.ts",
  });
  expect(isSensitiveUserPathHint("C:\\Users\\dev\\.ssh\\authorized_keys")).toBe(true);
  expect(isSensitiveUserPathHint("D:\\Repo\\Proj\\src\\index.ts")).toBe(false);
});

it("H-04: validates search file patterns, parses ripgrep JSON matches, and paginates safely", () => {
  expect(validateSearchFilePattern(undefined)).toBeNull();
  expect(validateSearchFilePattern("  *.ts  ")).toBe("*.ts");
  for (const bad of ["--pre=evil", "../escape/*", "foo\u0000bar", "a".repeat(257)]) {
    expect(() => validateSearchFilePattern(bad)).toThrow();
  }

  const parsed = parseRipgrepJsonLine(
    JSON.stringify({
      type: "match",
      data: {
        path: { text: "src/app.ts" },
        line_number: 42,
        lines: { text: "export const ok = true;\n" },
      },
    }),
  );
  expect(parsed).toEqual({
    file: "src/app.ts",
    line: 42,
    match: "export const ok = true;",
  });
  expect(parseRipgrepJsonLine(JSON.stringify({ type: "summary", data: {} }))).toBeNull();
  expect(
    parseRipgrepJsonLine(
      JSON.stringify({
        type: "context",
        data: {
          path: { text: "src/app.ts" },
          line_number: 41,
          lines: { text: "// comment above\n" },
        },
      }),
    ),
  ).toEqual({
    file: "src/app.ts",
    line: 41,
    match: "// comment above",
  });

  expect(matchesSearchFilePattern("mod-00.ts", "**/*.ts")).toBe(true);
  expect(matchesSearchFilePattern("src/nested/mod-00.ts", "**/*.ts")).toBe(true);
  expect(matchesSearchFilePattern("a/x/y/b/c.ts", "a/**/b/*.ts")).toBe(true);
  expect(matchesSearchFilePattern("ab/c.ts", "a/**/b/*.ts")).toBe(false);
  // Adversarial backtracking pattern must complete cleanly in linear time
  expect(matchesSearchFilePattern("a".repeat(200) + "c", `${"*a".repeat(20)}*b`)).toBe(false);

  const items = Array.from({ length: 12 }, (_, i) => ({ file: `f-${i}.ts` }));
  const page1 = paginateSearchResults(items, 0, 5);
  expect(page1.results.length).toBe(5);
  expect(page1.hasMore).toBe(true);
  expect(page1.totalResults).toBe(12);
  const tail = paginateSearchResults(items, -3, 10);
  expect(tail.results.map((r) => r.file)).toEqual(["f-9.ts", "f-10.ts", "f-11.ts"]);
  expect(tail.hasMore).toBe(false);
  expect(paginateSearchResults(items, Number.NaN, Number.NaN).results.length).toBe(12);
});
