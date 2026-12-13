/**
 * Screeps exposes `RESOURCE_ENERGY`, `OK` and `Game` as runtime globals; the vitest
 * worker does not, so they are stubbed with their real values before the modules run.
 */
const globalScope = globalThis as Record<string, unknown>;
globalScope["RESOURCE_ENERGY"] = "energy";
globalScope["OK"] = 0;
// `TelemetryLogger.log` stamps its lines with `Game.time`.
globalScope["Game"] = { time: 1234 };

import { applyBorderCosts } from "../src/defense/ActiveDefender.ts";
import { TowerController, selectCriticalRepairTarget, selectInvaderTarget } from "../src/defense/TowerController.ts";
import { packPos } from "../src/defense/PerimeterAnalyzer.ts";
import type { TickRoomIntel } from "../src/core/RoomIntel.ts";
import type { TowerPolicy } from "../src/types/defense.ts";
import { describe, expect, it } from "vitest";

const GRID = 50;
const COST_IMPASSABLE = 255;

/** Structurally compatible with the `selectInvaderTarget` constraint. */
type InvaderLike = {
  id: string;
  hits: number;
  hitsMax: number;
  pos: { getRangeTo(pos: RoomPosition): number };
  body: readonly { type: BodyPartConstant; hits: number }[];
};

function invader(
  id: string,
  hits: number,
  liveHealParts: number,
  destroyedHealParts: number,
  range: number,
): InvaderLike {
  return {
    id,
    hits,
    hitsMax: 3000,
    pos: { getRangeTo: () => range },
    body: [
      ...Array.from({ length: liveHealParts }, () => ({
        type: "heal" as BodyPartConstant,
        hits: 300,
      })),
      ...Array.from({ length: destroyedHealParts }, () => ({
        type: "heal" as BodyPartConstant,
        hits: 0,
      })),
      { type: "move" as BodyPartConstant, hits: 300 },
    ],
  };
}

/** Tower stub: records what it was asked to attack and returns a fixed code. */
function fakeTower(id: string, energy: number, log: string[], result = 0) {
  return {
    id,
    store: { energy },
    attack: (target: Creep) => {
      log.push(`${id}->${(target as unknown as InvaderLike).id}`);
      return result;
    },
    repair: (target: { id: string }) => {
      log.push(`${id}:repair->${target.id}`);
      return result;
    },
  };
}

/** Minimal snapshot: only the buckets the tower policy reads are populated. */
function fakeIntel(parts: {
  towers?: ReturnType<typeof fakeTower>[];
  invaders?: InvaderLike[];
  playerHostiles?: InvaderLike[];
  creepsByRole?: Record<string, unknown[]>;
  towerPolicy?: Partial<TowerPolicy>;
  structures?: Array<{ id: string; hits: number; hitsMax: number; structureType: string }>;
}): TickRoomIntel {
  const memory: Record<string, unknown> = {};
  if (parts.towerPolicy) {
    memory["towerPolicy"] = parts.towerPolicy;
  }

  return {
    room: { name: "20.20", memory },
    towers: parts.towers ?? [],
    invaders: parts.invaders ?? [],
    playerHostiles: parts.playerHostiles ?? [],
    creepsByRole: parts.creepsByRole ?? {},
    injuredAllies: [],
    structures: parts.structures ?? [],
  } as unknown as TickRoomIntel;
}

describe("selectInvaderTarget", () => {
  it("prefers the invader with active heal parts", () => {
    const target = selectInvaderTarget([
      invader("no-heal", 100, 0, 0, 1),
      invader("healer", 300, 2, 0, 9),
    ]);

    expect(target?.id).toBe("healer");
  });

  it("counts more active heal parts first", () => {
    const target = selectInvaderTarget([
      invader("weak-heal", 300, 1, 0, 1),
      invader("strong-heal", 400, 3, 0, 9),
    ]);

    expect(target?.id).toBe("strong-heal");
  });

  it("ignores heal parts that are themselves destroyed", () => {
    const target = selectInvaderTarget([
      invader("dead-heal", 300, 0, 3, 1),
      invader("live-heal", 300, 1, 0, 9),
    ]);

    expect(target?.id).toBe("live-heal");
  });

  it("breaks a heal tie on lower hits", () => {
    const target = selectInvaderTarget([
      invader("tough", 300, 2, 0, 1),
      invader("worn", 120, 2, 0, 9),
    ]);

    expect(target?.id).toBe("worn");
  });

  it("breaks a heal and hits tie on the shorter range", () => {
    const target = selectInvaderTarget(
      [invader("far", 300, 2, 0, 9), invader("near", 300, 2, 0, 2)],
      { name: "anchor" } as unknown as RoomPosition,
    );

    expect(target?.id).toBe("near");
  });

  it("returns undefined when there is nobody to focus on", () => {
    expect(selectInvaderTarget([])).toBeUndefined();
  });
});

describe("applyBorderCosts", () => {
  const costs = new Map<number, number>();
  const matrix = {
    set: (x: number, y: number, cost: number) => {
      costs.set(packPos(x, y), cost);
    },
  };
  applyBorderCosts(matrix, [packPos(10, 12), packPos(10, 13)]);

  it("walls the reported border tiles", () => {
    expect(costs.get(packPos(10, 12))).toBe(COST_IMPASSABLE);
    expect(costs.get(packPos(10, 13))).toBe(COST_IMPASSABLE);
  });

  it("walls every room edge tile", () => {
    for (let i = 0; i < GRID; i += 1) {
      expect(costs.get(packPos(0, i))).toBe(COST_IMPASSABLE);
      expect(costs.get(packPos(GRID - 1, i))).toBe(COST_IMPASSABLE);
      expect(costs.get(packPos(i, 0))).toBe(COST_IMPASSABLE);
      expect(costs.get(packPos(i, GRID - 1))).toBe(COST_IMPASSABLE);
    }
  });

  it("leaves interior tiles untouched", () => {
    expect(costs.has(packPos(25, 25))).toBe(false);
    expect(costs.has(packPos(1, 1))).toBe(false);
  });
});

