import { mapStackWithSourceMap, parseErrorLines, parseEventLines } from "../scripts/cli.ts";
import { describe, expect, it } from "vitest";

/** Minimal hand-written V3 map: generated 1:1 -> src/main.ts:1:0 (loop), 2:1 -> src/main.ts:2:0 (runKernel). */
const SYNTHETIC_MAP = JSON.stringify({
  version: 3,
  file: "main.umd.cjs",
  sourceRoot: "",
  sources: ["src/main.ts"],
  names: ["loop", "runKernel"],
  mappings: "BAAAA;BACAC",
  sourcesContent: ["export function loop(): void {}\n"],
});

describe("parseEventLines", () => {
  it("parses pipe-delimited events and keeps pipes inside the message", () => {
    const raw = [
      "123|info|kernel|global|boot tick",
      "124|warn|defense|X0W0|hostile|player detected",
      "125|error|error|global|loop failed",
    ].join("\n");

    expect(parseEventLines(raw)).toEqual([
      { tick: 123, level: "info", category: "kernel", room: "global", message: "boot tick" },
      {
        tick: 124,
        level: "warn",
        category: "defense",
        room: "X0W0",
        message: "hostile|player detected",
      },
      { tick: 125, level: "error", category: "error", room: "global", message: "loop failed" },
    ]);
  });

  it("ignores blank and malformed records", () => {
    const raw = [
      "",
      "   ",
      "not-a-number|info|kernel|global|boot",
      "126|trace|kernel|global|unknown level",
      "127|info|notacategory|global|boot",
      "128|info|kernel|too-few-fields",
      "129|debug|task|X0W0|assigned",
    ].join("\n");

    expect(parseEventLines(raw)).toEqual([{ tick: 129, level: "debug", category: "task", room: "X0W0", message: "assigned" }]);
  });

  it("returns nothing for an empty segment", () => {
    expect(parseEventLines("")).toEqual([]);
  });
});

describe("parseErrorLines", () => {
  it("restores escaped newlines and derives the message from the first stack line", () => {
    const raw = "1234|X0W0|kernel.loop|Error: boom\\n  at loop (main.umd.cjs:1:10)\\n  at run (main.umd.cjs:2:5)";

    const [record] = parseErrorLines(raw);

    expect(record.tick).toBe(1234);
    expect(record.room).toBe("X0W0");
    expect(record.context).toBe("kernel.loop");
    expect(record.stack).toBe("Error: boom\n  at loop (main.umd.cjs:1:10)\n  at run (main.umd.cjs:2:5)");
    expect(record.message).toBe("Error: boom");
  });

  it("keeps a stack that contained escaped pipes", () => {
    const raw = "9|global|loop|TypeError: a / b\\n  at x";

    expect(parseErrorLines(raw)[0].stack).toBe("TypeError: a / b\n  at x");
  });

  it("skips records that are not pipe-delimited error lines", () => {
    expect(parseErrorLines("garbage\n\n12|X0W0|only-two-fields|")).toEqual([
      { tick: 12, room: "X0W0", context: "only-two-fields", message: "", stack: "" },
    ]);
  });
});

describe("mapStackWithSourceMap", () => {
  it("annotates every resolvable frame with its original position and name", async () => {
    const stack = ["Error: kernel crashed", "    at loop (main.umd.cjs:1:1)", "    at runKernel (main.umd.cjs:2:1)"].join("\n");

    const mapped = await mapStackWithSourceMap(stack, SYNTHETIC_MAP);

    expect(mapped).toBe(
      [
        "Error: kernel crashed",
        "    at loop (main.umd.cjs:1:1 -> src/main.ts:1:0 (loop))",
        "    at runKernel (main.umd.cjs:2:1 -> src/main.ts:2:0 (runKernel))",
      ].join("\n"),
    );
  });

  it("leaves frames without a mapping untouched", async () => {
    const stack = "Error: nope\n    at unknown (main.umd.cjs:99:42)";

    expect(await mapStackWithSourceMap(stack, SYNTHETIC_MAP)).toBe(stack);
  });
});
