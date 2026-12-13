const globalScope = globalThis as Record<string, unknown>;
globalScope["STRUCTURE_WALL"] = "wall";
globalScope["STRUCTURE_RAMPART"] = "rampart";
globalScope["STRUCTURE_ROAD"] = "road";
globalScope["STRUCTURE_CONTAINER"] = "container";

import { describe, expect, it } from "vitest";
import { buildMinerBody } from "../src/colony/BodyBuilder.ts";
import {
  computeHaulerPlan,
  computeSourceMiningPlan,
  evaluateUpgradePlan,
  pickIdleParkStep,
  pickStableFortTarget,
  selectDamagedStructures,
} from "../src/colony/ColonyPlanner.ts";
import { Priority } from "../src/constants/priorities.ts";
import { updateMoveProgress } from "../src/movement/MoveHelper.ts";
import { TaskQueue } from "../src/tasks/TaskQueue.ts";

describe("computeSourceMiningPlan", () => {
  it("requests 1 miner per source at >= 600 cap and pre-spawns before death", () => {
    const body = buildMinerBody(700); // 9 parts -> 27t spawn + 20t travel + 15t buffer = 62t lead

    const healthy = computeSourceMiningPlan(
      [{ sourceId: "s1", workSpots: 3, travelDist: 20, assignedMiners: [{ ticksToLive: 100 }] }],
      700,
      body,
    );
    expect(healthy[0]).toEqual({
      sourceId: "s1",
      slots: 1,
      needsSpawn: false,
      hasPreSpawnOverlap: false,
    });

    const dying = computeSourceMiningPlan(
      [{ sourceId: "s1", workSpots: 3, travelDist: 20, assignedMiners: [{ ticksToLive: 50 }] }],
      700,
      body,
    );
    expect(dying[0]).toEqual({
      sourceId: "s1",
      slots: 1,
      needsSpawn: true,
      hasPreSpawnOverlap: true,
    });
  });

  it("splits low-capacity sources across available workSpots", () => {
    const smallBody = buildMinerBody(300); // 2 WORK
    const plan = computeSourceMiningPlan(
      [
        { sourceId: "narrow", workSpots: 1, travelDist: 10, assignedMiners: [] },
        { sourceId: "wide", workSpots: 3, travelDist: 10, assignedMiners: [] },
      ],
      300,
      smallBody,
    );

    expect(plan[0]?.slots).toBe(1);
    expect(plan[1]?.slots).toBe(3); // ceil(5 / 2) = 3
  });
});

describe("computeHaulerPlan", () => {
  it("sizes haulers by throughput for unlinked sources and shrinks to 1 when all linked", () => {
    const unlinked = computeHaulerPlan({
      unlinkedSourceDists: [25, 30],
      hasStorage: true,
      hasStorageLink: false,
      hasDroppedOrContainers: true,
      haulers: [],
      energyCapacity: 1200,
    });
    expect(unlinked.desired).toBeGreaterThanOrEqual(2);
    expect(unlinked.needsSpawn).toBe(true);

    const fullyLinked = computeHaulerPlan({
      unlinkedSourceDists: [],
      hasStorage: true,
      hasStorageLink: true,
      hasDroppedOrContainers: false,
      haulers: [{ ticksToLive: 1200 }],
      energyCapacity: 1200,
    });
    expect(fullyLinked.desired).toBe(1);
    expect(fullyLinked.needsSpawn).toBe(false);
  });

  it("spawns early RCL hauler when no storage exists yet", () => {
    const early = computeHaulerPlan({
      unlinkedSourceDists: [15],
      hasStorage: false,
      hasStorageLink: false,
      hasDroppedOrContainers: true,
      haulers: [],
      energyCapacity: 300,
    });
    expect(early.desired).toBe(1);
    expect(early.needsSpawn).toBe(true);
  });

  it("keeps a hauler pair running while a sell operation stages terminal energy", () => {
    const idleLinkedRoom = computeHaulerPlan({
      unlinkedSourceDists: [],
      hasStorage: true,
      hasStorageLink: true,
      hasDroppedOrContainers: false,
      haulers: [],
      energyCapacity: 1200,
    });
    expect(idleLinkedRoom.desired).toBe(1);

    const selling = computeHaulerPlan({
      unlinkedSourceDists: [],
      hasStorage: true,
      hasStorageLink: true,
      hasDroppedOrContainers: false,
      hasActiveSellEnergy: true,
      haulers: [],
      energyCapacity: 1200,
    });
    expect(selling.desired).toBe(2);
    expect(selling.needsSpawn).toBe(true);
  });
});

