import type { BodyPartName } from "../types/task.ts";

/** Screeps refuses bodies longer than this many parts. */
const MAX_BODY_PARTS = 50;

/**
 * Energy each part costs when the creep is spawned.
 * Kept locally so budget arithmetic stays testable outside the Screeps sandbox.
 */
const BODY_PART_COST: Record<BodyPartName, number> = {
  move: 50,
  work: 100,
  carry: 50,
  attack: 80,
  ranged_attack: 150,
  heal: 250,
  tough: 10,
  claim: 600,
};

/** Energy needed to spawn a body. */
export function calcBodyCost(body: readonly BodyPartConstant[]): number {
  let cost = 0;
  for (const part of body) {
    cost += BODY_PART_COST[part as BodyPartName] ?? 0;
  }
  return cost;
}

interface PartSpec {
  part: BodyPartName;
  weight: number;
}

/**
 * Scales a recipe to the energy a colony can afford, respecting `MAX_BODY_PARTS`
 * and optional `maxUnits`.
 */
function allocate(
  spec: readonly PartSpec[],
  budget: number,
  maxUnits = Number.POSITIVE_INFINITY,
): BodyPartConstant[] {
  const body: BodyPartConstant[] = [];
  if (budget <= 0) return body;

  let unitCost = 0;
  let unitParts = 0;
  for (const entry of spec) {
    unitCost += entry.weight * BODY_PART_COST[entry.part];
    unitParts += entry.weight;
  }
  if (unitCost === 0 || unitParts === 0) return body;

  const units = Math.min(
    Math.floor(budget / unitCost),
    Math.floor(MAX_BODY_PARTS / unitParts),
    maxUnits,
  );

  let cost = 0;
  for (let unit = 0; unit < units; unit += 1) {
    for (const entry of spec) {
      for (let i = 0; i < entry.weight && body.length < MAX_BODY_PARTS; i += 1) {
        body.push(entry.part);
        cost += BODY_PART_COST[entry.part];
      }
    }
  }

  let filled = true;
  while (filled && body.length < MAX_BODY_PARTS && units < maxUnits) {
    filled = false;
    for (const entry of spec) {
      if (body.length >= MAX_BODY_PARTS) break;
      const partCost = BODY_PART_COST[entry.part];
      if (cost + partCost <= budget) {
        body.push(entry.part);
        cost += partCost;
        filled = true;
      }
    }
  }

  return body;
}

/**
 * Optimal source miner capped at exactly 5 WORK parts (10 energy/tick = full
 * 3000/300 source extraction), plus 1 CARRY (for Link/Container transfer) and
 * up to 3 MOVE parts for timely arrival.
 */
export function buildMinerBody(budget: number): BodyPartConstant[] {
  if (budget < 200) return [];
  if (budget >= 700) {
    return [
      "work", "work", "work", "work", "work",
      "carry",
      "move", "move", "move",
    ];
  }
  if (budget >= 650) {
    return ["work", "work", "work", "work", "work", "carry", "move", "move"];
  }
  if (budget >= 600) {
    return ["work", "work", "work", "work", "work", "carry", "move"];
  }

  // Small colony: reserve the walkable base and spend the rest on WORK.
  // Two MOVE parts pay off from 450 upward; below that one move is cheaper.
  const moveParts = budget >= 450 ? 2 : 1;
  const remaining = budget - BODY_PART_COST.carry - moveParts * BODY_PART_COST.move;
  const workParts = Math.min(4, Math.floor(remaining / BODY_PART_COST.work));

  const body: BodyPartConstant[] = [];
  for (let i = 0; i < workParts; i += 1) body.push("work");
  body.push("carry");
  for (let i = 0; i < moveParts; i += 1) body.push("move");
  return body;
}

/**
 * Moves energy between containers/links/storage and spawns:
 * 2:1 CARRY:MOVE on roads (`hasRoads=true`), 1:1 CARRY:MOVE offroad.
 * Capped at 16 CARRY parts per hauler to keep spawn times agile.
 */
export function buildHaulerBody(budget: number, hasRoads = true): BodyPartConstant[] {
  if (hasRoads) {
    if (budget >= 100 && budget < 150) {
      return ["carry", "move"];
    }
    return allocate(
      [
        { part: "carry", weight: 2 },
        { part: "move", weight: 1 },
      ],
      budget,
      8, // 16 CARRY + 8 MOVE = 1200 energy (24 parts)
    );
  }

  return allocate(
    [
      { part: "carry", weight: 1 },
      { part: "move", weight: 1 },
    ],
    budget,
    16, // 16 CARRY + 16 MOVE = 1600 energy (32 parts)
  );
}

/**
 * Expedition claimer: one CLAIM part (600 energy) plus the fewest MOVE parts
 * that still let it reach and hold a distant controller, 1..5 of them.
 */
export function buildClaimerBody(budget: number): BodyPartConstant[] {
  if (budget < 650) return [];

  const moveCount = Math.min(5, Math.max(1, Math.floor((budget - 600) / 50)));
  const body: BodyPartConstant[] = ["claim"];
  for (let i = 0; i < moveCount; i += 1) body.push("move");
  return body;
}

/** One offroad pioneer unit: 1 WORK + 1 CARRY + 2 MOVE (250 energy, 4 parts). */
const PIONEER_UNIT: readonly BodyPartConstant[] = ["work", "carry", "move", "move"];
const PIONEER_UNIT_COST = calcBodyCost(PIONEER_UNIT);

/**
 * Expedition pioneer: settles a new room, so it needs work to build and carry
 * to haul material. Built from whole 1:1:2 units only, capped at `MAX_BODY_PARTS`.
 */
