/**
 * Offline coverage for the manual room-layout planner.
 *
 * `RoomLayoutPlanner` deliberately keeps every Screeps global out of module scope,
 * so the only runtime stubbing needed is the `FIND_*` / `OK` / `Game` set that
 * `syncRoomLayout` reads while it walks a live room. Those are installed in
 * `beforeEach` and the mock `Room` compares against the same sentinel values.
 */
const globalScope = globalThis as Record<string, unknown>;

import { beforeEach, describe, expect, it } from "vitest";
import {
  computePlannedPlacements,
  computePruneTargets,
  packPlanCoord,
  parseRoomPlannerJson,
  summarizeRoomPlan,
  syncRoomLayout,
  unpackPlanCoord,
} from "../src/colony/RoomLayoutPlanner.ts";
import type { PlanStructureType, RawPlannerJson, RoomPlan } from "../src/types/plan.ts";

const OK_STUB = 0;
const ERR_STUB = 1; // any non-OK return code
const FIND_STRUCTURES_STUB = 4;
const FIND_MY_CONSTRUCTION_SITES_STUB = 2;
const FIND_SOURCES_STUB = 3;

beforeEach(() => {
  globalScope["OK"] = OK_STUB;
  globalScope["FIND_STRUCTURES"] = FIND_STRUCTURES_STUB;
  globalScope["FIND_MY_CONSTRUCTION_SITES"] = FIND_MY_CONSTRUCTION_SITES_STUB;
  globalScope["FIND_SOURCES"] = FIND_SOURCES_STUB;
  // `telemetry.log` stamps the rebuild-complete line with `Game.time`.
  globalScope["Game"] = { time: 1_000 };
});

function pt(x: number, y: number): { x: number; y: number } {
  return { x, y };
}

/** Builds a persisted plan from readable `{ x, y }` points. */
function planOf(
  buildings: Record<string, { x: number; y: number }[]>,
  options: { buildDefense?: boolean; minDefenseRcl?: number; rebuild?: boolean } = {},
): RoomPlan {
  return parseRoomPlannerJson({ buildings } satisfies RawPlannerJson, options);
}

function coordList(placements: { x: number; y: number }[]): string[] {
  return placements.map((placement) => `${placement.x},${placement.y}`);
}

function typeList(placements: { structureType: PlanStructureType }[]): PlanStructureType[] {
  return placements.map((placement) => placement.structureType);
}

describe("packPlanCoord / unpackPlanCoord", () => {
  it("packs x * 50 + y with a 50-wide row stride", () => {
    expect(packPlanCoord(25, 25)).toBe(1275);
    expect(packPlanCoord(26, 25)).toBe(1325);
    expect(packPlanCoord(2, 3)).toBe(103);
    expect(unpackPlanCoord(1275)).toEqual(pt(25, 25));
    expect(unpackPlanCoord(103)).toEqual(pt(2, 3));
    expect(unpackPlanCoord(2448)).toEqual(pt(48, 48));
  });

  it("round-trips every interior tile", () => {
    for (const x of [1, 2, 25, 47, 48]) {
      for (const y of [1, 7, 25, 42, 48]) {
        expect(unpackPlanCoord(packPlanCoord(x, y)), `${x},${y}`).toEqual(pt(x, y));
      }
    }
  });
});

describe("summarizeRoomPlan", () => {
  it("counts tiles per structure type and totals the plan", () => {
    const plan = planOf({
      spawn: [pt(25, 25)],
      extension: [pt(25, 24), pt(25, 26)],
      road: [pt(25, 27)],
    });

    expect(summarizeRoomPlan(plan)).toEqual({
      total: 4,
      byType: { spawn: 1, extension: 2, road: 1 },
    });
  });

  it("reports an empty plan as zero tiles with no type keys", () => {
    expect(summarizeRoomPlan(planOf({}))).toEqual({ total: 0, byType: {} });
  });
});