describe("evaluateUpgradePlan", () => {
  it("enforces RCL 8 75%-99% hysteresis with 1-WORK maintainer", () => {
    const maxTimer = 200_000;

    // Above 75% while not maintaining -> off
    const idleAt85 = evaluateUpgradePlan({
      level: 8,
      ticksToDowngrade: 170_000,
      maxTimer,
      hasStorage: true,
      storageEnergy: 200_000,
      wasMaintainingRcl8: false,
      sourceCount: 2,
    });
    expect(idleAt85).toEqual({
      desiredUpgraders: 0,
      shouldQueueTask: false,
      maintainingRcl8: false,
      useRcl8MaintainerBody: true,
    });

    // Drops below 75% -> starts maintaining
    const startAt74 = evaluateUpgradePlan({
      level: 8,
      ticksToDowngrade: 148_000,
      maxTimer,
      hasStorage: true,
      storageEnergy: 200_000,
      wasMaintainingRcl8: false,
      sourceCount: 2,
    });
    expect(startAt74.maintainingRcl8).toBe(true);
    expect(startAt74.desiredUpgraders).toBe(1);

    // At 85% while maintaining -> keeps running until 99%
    const keepAt85 = evaluateUpgradePlan({
      level: 8,
      ticksToDowngrade: 170_000,
      maxTimer,
      hasStorage: true,
      storageEnergy: 200_000,
      wasMaintainingRcl8: true,
      sourceCount: 2,
    });
    expect(keepAt85.maintainingRcl8).toBe(true);
    expect(keepAt85.desiredUpgraders).toBe(1);

    // Reaches 99% -> stops
    const stopAt99 = evaluateUpgradePlan({
      level: 8,
      ticksToDowngrade: 198_000,
      maxTimer,
      hasStorage: true,
      storageEnergy: 200_000,
      wasMaintainingRcl8: true,
      sourceCount: 2,
    });
    expect(stopAt99.maintainingRcl8).toBe(false);
    expect(stopAt99.desiredUpgraders).toBe(0);
  });

  it("scales RCL 1-7 upgraders by storage energy and keeps 10k reserve", () => {
    const lowStorage = evaluateUpgradePlan({
      level: 6,
      ticksToDowngrade: 100_000,
      maxTimer: 120_000,
      hasStorage: true,
      storageEnergy: 5_000,
      wasMaintainingRcl8: false,
      sourceCount: 2,
    });
    expect(lowStorage.desiredUpgraders).toBe(0);
    expect(lowStorage.shouldQueueTask).toBe(false);

    const richStorage = evaluateUpgradePlan({
      level: 6,
      ticksToDowngrade: 100_000,
      maxTimer: 120_000,
      hasStorage: true,
      storageEnergy: 180_000,
      wasMaintainingRcl8: false,
      sourceCount: 2,
    });
    expect(richStorage.desiredUpgraders).toBe(3);
    expect(richStorage.shouldQueueTask).toBe(true);
  });
});

describe("pickStableFortTarget", () => {
  it("keeps current target until targetHits to avoid ping-pong and returns undefined when all maxed", () => {
    const forts = [
      { id: "r1", hits: 120_000 },
      { id: "r2", hits: 100_000 },
    ];

    // No prior target -> picks weakest
    expect(pickStableFortTarget(undefined, forts, 1_000_000)?.id).toBe("r2");

    // Prior target still below cap -> keeps it even if slightly healthier
    expect(pickStableFortTarget("r1", forts, 1_000_000)?.id).toBe("r1");

    // Once all reach cap -> undefined (no fort repair or wallbuilder needed)
    expect(pickStableFortTarget("r1", forts, 100_000)).toBeUndefined();
  });
});

describe("hauler task priority", () => {
  it("prioritizes fill_tower over haul when both prefer hauler", () => {
    const queue = new TaskQueue();
    queue.upsert({
      id: "E1S1:haul:c1",
      type: "haul",
      scope: "colony",
      room: "E1S1",
      priority: Priority.HAUL_STORAGE,
      requiredCap: { carry: 1 },
      preferredRole: "hauler",
      createdAt: 100,
    });
    queue.upsert({
      id: "E1S1:fill_tower",
      type: "fill_tower",
      scope: "colony",
      room: "E1S1",
      priority: Priority.HAUL_SPAWN - 5,
      requiredCap: { carry: 1 },
      preferredRole: "hauler",
      createdAt: 100,
    });

    const best = queue.findBestTask({ role: "hauler", room: "E1S1", caps: { carry: 4 } }, 105);
    expect(best?.type).toBe("fill_tower");
  });
});