describe("selectCriticalRepairTarget", () => {
  /** Structurally compatible with the `selectCriticalRepairTarget` constraint. */
  type StructureLike = { id: string; structureType: string; hits: number; hitsMax: number };

  it("picks the critical road or container with the lowest hit ratio", () => {
    const structures: StructureLike[] = [
      { id: "wall", structureType: "wall", hits: 10, hitsMax: 1_000 },
      { id: "rampart", structureType: "rampart", hits: 10, hitsMax: 1_000 },
      { id: "healthy-road", structureType: "road", hits: 400, hitsMax: 1_000 },
      { id: "worn-road", structureType: "road", hits: 200, hitsMax: 1_000 },
      { id: "critical-container", structureType: "container", hits: 90, hitsMax: 400 },
      { id: "critical-road", structureType: "road", hits: 50, hitsMax: 1_000 },
    ];

    expect(selectCriticalRepairTarget(structures)?.id).toBe("critical-road");
  });

  it("ignores walls, ramparts, and structures at or above 25% hits", () => {
    const structures: StructureLike[] = [
      { id: "wall", structureType: "wall", hits: 1, hitsMax: 1_000 },
      { id: "rampart", structureType: "rampart", hits: 1, hitsMax: 1_000 },
      { id: "healthy-road", structureType: "road", hits: 250, hitsMax: 1_000 },
      { id: "edge-container", structureType: "container", hits: 100, hitsMax: 400 },
    ];

    expect(selectCriticalRepairTarget(structures)).toBeUndefined();
  });

  it("returns undefined when there is nothing to protect", () => {
    expect(selectCriticalRepairTarget([])).toBeUndefined();
  });
});

describe("TowerController", () => {
  it("focus-fires every funded tower at the healer invader", () => {
    const log: string[] = [];
    const intel = fakeIntel({
      towers: [fakeTower("t1", 1000, log), fakeTower("t2", 5, log)],
      invaders: [
        invader("npc-plain", 100, 0, 0, 1),
        invader("npc-healer", 300, 2, 0, 9),
      ],
    });

    TowerController.run(intel);

    // The under-powered tower is skipped; both towers would share one target.
    expect(log).toEqual(["t1->npc-healer"]);
  });

  it("stays silent on player hostiles by default", () => {
    const log: string[] = [];
    const intel = fakeIntel({
      towers: [fakeTower("t1", 1000, log)],
      playerHostiles: [invader("raider", 300, 0, 0, 3)],
    });

    TowerController.run(intel);

    expect(log).toEqual([]);
  });

  it("stays silent on player hostiles while a defender is alive", () => {
    const log: string[] = [];
    const intel = fakeIntel({
      towers: [fakeTower("t1", 1000, log)],
      playerHostiles: [invader("raider", 300, 0, 0, 3)],
      creepsByRole: { defender: [{ id: "defender-1" }] },
      towerPolicy: { focusInvaders: true, fallbackTowerDefense: true, minHealEnergy: 200 },
    });

    TowerController.run(intel);

    expect(log).toEqual([]);
  });

  it("falls back to towers only when the fallback is enabled and no defender is alive", () => {
    const log: string[] = [];
    const intel = fakeIntel({
      towers: [fakeTower("t1", 1000, log)],
      playerHostiles: [
        invader("raider-tough", 300, 0, 0, 1),
        invader("raider-worn", 120, 0, 0, 9),
      ],
      towerPolicy: { focusInvaders: true, fallbackTowerDefense: true, minHealEnergy: 200 },
    });

    TowerController.run(intel);

    expect(log).toEqual(["t1->raider-worn"]);
  });

  it("counts the accepted shots of a burst", () => {
    const log: string[] = [];
    const target = invader("npc-healer", 300, 2, 0, 9);
    const towers = [
      fakeTower("t1", 1000, log),
      fakeTower("t2", 5, log),
      fakeTower("t3", 1000, log, 1),
    ] as unknown as StructureTower[];

    const shots = TowerController.fireBurstAt(towers, target as unknown as Creep);

    expect(shots).toBe(1);
    expect(log).toEqual(["t1->npc-healer", "t3->npc-healer"]);
  });

  it("fires a single emergency tower repair shot only when >= 700 energy and no threats exist", () => {
    const log: string[] = [];
    const road = { id: "road-crit", structureType: "road", hits: 800, hitsMax: 5000 };

    // First tower under 700 is skipped; only one funded tower fires (t2, not t3).
    TowerController.run(
      fakeIntel({
        towers: [fakeTower("t1", 600, log), fakeTower("t2", 800, log), fakeTower("t3", 1000, log)],
        structures: [road],
      }),
    );
    expect(log).toEqual(["t2:repair->road-crit"]);

    // Invaders take strict precedence over emergency repair.
    log.length = 0;
    TowerController.run(
      fakeIntel({
        towers: [fakeTower("t2", 800, log)],
        invaders: [invader("npc", 300, 1, 0, 5)],
        structures: [road],
      }),
    );
    expect(log).toEqual(["t2->npc"]);
  });
});