describe("parseRoomPlannerJson", () => {
  it("keeps only the buildings map, dropping planner metadata", () => {
    const plan = parseRoomPlannerJson({
      name: "E5N17",
      shard: "main",
      rcl: 4,
      roomFeatures: { sources: [pt(5, 5)], creeps: [] },
      buildings: { spawn: [pt(25, 25)] },
    });

    expect(plan).toEqual({ v: 1, buildings: { spawn: [1275] }, updatedAt: 0 });
  });

  it("stamps the planner flags it understands", () => {
    const plan = parseRoomPlannerJson(
      { buildings: { road: [pt(10, 10)] } },
      { updatedAt: 4_321, buildDefense: false, minDefenseRcl: 6, rebuild: true },
    );

    expect(plan.updatedAt).toBe(4_321);
    expect(plan.buildDefense).toBe(false);
    expect(plan.minDefenseRcl).toBe(6);
    expect(plan.rebuild).toBe(true);
  });

  it("deduplicates identical points and stores packed coords ascending", () => {
    const plan = parseRoomPlannerJson({
      buildings: {
        road: [pt(10, 12), pt(10, 12), pt(2, 3)],
        rampart: [pt(40, 1), pt(40, 1), pt(40, 2)],
      },
    });

    expect(plan.buildings.road).toEqual([packPlanCoord(2, 3), packPlanCoord(10, 12)]);
    expect(plan.buildings.rampart).toEqual([packPlanCoord(40, 1), packPlanCoord(40, 2)]);
  });

  it("accepts the 1..48 interior border tiles", () => {
    expect(parseRoomPlannerJson({ buildings: { road: [pt(48, 48), pt(1, 1)] } }).buildings.road).toEqual([51, 2448]);
  });

  it("rejects coordinates outside the buildable interior", () => {
    for (const point of [pt(0, 25), pt(49, 25), pt(25, 0), pt(25, 49)]) {
      expect(() => parseRoomPlannerJson({ buildings: { road: [point] } })).toThrow(
        /outside the buildable 1\.\.48 range/,
      );
    }
  });

  it("rejects non-integer and non-numeric coordinates", () => {
    for (const point of [{ x: 2.5, y: 25 }, { x: 25, y: 25.5 }, { x: "25", y: 25 }, { y: 25 }]) {
      expect(() => parseRoomPlannerJson({ buildings: { road: [point] } })).toThrow(/integer coordinates/);
    }
  });

  it("rejects malformed planner JSON", () => {
    expect(() => parseRoomPlannerJson({})).toThrow(/must contain a 'buildings' object/);
    expect(() => parseRoomPlannerJson({ buildings: [] as unknown as Record<string, unknown> })).toThrow(
      /must contain a 'buildings' object/,
    );
    expect(() => parseRoomPlannerJson({ buildings: { road: "nope" } })).toThrow(
      /must be an array of \{ x, y \} points/,
    );
    expect(() => parseRoomPlannerJson({ buildings: { road: [null] } })).toThrow(/malformed point/);
  });

  it("rejects unknown structure types", () => {
    expect(() => parseRoomPlannerJson({ buildings: { turret: [pt(10, 10)] } })).toThrow(
      /unknown structure type 'turret'/,
    );
  });

  it("rejects points sitting on impassable terrain", () => {
    const wallAt1010 = (x: number, y: number) => x === 10 && y === 10;

    expect(() => parseRoomPlannerJson({ buildings: { road: [pt(10, 10)] } }, { isWallTile: wallAt1010 })).toThrow(
      /impassable terrain/,
    );
    // The same point is accepted once the terrain check clears it.
    expect(
      parseRoomPlannerJson({ buildings: { road: [pt(10, 10)] } }, { isWallTile: () => false }).buildings.road,
    ).toEqual([510]);
  });

  it("allows tiles shared by compatible types", () => {
    const plan = parseRoomPlannerJson({
      buildings: {
        road: [pt(20, 20)],
        container: [pt(20, 20)],
        rampart: [pt(20, 20), pt(21, 21)],
        extension: [pt(21, 21)],
        extractor: [pt(22, 22)],
      },
    });

    expect(plan.buildings.road).toEqual([packPlanCoord(20, 20)]);
    expect(plan.buildings.container).toEqual([packPlanCoord(20, 20)]);
    expect(plan.buildings.rampart).toEqual([packPlanCoord(20, 20), packPlanCoord(21, 21)]);
    expect(plan.buildings.extension).toEqual([packPlanCoord(21, 21)]);
    expect(plan.buildings.extractor).toEqual([packPlanCoord(22, 22)]);
  });

  it("rejects tiles two incompatible types cannot share", () => {
    const conflicts: [PlanStructureType, PlanStructureType][] = [
      ["spawn", "extension"],
      ["constructedWall", "road"],
      ["constructedWall", "rampart"],
    ];

    for (const [first, second] of conflicts) {
      const raw: RawPlannerJson = {
        buildings: { [first]: [pt(30, 30)], [second]: [pt(30, 30)] },
      };
      expect(() => parseRoomPlannerJson(raw)).toThrow(
        new RegExp(`'${first}' cannot share a tile with '${second}'`),
      );
    }
  });
});