describe("updateMoveProgress", () => {
  it("holds avoid-creep mode briefly after unblocking and resets on movement or pause", () => {
    const pos = { x: 28, y: 33, roomName: "E2S34" };
    const t1 = updateMoveProgress(undefined, pos, 100, 0);
    expect(t1.shouldAvoidCreeps).toBe(false);

    // Tick 101: same tile, zero fatigue -> stuckTicks = 1 (below threshold)
    const t2 = updateMoveProgress(t1.entry, pos, 101, 0);
    expect(t2.shouldAvoidCreeps).toBe(false);
    expect(t2.entry.stuckTicks).toBe(1);

    // Tick 102: fatigued -> does not increment stuckTicks
    const fatigued = updateMoveProgress(t2.entry, pos, 102, 4);
    expect(fatigued.shouldAvoidCreeps).toBe(false);
    expect(fatigued.entry.stuckTicks).toBe(1);

    // Tick 103: same tile, fatigue 0 -> stuckTicks = 2 -> enters avoid mode
    const t3 = updateMoveProgress(fatigued.entry, pos, 103, 0);
    expect(t3.shouldAvoidCreeps).toBe(true);
    expect(t3.enteredAvoidMode).toBe(true);

    // Tick 104: stepped aside -> stuckTicks resets, but still holds avoid mode briefly (no ping-pong)
    const t4 = updateMoveProgress(t3.entry, { x: 27, y: 33, roomName: "E2S34" }, 104, 0);
    expect(t4.entry.stuckTicks).toBe(0);
    expect(t4.shouldAvoidCreeps).toBe(true);

    // Tick 108 (after hold window): moved cleanly in new room -> back to fast ignoreCreeps mode
    const t5 = updateMoveProgress(t4.entry, { x: 27, y: 34, roomName: "E2S35" }, 108, 0);
    expect(t5.shouldAvoidCreeps).toBe(false);

    // Tick 111 (gap > 1 tick after working on site): starts fresh with stuckTicks = 0
    const afterGap = updateMoveProgress(t5.entry, { x: 27, y: 34, roomName: "E2S35" }, 111, 0);
    expect(afterGap.entry.stuckTicks).toBe(0);
    expect(afterGap.shouldAvoidCreeps).toBe(false);
  });
});

describe("pickIdleParkStep", () => {
  it("steps an idle creep off spawn-adjacent roads onto open plains and avoids room borders", () => {
    const step = pickIdleParkStep(
      { x: 28, y: 34 },
      (x, y) => !(x === 28 && y === 35),
      (x, y) => (x === 28 && y === 34 ? 6 : x === 29 && y === 34 ? 2 : 0),
    );
    expect(step).toBeDefined();
    expect(step?.x).not.toBe(29); // prefers open plain (penalty 0) over road (penalty 2)

    // At x=1, border tile x=0 must never be picked even if lower penalty
    const edgeStep = pickIdleParkStep(
      { x: 1, y: 20 },
      () => true,
      (x) => (x === 0 ? 0 : x === 1 ? 2 : 2),
    );
    expect(edgeStep).toBeUndefined();
  });

  it("stays put when already on a zero-penalty plain tile", () => {
    expect(
      pickIdleParkStep(
        { x: 27, y: 33 },
        () => true,
        () => 0,
      ),
    ).toBeUndefined();
  });
});

function structure(id: string, structureType: string, hits: number, hitsMax: number): Structure {
  return { id, structureType, hits, hitsMax } as unknown as Structure;
}

function ids(structures: Structure[]): string[] {
  return structures.map((s) => s.id);
}

describe("selectDamagedStructures", () => {
  it("puts collapsing structures first, then roads, then containers, and skips forts", () => {
    const picked = selectDamagedStructures(
      [
        structure("container", STRUCTURE_CONTAINER, 170_000, 250_000), // 68% -> container tier
        structure("road-worn", STRUCTURE_ROAD, 600, 1_000), // 60% -> road tier
        structure("road-critical", STRUCTURE_ROAD, 200, 1_000), // 20% -> critical tier
        structure("wall", STRUCTURE_WALL, 100, 3_000),
        structure("rampart", STRUCTURE_RAMPART, 100, 3_000),
      ],
      new Set<string>(),
    );
    expect(ids(picked)).toEqual(["road-critical", "road-worn", "container"]);
  });

  it("prefers a worn road over a slightly damaged container", () => {
    const picked = selectDamagedStructures(
      [
        structure("container", STRUCTURE_CONTAINER, 185_000, 250_000), // 74%
        structure("road", STRUCTURE_ROAD, 600, 1_000), // 60%
      ],
      new Set<string>(),
    );
    expect(ids(picked)).toEqual(["road", "container"]);
  });

  it("caps the queue at MAX_REPAIR_TASKS, keeping the weakest targets", () => {
    const structures = Array.from({ length: 12 }, (_, i) =>
      structure(`road-${i}`, STRUCTURE_ROAD, 500 * (i + 1), 10_000),
    );
    const picked = selectDamagedStructures(structures, new Set<string>());
    expect(picked.length).toBe(8);
    expect(ids(picked)).toEqual([
      "road-0",
      "road-1",
      "road-2",
      "road-3",
      "road-4",
      "road-5",
      "road-6",
      "road-7",
    ]);
  });

  it("keeps an active repair target until it is fully restored", () => {
    const healthyRoad = structure("road", STRUCTURE_ROAD, 900, 1_000); // above the road threshold

    expect(selectDamagedStructures([healthyRoad], new Set<string>())).toEqual([]);
    expect(ids(selectDamagedStructures([healthyRoad], new Set(["road"])))).toEqual(["road"]);
    // Once the repair lands the last hit, the target is dropped again.
    expect(selectDamagedStructures([structure("road", STRUCTURE_ROAD, 1_000, 1_000)], new Set(["road"]))).toEqual([]);
  });
});