export function buildPioneerBody(budget: number): BodyPartConstant[] {
  if (budget < 200) return [];
  if (budget < 250) return ["work", "carry", "move"];

  const units = Math.min(
    Math.floor(budget / PIONEER_UNIT_COST),
    Math.floor(MAX_BODY_PARTS / PIONEER_UNIT.length),
  );

  const body: BodyPartConstant[] = [];
  for (let unit = 0; unit < units; unit += 1) {
    body.push(...PIONEER_UNIT);
  }
  return body;
}

/** Expedition courier: 1:1 CARRY:MOVE up to the 50-part cap (25 CARRY = 1250 capacity). */
export function buildCourierBody(budget: number): BodyPartConstant[] {
  return allocate(
    [
      { part: "carry", weight: 1 },
      { part: "move", weight: 1 },
    ],
    budget,
  );
}

/** Generalist used to build and repair anything in the colony. */
export function buildWorkerBody(budget: number): BodyPartConstant[] {
  if (budget < 200) return [];
  return allocate(
    [
      { part: "move", weight: 1 },
      { part: "work", weight: 1 },
      { part: "carry", weight: 1 },
    ],
    budget,
  );
}

/** Work parts an RCL 1-7 upgrader ever gets. */
const MAX_UPGRADER_WORK = 15;
/** One 2 WORK + 1 CARRY + 2 MOVE unit (350 energy). */
const UPGRADER_UNIT: readonly BodyPartConstant[] = ["work", "work", "carry", "move", "move"];
const UPGRADER_UNIT_COST = calcBodyCost(UPGRADER_UNIT);
/** Single-work fallback unit for odd budgets (1 WORK + 1 CARRY + 2 MOVE). */
const UPGRADER_EXTRA_UNIT: readonly BodyPartConstant[] = ["work", "carry", "move", "move"];
const UPGRADER_EXTRA_UNIT_COST = calcBodyCost(UPGRADER_EXTRA_UNIT);

/**
 * RCL 1–7 upgrader capped at 15 WORK parts, built from 2 WORK + 1 CARRY +
 * 2 MOVE units so the carry:move ratio never degrades.
 */
export function buildUpgraderBody(budget: number): BodyPartConstant[] {
  if (budget < 200) return [];

  const body: BodyPartConstant[] = [];
  let cost = 0;
  let workCount = 0;

  while (
    workCount + 2 <= MAX_UPGRADER_WORK &&
    cost + UPGRADER_UNIT_COST <= budget &&
    body.length + UPGRADER_UNIT.length <= MAX_BODY_PARTS
  ) {
    body.push(...UPGRADER_UNIT);
    workCount += 2;
    cost += UPGRADER_UNIT_COST;
  }

  // A single extra WORK fits within 15 without needing a full unit.
  if (workCount < MAX_UPGRADER_WORK && cost + UPGRADER_EXTRA_UNIT_COST <= budget && body.length + UPGRADER_EXTRA_UNIT.length <= MAX_BODY_PARTS) {
    body.push(...UPGRADER_EXTRA_UNIT);
    workCount += 1;
    cost += UPGRADER_EXTRA_UNIT_COST;
  }

  if (body.length === 0) {
    return ["work", "carry", "move"];
  }

  // Spend leftover budget on cheap CARRY+MOVE pairs: keeps early upgraders
  // agile (max 4 CARRY) while tripling carry capacity on small budgets.
  let carryCount = body.filter((p) => p === "carry").length;
  while (
    cost + 100 <= budget &&
    body.length + 2 <= MAX_BODY_PARTS &&
    carryCount < 4
  ) {
    body.push("carry", "move");
    cost += 100;
    carryCount += 1;
  }

  return body;
}

/**
 * RCL 8 controller maintainer: always 1 WORK (1 energy/tick restores +99 net
 * ticks of downgrade timer per tick) with 2..4 CARRY and 2..3 MOVE.
 */
export function buildRcl8MaintainerBody(budget: number): BodyPartConstant[] {
  if (budget < 200) return [];
  if (budget >= 450) {
    return ["work", "carry", "carry", "carry", "carry", "move", "move", "move"];
  }
  if (budget >= 300) {
    return ["work", "carry", "carry", "move", "move"];
  }
  return ["work", "carry", "move"];
}

/** Raises walls and ramparts: work-heavy because fort hits are expensive. */
export function buildWallBuilderBody(budget: number): BodyPartConstant[] {
  return allocate(
    [
      { part: "move", weight: 3 },
      { part: "work", weight: 3 },
      { part: "carry", weight: 2 },
    ],
    budget,
  );
}

/** Minimum budget for the full tough+move+attack+ranged+heal defender unit. */
const FULL_DEFENDER_UNIT_COST = 670;

/** Attacks hostiles; uses agile 1:1 MOVE:ATTACK below 670 energy, full skirmisher above. */
export function buildDefenderBody(budget: number): BodyPartConstant[] {
  if (budget < FULL_DEFENDER_UNIT_COST) {
    return allocate(
      [
        { part: "move", weight: 1 },
        { part: "attack", weight: 1 },
      ],
      budget,
    );
  }
  return allocate(
    [
      { part: "tough", weight: 1 },
      { part: "move", weight: 2 },
      { part: "attack", weight: 2 },
      { part: "ranged_attack", weight: 1 },
      { part: "heal", weight: 1 },
    ],
    budget,
  );
}

/** Cheapest useful body, used when the colony is in emergency mode. */
export function buildEmergencyBody(budget: number): BodyPartConstant[] {
  return allocate(
    [
      { part: "move", weight: 1 },
      { part: "carry", weight: 1 },
    ],
    budget,
    1,
  );
}