describe("computePlannedPlacements", () => {
  it("queues sites in fast-bootstrap order: spawn, container, extension, tower, storage, road", () => {
    const plan = planOf({
      spawn: [pt(25, 25)],
      container: [pt(5, 5), pt(45, 45)],
      extension: [pt(25, 24), pt(25, 26)],
      tower: [pt(27, 25)],
      storage: [pt(25, 28)],
      road: [pt(25, 29), pt(25, 30), pt(25, 31)],
    });

    // Storage not built yet -> roads stay deferred while storage is queued.
    const beforeStorage = computePlannedPlacements({
      plan,
      rcl: 6,
      existingStructures: [],
      existingSites: [],
      sources: [pt(4, 5), pt(46, 45)],
      maxActiveSites: 10,
      maxNewPlacements: 10,
    });
    expect(typeList(beforeStorage)).toEqual([
      "spawn",
      "container",
      "container",
      "extension",
      "extension",
      "tower",
      "storage",
    ]);

    // Once storage exists, roads queue cleanly.
    const afterStorage = computePlannedPlacements({
      plan,
      rcl: 6,
      existingStructures: [{ x: 25, y: 28, structureType: "storage" }],
      existingSites: [],
      sources: [pt(4, 5), pt(46, 45)],
      maxActiveSites: 10,
      maxNewPlacements: 10,
    });
    expect(typeList(afterStorage)).toEqual([
      "spawn",
      "container",
      "container",
      "extension",
      "extension",
      "tower",
      "road",
      "road",
      "road",
    ]);
    expect(coordList(afterStorage)).toEqual([
      "25,25",
      "5,5",
      "45,45",
      "25,24",
      "25,26",
      "27,25",
      "25,29",
      "25,30",
      "25,31",
    ]);
  });

  it("defers roads until storage at RCL 4 (or RCL 3 without storage) and unlocks perimeter ramparts at RCL 2", () => {
    const noStoragePlan = planOf({
      spawn: [pt(25, 25)],
      extension: [pt(25, 26)],
      road: [pt(25, 27)],
    });

    // RCL 1-2 never places roads, even after core spawn + extension exist.
    expect(
      typeList(
        computePlannedPlacements({ plan: noStoragePlan, rcl: 1, existingStructures: [], existingSites: [] }),
      ),
    ).toEqual(["spawn"]);
    expect(
      typeList(
        computePlannedPlacements({
          plan: noStoragePlan,
          rcl: 2,
          existingStructures: [
            { x: 25, y: 25, structureType: "spawn" },
            { x: 25, y: 26, structureType: "extension" },
          ],
          existingSites: [],
        }),
      ),
    ).toEqual([]);

    // Without storage in the plan, RCL 3 queues road once core is built.
    expect(
      coordList(
        computePlannedPlacements({
          plan: noStoragePlan,
          rcl: 3,
          existingStructures: [
            { x: 25, y: 25, structureType: "spawn" },
            { x: 25, y: 26, structureType: "extension" },
          ],
          existingSites: [],
        }),
      ),
    ).toEqual(["25,27"]);

    // With storage in the plan, roads wait until RCL 4 AND built storage.
    const withStoragePlan = planOf({
      spawn: [pt(25, 25)],
      extension: [pt(25, 26)],
      storage: [pt(25, 28)],
      road: [pt(25, 27)],
    });
    expect(
      typeList(
        computePlannedPlacements({
          plan: withStoragePlan,
          rcl: 3,
          existingStructures: [
            { x: 25, y: 25, structureType: "spawn" },
            { x: 25, y: 26, structureType: "extension" },
          ],
          existingSites: [],
        }),
      ),
    ).toEqual([]);
    expect(
      typeList(
        computePlannedPlacements({
          plan: withStoragePlan,
          rcl: 4,
          existingStructures: [
            { x: 25, y: 25, structureType: "spawn" },
            { x: 25, y: 26, structureType: "extension" },
          ],
          existingSites: [],
        }),
      ),
    ).toEqual(["storage"]);
    expect(
      typeList(
        computePlannedPlacements({
          plan: withStoragePlan,
          rcl: 4,
          existingStructures: [
            { x: 25, y: 25, structureType: "spawn" },
            { x: 25, y: 26, structureType: "extension" },
            { x: 25, y: 28, structureType: "storage" },
          ],
          existingSites: [],
        }),
      ),
    ).toEqual(["road"]);

    // Perimeter ramparts (wall-adjacent or pure-rampart standalone) unlock at RCL 2 after core.
    const perimeterPlan = planOf({
      spawn: [pt(25, 25)],
      constructedWall: [pt(10, 11)],
      rampart: [pt(10, 10), pt(25, 25)], // 10,10 is wall-ring gap; 25,25 covers spawn (inner)
    });
    expect(
      coordList(
        computePlannedPlacements({
          plan: perimeterPlan,
          rcl: 2,
          existingStructures: [{ x: 25, y: 25, structureType: "spawn" }],
          existingSites: [],
        }),
      ),
    ).toEqual(["10,10"]);

    // Multi-tile W-R-R-R-W gate propagates perimeter membership across adjacent standalone ramparts.
    const wideGatePlan = planOf({
      spawn: [pt(25, 25)],
      constructedWall: [pt(10, 10), pt(14, 10)],
      rampart: [pt(11, 10), pt(12, 10), pt(13, 10), pt(25, 25)],
    });
    expect(
      coordList(
        computePlannedPlacements({
          plan: wideGatePlan,
          rcl: 2,
          existingStructures: [{ x: 25, y: 25, structureType: "spawn" }],
          existingSites: [],
        }),
      ),
    ).toEqual(["11,10", "12,10", "13,10"]);

    // Pure-rampart room (zero constructedWall in plan) places standalone ramparts at RCL 2 even if a stray neutral wall exists.
    const pureRampartPlan = planOf({
      spawn: [pt(25, 25)],
      rampart: [pt(10, 10), pt(25, 25)],
    });
    expect(
      coordList(
        computePlannedPlacements({
          plan: pureRampartPlan,
          rcl: 2,
          existingStructures: [
            { x: 25, y: 25, structureType: "spawn" },
            { x: 40, y: 40, structureType: "constructedWall" },
          ],
          existingSites: [],
        }),
      ),
    ).toEqual(["10,10"]);
  });

  it("respects CONTROLLER_STRUCTURES caps per RCL", () => {
    const extensions = planOf({
      extension: [
        pt(20, 20), pt(20, 21), pt(20, 22), pt(20, 23), pt(20, 24), pt(20, 25), pt(20, 26), pt(20, 27),
      ],
    });

    // 8 planned extensions, but RCL 2 only allows 5.
    expect(
      computePlannedPlacements({
        plan: extensions,
        rcl: 2,
        existingStructures: [],
        existingSites: [],
        maxActiveSites: 10,
        maxNewPlacements: 10,
      }).length,
    ).toBe(5);
    // RCL 3 lifts the cap to 10, so all 8 queue.
    expect(
      computePlannedPlacements({
        plan: extensions,
        rcl: 3,
        existingStructures: [],
        existingSites: [],
        maxActiveSites: 10,
        maxNewPlacements: 10,
      }).length,
    ).toBe(8);

    const towers = planOf({ tower: [pt(27, 25), pt(22, 25)] });
    expect(computePlannedPlacements({ plan: towers, rcl: 3, existingStructures: [], existingSites: [] }).length).toBe(1);
    expect(computePlannedPlacements({ plan: towers, rcl: 2, existingStructures: [], existingSites: [] }).length).toBe(0);

    const storages = planOf({ storage: [pt(25, 28), pt(25, 29)] });
    expect(computePlannedPlacements({ plan: storages, rcl: 4, existingStructures: [], existingSites: [] }).length).toBe(1);
    expect(computePlannedPlacements({ plan: storages, rcl: 3, existingStructures: [], existingSites: [] }).length).toBe(0);

    // Callers may inject the live game table instead of the offline fallback.
    expect(
      computePlannedPlacements({
        plan: extensions,
        rcl: 8,
        existingStructures: [],
        existingSites: [],
        maxStructuresByRcl: () => 2,
        maxActiveSites: 10,
        maxNewPlacements: 10,
      }).length,
    ).toBe(2);
  });

  it("caps new sites by the room's active site budget", () => {
    const plan = planOf({ spawn: [pt(25, 25)], extension: [pt(25, 26), pt(25, 27)] });
    const threeSites = [
      { x: 10, y: 10, structureType: "extension" },
      { x: 11, y: 10, structureType: "extension" },
      { x: 12, y: 10, structureType: "extension" },
    ];

    // 3 of the default 5 slots are live, so only 2 new sites are queued.
    expect(
      coordList(
        computePlannedPlacements({
          plan,
          rcl: 3,
          existingStructures: [],
          existingSites: threeSites,
        }),
      ),
    ).toEqual(["25,25", "25,26"]);

    const fiveSites = [...threeSites, { x: 13, y: 10, structureType: "extension" }, { x: 14, y: 10, structureType: "extension" }];
    expect(computePlannedPlacements({ plan, rcl: 3, existingStructures: [], existingSites: fiveSites })).toEqual([]);
  });

  it("sorts extensions by distance from the spawn anchor", () => {
    const plan = planOf({
      spawn: [pt(25, 25)],
      extension: [pt(10, 25), pt(25, 30), pt(25, 28), pt(25, 22)],
    });

    expect(
      coordList(
        computePlannedPlacements({
          plan,
          rcl: 3,
          existingStructures: [],
          existingSites: [],
          maxNewPlacements: 10,
        }),
      ),
    ).toEqual(["25,25", "25,22", "25,28", "25,30", "10,25"]);
  });

  it("sorts containers by distance from the sources, falling back to the controller", () => {
    const plan = planOf({ container: [pt(25, 25), pt(45, 43), pt(5, 7)] });

    expect(
      coordList(
        computePlannedPlacements({
          plan,
          rcl: 3,
          existingStructures: [],
          existingSites: [],
          sources: [pt(4, 5), pt(46, 45)],
        }),
      ),
    ).toEqual(["5,7", "45,43", "25,25"]);

    // No sources yet: the controller anchors the ordering instead.
    expect(
      coordList(
        computePlannedPlacements({
          plan,
          rcl: 3,
          existingStructures: [],
          existingSites: [],
          sources: [],
          controller: pt(45, 45),
        }),
      ),
    ).toEqual(["45,43", "25,25", "5,7"]);
  });

  it("gates inner ramparts and walls behind buildDefense and minDefenseRcl", () => {
    const defense = planOf({
      spawn: [pt(25, 25)],
      rampart: [pt(25, 25)], // inner building-cover rampart (not standalone/wall-adjacent)
      constructedWall: [pt(10, 11)],
    });

    // Default minDefenseRcl is 4, so RCL 3 queues no inner defense at all.
    expect(
      typeList(computePlannedPlacements({ plan: defense, rcl: 3, existingStructures: [], existingSites: [] })),
    ).toEqual(["spawn"]);
    expect(
      typeList(computePlannedPlacements({ plan: defense, rcl: 4, existingStructures: [], existingSites: [] })),
    ).toEqual(["spawn", "rampart", "constructedWall"]);

    // An explicit plan threshold wins over the default.
    const lateDefense = planOf(
      { spawn: [pt(25, 25)], rampart: [pt(25, 25)], constructedWall: [pt(10, 11)] },
      { minDefenseRcl: 6 },
    );
    expect(
      typeList(computePlannedPlacements({ plan: lateDefense, rcl: 4, existingStructures: [], existingSites: [] })),
    ).toEqual(["spawn"]);
    expect(
      typeList(computePlannedPlacements({ plan: lateDefense, rcl: 6, existingStructures: [], existingSites: [] })),
    ).toEqual(["spawn", "rampart", "constructedWall"]);

    // buildDefense: false keeps walls and both perimeter and inner ramparts out even at RCL 8.
    const noDefense = planOf(
      { spawn: [pt(25, 25)], rampart: [pt(10, 10), pt(25, 25)], constructedWall: [pt(10, 11)] },
      { buildDefense: false },
    );
    expect(
      typeList(computePlannedPlacements({ plan: noDefense, rcl: 8, existingStructures: [], existingSites: [] })),
    ).toEqual(["spawn"]);
  });

  it("skips tiles already taken by structures, sites, or incompatible neighbours", () => {
    const plan = planOf({
      spawn: [pt(25, 25)],
      extension: [pt(25, 26)],
      road: [pt(10, 10), pt(11, 10)],
      rampart: [pt(12, 10)],
    });

    expect(
      coordList(
        computePlannedPlacements({
          plan,
          rcl: 4,
          existingStructures: [
            { x: 25, y: 25, structureType: "spawn" }, // planned spawn already built
            { x: 25, y: 26, structureType: "extension" }, // core extension built so roads unlock
            { x: 10, y: 10, structureType: "constructedWall" }, // neutral wall owns its tile
          ],
          existingSites: [],
        }),
      ),
    ).toEqual(["12,10", "11,10"]);

    // A non-plan structure (portal) still blocks its tile.
    expect(
      computePlannedPlacements({
        plan: planOf({ road: [pt(20, 20)] }),
        rcl: 4,
        existingStructures: [{ x: 20, y: 20, structureType: "portal" }],
        existingSites: [],
      }),
    ).toEqual([]);

    // A rampart may still overlay an existing extension.
    expect(
      typeList(
        computePlannedPlacements({
          plan: planOf({ extension: [pt(25, 26)], rampart: [pt(25, 26)] }),
          rcl: 4,
          existingStructures: [{ x: 25, y: 26, structureType: "extension" }],
          existingSites: [],
        }),
      ),
    ).toEqual(["rampart"]);
  });
});

