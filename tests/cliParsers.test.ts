import {
  buildPlanApplyPayload,
  mapStackWithSourceMap,
  parseErrorLines,
  parseEventLines,
  resolvePlanFlags,
} from "../scripts/cli.ts";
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

/** A hand-written `screeps-room-planner` export, including keys the CLI must ignore. */
const PLANNER_JSON = JSON.stringify({
  name: "X0W0",
  shard: "shard3",
  rcl: 3,
  buildings: {
    spawn: [{ x: 25, y: 25 }],
    extension: [{ x: 26, y: 25 }, { x: 24, y: 25 }, { x: 24, y: 25 }],
    road: [{ x: 25, y: 26 }],
    rampart: [{ x: 25, y: 25 }],
  },
  roomFeatures: { terrain: "0101", portal: { x: 0, y: 25, destination: "X1W0", decay: 30 } },
});

describe("buildPlanApplyPayload", () => {
  it("packs planner points, defaults the room from raw.name, and summarizes tiles", () => {
    const payload = buildPlanApplyPayload(PLANNER_JSON);

    expect(payload.room).toBe("X0W0");
    expect(payload.plan).toEqual({
      v: 1,
      buildings: {
        spawn: [1275],
        extension: [1225, 1325],
        road: [1276],
        rampart: [1275],
      },
      updatedAt: 0,
    });
    expect(payload.summary).toEqual({
      total: 5,
      byType: { spawn: 1, extension: 2, road: 1, rampart: 1 },
    });
    expect(payload.action).toEqual({ kind: "plan.set", room: "X0W0", plan: payload.plan });
  });

  it("drops roomFeatures and other planner-only keys from the persisted plan", () => {
    const plan = buildPlanApplyPayload(PLANNER_JSON).plan as unknown as Record<string, unknown>;

    expect(Object.keys(plan).sort()).toEqual(["buildings", "updatedAt", "v"]);
    expect(plan).not.toHaveProperty("roomFeatures");
    expect(plan.buildings).not.toHaveProperty("roomFeatures");
  });

  it("lets --room override the planner name and forwards the tuning flags", () => {
    const payload = buildPlanApplyPayload(PLANNER_JSON, {
      room: "N1E1",
      rebuild: true,
      buildDefense: false,
      minDefenseRcl: 6,
    });

    expect(payload.room).toBe("N1E1");
    expect(payload.action.room).toBe("N1E1");
    expect(payload.plan).toMatchObject({ rebuild: true, buildDefense: false, minDefenseRcl: 6 });
  });

  it("omits tuning keys entirely when no flags were given", () => {
    const plan = buildPlanApplyPayload(PLANNER_JSON).plan as unknown as Record<string, unknown>;

    expect(plan).not.toHaveProperty("rebuild");
    expect(plan).not.toHaveProperty("buildDefense");
    expect(plan).not.toHaveProperty("minDefenseRcl");
  });

  it("throws when neither raw.name nor opts.room provides a room", () => {
    expect(() =>
      buildPlanApplyPayload(JSON.stringify({ buildings: { spawn: [{ x: 10, y: 10 }] } })),
    ).toThrow(/--room/);

    expect(() => buildPlanApplyPayload(JSON.stringify({ name: "   ", buildings: {} }))).toThrow(/--room/);
  });

  it("wraps invalid JSON in a clear error", () => {
    expect(() => buildPlanApplyPayload("{ not json")).toThrow(/not valid JSON/);
    expect(() => buildPlanApplyPayload("[]")).toThrow(/JSON object/);
  });

  it("rejects planner payloads with missing buildings or invalid points", () => {
    expect(() => buildPlanApplyPayload(JSON.stringify({ name: "X0W0" }))).toThrow(/'buildings' object/);
    expect(() =>
      buildPlanApplyPayload(JSON.stringify({ name: "X0W0", buildings: { spawn: [{ x: 0, y: 25 }] } })),
    ).toThrow(/outside the buildable/);
    expect(() =>
      buildPlanApplyPayload(JSON.stringify({ name: "X0W0", buildings: { spawn: [{ x: 1.5, y: 25 }] } })),
    ).toThrow(/integer coordinates/);
    expect(() =>
      buildPlanApplyPayload(JSON.stringify({ name: "X0W0", buildings: { keepLair: [{ x: 10, y: 10 }] } })),
    ).toThrow(/unknown structure type/);
    expect(() =>
      buildPlanApplyPayload(
        JSON.stringify({
          name: "X0W0",
          buildings: { spawn: [{ x: 10, y: 10 }], constructedWall: [{ x: 10, y: 10 }] },
        }),
      ),
    ).toThrow(/conflicts/);
  });
});

describe("resolvePlanFlags", () => {
  it("returns nothing when no plan flags are present", () => {
    expect(resolvePlanFlags({ room: "X0W0", json: true })).toEqual({});
  });

  it("reads --rebuild, --no-defense, and --min-defense-rcl 5", () => {
    expect(resolvePlanFlags({ rebuild: true })).toEqual({ rebuild: true });
    expect(resolvePlanFlags({ "no-defense": true })).toEqual({ buildDefense: false });
    expect(resolvePlanFlags({ "min-defense-rcl": "5" })).toEqual({ minDefenseRcl: 5 });
    expect(resolvePlanFlags({ "no-rebuild": true, defense: true, "min-defense-rcl": "0" })).toEqual({
      rebuild: false,
      buildDefense: true,
      minDefenseRcl: 0,
    });
  });

  it("rejects a flag combined with its negation", () => {
    expect(() => resolvePlanFlags({ rebuild: true, "no-rebuild": true })).toThrow(/--rebuild \/ --no-rebuild/);
    expect(() => resolvePlanFlags({ defense: true, "no-defense": true })).toThrow(/--defense \/ --no-defense/);
  });

  it("rejects a --min-defense-rcl that is not an integer in 0..8", () => {
    for (const bad of ["abc", "-1", "2.5", "", "9"]) {
      expect(() => resolvePlanFlags({ "min-defense-rcl": bad })).toThrow(/--min-defense-rcl/);
    }
  });

  it("ignores --min-defense-rcl when parseArgs gives a boolean instead of a string", () => {
    expect(resolvePlanFlags({ "min-defense-rcl": true })).toEqual({});
  });
});
