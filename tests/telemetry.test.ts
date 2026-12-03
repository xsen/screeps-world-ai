import { appendRingBuffer, formatErrorLine } from "../src/telemetry/TelemetryLogger.ts";
import { Kernel } from "../src/core/Kernel.ts";
import { MAX_SEGMENT_CHARS } from "../src/constants/segments.ts";
import { describe, expect, it } from "vitest";

describe("appendRingBuffer", () => {
  it("returns the existing buffer untouched when nothing is appended", () => {
    expect(appendRingBuffer("tick|info|kernel|global|boot", [])).toBe("tick|info|kernel|global|boot");
    expect(appendRingBuffer("", [])).toBe("");
  });

  it("joins new lines with the existing buffer using a single separator", () => {
    expect(appendRingBuffer("a", ["b", "c"])).toBe("a\nb\nc");
    expect(appendRingBuffer("", ["a", "b"])).toBe("a\nb");
  });

  it("skips empty lines instead of creating blank records", () => {
    expect(appendRingBuffer("a", ["", "b", ""])).toBe("a\nb");
  });

  it("trims a partial leading line after slicing the tail", () => {
    // "aaa\nbbb\nccc\nddd" -> tail of 7 chars is "ccc\nddd", trimmed to "ddd".
    expect(appendRingBuffer("aaa\nbbb\nccc", ["ddd"], 7)).toBe("ddd");
  });

  it("keeps the tail as-is when it contains no newline", () => {
    expect(appendRingBuffer("", ["xxxxxxxxxxxx"], 5)).toBe("xxxxx");
  });

  it("never exceeds the segment budget and always starts on a line boundary", () => {
    const existing = Array.from({ length: 2_000 }, (_, index) => `old-${index}-${"y".repeat(40)}`).join("\n");
    const incoming = Array.from({ length: 2_000 }, (_, index) => `new-${index}-${"x".repeat(40)}`);

    const result = appendRingBuffer(existing, incoming);

    expect(result.length).toBeLessThanOrEqual(MAX_SEGMENT_CHARS);
    // The surviving head must be a whole record, never a sliced one.
    expect(result.split("\n")[0]).toMatch(/^new-\d+-x{40}$/);
  });
});

describe("formatErrorLine", () => {
  it("escapes line breaks and pipes so one error occupies exactly one line", () => {
    const err = new Error("boom | fatal");
    err.stack = "Error: boom | fatal\n  at loop (main.umd.cjs:1:10)\n  at run (main.umd.cjs:2:5)";

    const line = formatErrorLine(1234, "X0W0", "kernel.loop", err);

    expect(line).toBe(
      "1234|X0W0|kernel.loop|Error: boom / fatal\\n  at loop (main.umd.cjs:1:10)\\n  at run (main.umd.cjs:2:5)",
    );
    expect(line.split("\n")).toHaveLength(1);
    expect(line.split("|")).toHaveLength(4);
  });

  it("falls back to the message when a stack is missing", () => {
    const err = new Error("no stack here");
    err.stack = undefined;

    expect(formatErrorLine(1, "global", "loop", err)).toBe("1|global|loop|no stack here");
  });

  it("stringifies non-Error throwables", () => {
    expect(formatErrorLine(7, "X1W1", "tower", "plain string failure")).toBe(
      "7|X1W1|tower|plain string failure",
    );
    expect(formatErrorLine(8, "X1W1", "tower", { code: 42 })).toBe("8|X1W1|tower|[object Object]");
  });

  it("normalizes carriage returns", () => {
    const err = new Error("crlf");
    err.stack = "Error: crlf\r\n  at x";

    expect(formatErrorLine(9, "X2W2", "task", err)).toBe("9|X2W2|task|Error: crlf\\n\\n  at x");
  });
});

describe("Kernel periodic pixel gating", () => {
  it("runs bucket-gated job only on matching phase ticks and full bucket", () => {
    const kernel = new Kernel(0);
    let runs = 0;
    kernel.register("pixel", 50, 7, 10_000, () => {
      runs += 1;
    });

    // Non-matching tick with full bucket -> skipped
    kernel.runPeriodic(56, 10_000);
    expect(runs).toBe(0);

    // Matching tick (57 % 50 === 7) below bucket cap -> skipped
    kernel.runPeriodic(57, 9_999);
    expect(runs).toBe(0);

    // Matching tick at full bucket -> runs once
    kernel.runPeriodic(57, 10_000);
    expect(runs).toBe(1);
  });
});