describe("computePruneTargets", () => {
  it("does nothing unless the plan is in rebuild mode", () => {
    const plan = planOf({ spawn: [pt(25, 25)] });
    const structures = [{ id: "road-old", x: 10, y: 10, structureType: "road", my: false, storeUsed: 0 }];
    const sites = [{ id: "site-old", x: 12, y: 10, structureType: "road", my: true }];

    for (const rebuild of [undefined, false]) {
      expect(
        computePruneTargets({
          plan: { ...plan, rebuild } as RoomPlan,
          structures,
          sites,
          rcl: 5,
        }),
      ).toEqual({ structureIds: [], siteIds: [], rebuildCompleted: false });
    }
  });

  it("prunes off-plan roads, extensions, walls, and sites while rebuilding", () => {
    const plan = planOf({ spawn: [pt(25, 25)], extension: [pt(25, 26)] }, { rebuild: true });

    const result = computePruneTargets({
      plan,
      structures: [
        { id: "spawn-keep", x: 25, y: 25, structureType: "spawn", my: true },
        { id: "ext-keep", x: 25, y: 26, structureType: "extension", my: true },
        { id: "road-old", x: 10, y: 10, structureType: "road", my: false },
        { id: "ext-old", x: 30, y: 30, structureType: "extension", my: true },
        { id: "wall-old", x: 11, y: 10, structureType: "constructedWall", my: false },
      ],
      sites: [
        { id: "site-keep", x: 25, y: 26, structureType: "extension", my: true },
        { id: "site-old", x: 40, y: 40, structureType: "road", my: true },
      ],
      rcl: 5,
    });

    expect(result.structureIds).toEqual(["road-old", "ext-old", "wall-old"]);
    expect(result.siteIds).toEqual(["site-old"]);
    expect(result.rebuildCompleted).toBe(false);
  });

  it("protects the last surviving spawn but prunes an old one when 2+ exist", () => {
    const plan = planOf({ extension: [pt(25, 26)] }, { rebuild: true });

    const lone = computePruneTargets({
      plan,
      structures: [{ id: "spawn-last", x: 25, y: 25, structureType: "spawn", my: true }],
      sites: [],
      rcl: 6,
    });
    expect(lone).toEqual({
      structureIds: [],
      siteIds: [],
      rebuildCompleted: false,
      spawnRelocationBlocked: true,
    });

    const pair = computePruneTargets({
      plan,
      structures: [
        { id: "spawn-old", x: 25, y: 25, structureType: "spawn", my: true },
        { id: "spawn-new", x: 26, y: 25, structureType: "spawn", my: true },
      ],
      sites: [],
      rcl: 6,
    });
    expect(pair.structureIds).toEqual(["spawn-old"]);
    expect(pair.rebuildCompleted).toBe(false);

    // A room whose RCL allows no spawn at all has nothing to protect, so the
    // off-plan spawn goes — and the rebuild is still in flight afterwards.
    const derelict = computePruneTargets({
      plan,
      structures: [{ id: "spawn-derelict", x: 25, y: 25, structureType: "spawn", my: true }],
      sites: [],
      rcl: 0,
    });
    expect(derelict).toEqual({ structureIds: ["spawn-derelict"], siteIds: [], rebuildCompleted: false });
  });

  it("only prunes storages, terminals, and factories once their stores are empty", () => {
    const plan = planOf({ spawn: [pt(25, 25)] }, { rebuild: true });

    const full = computePruneTargets({
      plan,
      structures: [
        { id: "storage-full", x: 20, y: 20, structureType: "storage", my: true, storeUsed: 12_000 },
        { id: "terminal-full", x: 21, y: 20, structureType: "terminal", my: true, storeUsed: 1 },
        { id: "factory-full", x: 22, y: 20, structureType: "factory", my: true, storeUsed: 500 },
      ],
      sites: [],
      rcl: 6,
    });
    expect(full).toEqual({ structureIds: [], siteIds: [], rebuildCompleted: false });

    const emptied = computePruneTargets({
      plan,
      structures: [
        { id: "storage-empty", x: 20, y: 20, structureType: "storage", my: true, storeUsed: 0 },
        { id: "terminal-empty", x: 21, y: 20, structureType: "terminal", my: true },
        { id: "factory-empty", x: 22, y: 20, structureType: "factory", my: true },
      ],
      sites: [],
      rcl: 6,
    });
    expect(emptied.structureIds).toEqual(["storage-empty", "terminal-empty", "factory-empty"]);
    expect(emptied.rebuildCompleted).toBe(false);
  });

  it("marks rebuildCompleted only when nothing off-plan remains", () => {
    const plan = planOf({ spawn: [pt(25, 25)], road: [pt(25, 27)] }, { rebuild: true });

    const result = computePruneTargets({
      plan,
      structures: [
        { id: "spawn-1", x: 25, y: 25, structureType: "spawn", my: true },
        { id: "road-1", x: 25, y: 27, structureType: "road", my: false },
        { id: "source-1", x: 5, y: 5, structureType: "source" },
        { id: "portal-1", x: 0, y: 25, structureType: "portal" },
        { id: "foreign-1", x: 30, y: 30, structureType: "lab", my: false },
      ],
      sites: [
        { id: "site-1", x: 25, y: 27, structureType: "road", my: true },
        { id: "site-neutral", x: 40, y: 40, structureType: "road", my: false },
      ],
      rcl: 6,
    });

    expect(result).toEqual({ structureIds: [], siteIds: [], rebuildCompleted: true });
  });
});

