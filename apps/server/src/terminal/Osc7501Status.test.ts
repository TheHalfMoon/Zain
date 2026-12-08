import { describe, expect, it } from "vitest";
import { formatOsc7501WireLabel, parseOsc7501Chunk } from "./Osc7501Status.ts";

describe("parseOsc7501Chunk", () => {
  it("parses BEL and ST terminated OSC 7501 sequences across split chunks", () => {
    const part1 = parseOsc7501Chunk("", "hello \u001b]7501;agent=clau");
    expect(part1.statuses).toEqual([]);
    expect(part1.carry).toBe("\u001b]7501;agent=clau");

    const part2 = parseOsc7501Chunk(
      part1.carry,
      "de-code;state=working;label=Claude Working\u0007done",
    );
    expect(part2.statuses).toEqual([
      {
        state: "working",
        agent: "claude-code",
        label: "Claude Working",
      },
    ]);
    expect(part2.carry).toBe("");

    const stPart1 = parseOsc7501Chunk("", "\u001b");
    expect(stPart1.carry).toBe("\u001b");
    const stPart2 = parseOsc7501Chunk(
      stPart1.carry,
      "]7501;state=waiting_approval;agent=codex;task=Apply patch\u001b\\tail",
    );
    expect(stPart2.statuses).toEqual([
      {
        state: "waiting_approval",
        agent: "codex",
        task: "Apply patch",
      },
    ]);
    expect(stPart2.carry).toBe("");
  });

  it("rejects oversized payloads, recovers from unescaped ESC, preserves surrogate pairs, and formats labels", () => {
    const oversized = `\u001b]7501;state=working;task=${"x".repeat(1200)}\u0007`;
    expect(parseOsc7501Chunk("", oversized)).toEqual({ statuses: [], carry: "" });

    const unterminatedThenValid =
      "\u001b]7501;state=error\u001b[31merr\u001b]7501;state=working;agent=gemini\u0007";
    expect(parseOsc7501Chunk("", unterminatedThenValid)).toEqual({
      statuses: [{ state: "working", agent: "gemini" }],
      carry: "",
    });

    const withSurrogateAtCap = `\u001b]7501;state=working;label=${"a".repeat(119)}🚀\u0007`;
    const surrogateRes = parseOsc7501Chunk("", withSurrogateAtCap);
    expect(surrogateRes.statuses[0]?.label).toBe("a".repeat(119));

    expect(
      formatOsc7501WireLabel({ state: "waiting_approval", agent: "codex", task: "Run tests" }),
    ).toBe("codex: waiting_approval (Run tests)");
    expect(formatOsc7501WireLabel({ state: "done", label: "Done" })).toBeNull();
  });
});