interface FakeStructure {
  id: string;
  pos: { x: number; y: number };
  structureType: string;
  my?: boolean;
  store?: { getUsedCapacity(): number };
  destroy(): number;
}

interface FakeSite {
  id: string;
  pos: { x: number; y: number };
  structureType: string;
  my?: boolean;
  remove(): number;
}

interface FakeSource {
  pos: { x: number; y: number };
}

interface FakeRoom {
  name: string;
  controller: { level: number; pos: { x: number; y: number } };
  find(criterion: unknown): unknown[];
  createConstructionSite(x: number, y: number, structureType: string): number;
}

interface CreatedSite {
  x: number;
  y: number;
  structureType: string;
}

function fakeStructure(
  id: string,
  x: number,
  y: number,
  structureType: string,
  destroyed: string[],
  options: { my?: boolean; storeUsed?: number; destroyResult?: number } = {},
): FakeStructure {
  const structure: FakeStructure = {
    id,
    pos: { x, y },
    structureType,
    destroy: () => {
      destroyed.push(id);
      return options.destroyResult ?? OK_STUB;
    },
  };
  if (options.my !== undefined) structure.my = options.my;
  if (options.storeUsed !== undefined) {
    const used = options.storeUsed;
    structure.store = { getUsedCapacity: () => used };
  }
  return structure;
}

function fakeSite(
  id: string,
  x: number,
  y: number,
  structureType: string,
  removed: string[],
  options: { my?: boolean; removeResult?: number } = {},
): FakeSite {
  const site: FakeSite = {
    id,
    pos: { x, y },
    structureType,
    remove: () => {
      removed.push(id);
      return options.removeResult ?? OK_STUB;
    },
  };
  if (options.my !== undefined) site.my = options.my;
  return site;
}

function fakeSource(x: number, y: number): FakeSource {
  return { pos: { x, y } };
}

function roomHarness(
  roomName: string,
  rcl: number,
  fixtures: { structures: FakeStructure[]; sites: FakeSite[]; sources: FakeSource[] },
  createResult = OK_STUB,
): { room: Room; created: CreatedSite[] } {
  const created: CreatedSite[] = [];

  const room: FakeRoom = {
    name: roomName,
    controller: { level: rcl, pos: { x: 25, y: 30 } },
    find: (criterion: unknown) => {
      if (criterion === FIND_STRUCTURES_STUB) return fixtures.structures;
      if (criterion === FIND_MY_CONSTRUCTION_SITES_STUB) return fixtures.sites;
      if (criterion === FIND_SOURCES_STUB) return fixtures.sources;
      return [];
    },
    createConstructionSite: (x, y, structureType) => {
      created.push({ x, y, structureType });
      return createResult;
    },
  };

  return { room: room as unknown as Room, created };
}

describe("syncRoomLayout", () => {
  it("destroys off-plan structures, removes off-plan sites, then queues the next site", () => {
    const plan = parseRoomPlannerJson(
      { buildings: { spawn: [pt(25, 25)], extension: [pt(25, 26)], road: [pt(25, 27)] } },
      { rebuild: true },
    );
    const destroyed: string[] = [];
    const removed: string[] = [];
    const structures = [
      fakeStructure("spawn-1", 25, 25, "spawn", destroyed, { my: true }),
      fakeStructure("ext-1", 25, 26, "extension", destroyed, { my: true }),
      fakeStructure("road-old", 10, 10, "road", destroyed, { my: false }),
    ];
    const sites = [fakeSite("site-old", 40, 40, "road", removed, { my: true })];
    const harness = roomHarness("E5N17", 3, { structures, sites, sources: [fakeSource(5, 5), fakeSource(45, 45)] });

    const report = syncRoomLayout(harness.room, plan, 4_242);

    expect(report).toEqual({ placed: 1, prunedStructures: 1, prunedSites: 1, rebuildCompleted: false });
    expect(destroyed).toEqual(["road-old"]);
    expect(removed).toEqual(["site-old"]);
    expect(harness.created).toEqual([{ x: 25, y: 27, structureType: "road" }]);
    // Off-plan work was only partly cleared, so the room stays in rebuild mode.
    expect(plan.rebuild).toBe(true);
  });

  it("clears plan.rebuild and stamps updatedAt once the rebuild is complete", () => {
    const plan = parseRoomPlannerJson(
      { buildings: { spawn: [pt(25, 25)], road: [pt(25, 27)] } },
      { rebuild: true, updatedAt: 100 },
    );
    const destroyed: string[] = [];
    const structures = [
      fakeStructure("spawn-1", 25, 25, "spawn", destroyed, { my: true }),
      fakeStructure("road-1", 25, 27, "road", destroyed, { my: false }),
    ];
    const harness = roomHarness("E5N17", 5, { structures, sites: [], sources: [] });

    const report = syncRoomLayout(harness.room, plan, 4_242);

    expect(report).toEqual({ placed: 0, prunedStructures: 0, prunedSites: 0, rebuildCompleted: true });
    expect(destroyed).toEqual([]);
    expect(harness.created).toEqual([]);
    expect(plan.rebuild).toBe(false);
    expect(plan.updatedAt).toBe(4_242);
  });

  it("leaves everything alone when the plan is not rebuilding", () => {
    const plan = parseRoomPlannerJson({ buildings: { spawn: [pt(25, 25)] } });
    const destroyed: string[] = [];
    const removed: string[] = [];
    const structures = [fakeStructure("road-old", 10, 10, "road", destroyed, { my: false })];
    const sites = [fakeSite("site-old", 40, 40, "road", removed, { my: true })];
    const harness = roomHarness("E5N17", 3, { structures, sites, sources: [] });

    const report = syncRoomLayout(harness.room, plan, 4_242);

    expect(report).toEqual({ placed: 1, prunedStructures: 0, prunedSites: 0, rebuildCompleted: false });
    expect(destroyed).toEqual([]);
    expect(removed).toEqual([]);
    expect(harness.created).toEqual([{ x: 25, y: 25, structureType: "spawn" }]);
  });

  it("counts only the sites the room actually accepted", () => {
    const plan = parseRoomPlannerJson({ buildings: { spawn: [pt(25, 25)] } });
    const harness = roomHarness("E5N17", 3, { structures: [], sites: [], sources: [] }, ERR_STUB);

    const report = syncRoomLayout(harness.room, plan, 4_242);

    expect(report.placed).toBe(0);
    expect(harness.created).toEqual([{ x: 25, y: 25, structureType: "spawn" }]);
  });

  it("feeds room.find(FIND_SOURCES) into container ordering", () => {
    const plan = parseRoomPlannerJson({ buildings: { container: [pt(5, 7), pt(45, 43)] } });
    const harness = roomHarness("E5N17", 3, {
      structures: [],
      sites: [],
      sources: [fakeSource(45, 45)],
    });

    const report = syncRoomLayout(harness.room, plan, 4_242);

    expect(report.placed).toBe(2);
    expect(harness.created).toEqual([
      { x: 45, y: 43, structureType: "container" },
      { x: 5, y: 7, structureType: "container" },
    ]);
  });

  it("skips natural walls, sources, and non-extractor mineral placements without burning cap", () => {
    const plan = parseRoomPlannerJson({
      buildings: {
        extension: [pt(10, 10), pt(11, 11), pt(12, 12), pt(13, 13)],
        extractor: [pt(30, 30)],
      },
    });
    const placements = computePlannedPlacements({
      plan,
      rcl: 6,
      existingStructures: [],
      existingSites: [],
      sources: [{ x: 11, y: 11 }],
      mineral: { x: 30, y: 30 },
      isWallTile: (x, y) => x === 10 && y === 10,
      maxStructuresByRcl: (t) => (t === "extension" ? 1 : t === "extractor" ? 1 : 0),
    });

    expect(placements).toEqual([
      { x: 13, y: 13, structureType: "extension" },
      { x: 30, y: 30, structureType: "extractor" },
    ]);
  });

  it("unblocks RCL 3 roads when existing off-plan structures already hit the core cap", () => {
    const plan = parseRoomPlannerJson({
      buildings: {
        spawn: [pt(20, 20)],
        road: [pt(21, 20)],
      },
    });
    const placements = computePlannedPlacements({
      plan,
      rcl: 3,
      existingStructures: [{ x: 10, y: 10, structureType: "spawn" }],
      existingSites: [],
    });

    expect(placements).toEqual([{ x: 21, y: 20, structureType: "road" }]);
  });

  it("stops rebuild cleanly when only the sole spawn at RCL <= 6 needs relocating", () => {
    const plan = parseRoomPlannerJson({ buildings: { spawn: [pt(25, 25)] } }, { rebuild: true });
    const destroyed: string[] = [];
    const harness = roomHarness("E5N17", 6, {
      structures: [fakeStructure("spawn-old", 10, 10, "spawn", destroyed, { my: true })],
      sites: [],
      sources: [],
    });

    const report = syncRoomLayout(harness.room, plan, 5_000);

    expect(destroyed).toEqual([]);
    expect(report).toEqual({ placed: 0, prunedStructures: 0, prunedSites: 0, rebuildCompleted: false });
    expect(plan.rebuild).toBe(false);
    expect(plan.updatedAt).toBe(5_000);
  });
});
