/**
 * Active defenders: the cheap first line of the defense doctrine.
 *
 * A defender walks to the closest hostile it can reach and attacks it directly,
 * which removes hits for a fraction of the cost a tower spends. The moment an
 * attack lands, the towers are focused on the same creep so the kill is finished
 * instead of being re-walked tick after tick.
 */
import "../types/memory.ts";
import type { TickRoomIntel } from "../core/RoomIntel.ts";
import { TowerController } from "./TowerController.ts";
import { unpackPosXY } from "./PerimeterAnalyzer.ts";

/** Cost that makes the pathfinder treat a tile as unwalkable. */
const COST_IMPASSABLE = 255;
/** Rooms are always 50x50. */
const GRID_SIZE = 50;
const LAST_INDEX = GRID_SIZE - 1;

/**
 * Hard-walls the border tiles and the room edges.
 *
 * Border tiles are the outside face of the rampart shell: a defender that steps
 * onto one is outside its own fortifications, so the pathfinder is told to route
 * around them instead. The edge tiles are walled because a creep standing on one
 * is already leaking into the neighbouring room.
 */
export function applyBorderCosts(
  matrix: { set(x: number, y: number, cost: number): void },
  borderPacked: readonly number[],
): void {
  for (const packed of borderPacked) {
    const { x, y } = unpackPosXY(packed);
    matrix.set(x, y, COST_IMPASSABLE);
  }

  for (let i = 0; i < GRID_SIZE; i += 1) {
    matrix.set(0, i, COST_IMPASSABLE);
    matrix.set(LAST_INDEX, i, COST_IMPASSABLE);
    matrix.set(i, 0, COST_IMPASSABLE);
    matrix.set(i, LAST_INDEX, COST_IMPASSABLE);
  }
}

/** True when a defender may stand on the structure's tile. */
function isWalkableStructure(structure: Structure): boolean {
  if (structure.structureType === STRUCTURE_ROAD || structure.structureType === STRUCTURE_CONTAINER) {
    return true;
  }
  if (structure.structureType !== STRUCTURE_RAMPART) {
    return false;
  }
  // Own ramparts are walkable: that is where a defender stands to shoot through
  // the shell. Public or hostile ones belong to somebody else's fortification.
  const rampart = structure as StructureRampart;
  return rampart.my;
}

/** Picks the adjacent hostile with the fewest hits: the one closest to dying. */
function selectAdjacentTarget(
  creep: Creep,
  targets: readonly Creep[],
): Creep | undefined {
  let best: Creep | undefined;

  for (const target of targets) {
    if (!creep.pos.isNearTo(target.pos)) {
      continue;
    }
    if (best === undefined || target.hits < best.hits) {
      best = target;
    }
  }

  return best;
}

/** Per-tick combat CostMatrix cache so multiple defenders share one build. */
const defenderMatrixCache = new Map<string, { tick: number; matrix: CostMatrix }>();

function getDefenderMatrix(intel: TickRoomIntel): CostMatrix {
  const tick = Game.time;
  const cached = defenderMatrixCache.get(intel.room.name);
  if (cached && cached.tick === tick) {
    return cached.matrix;
  }

  const matrix = new PathFinder.CostMatrix();
  for (const structure of intel.structures) {
    if (!isWalkableStructure(structure)) {
      matrix.set(structure.pos.x, structure.pos.y, COST_IMPASSABLE);
    }
  }
  applyBorderCosts(matrix, intel.room.memory.defense?.borderPacked ?? []);
  defenderMatrixCache.set(intel.room.name, { tick, matrix });
  return matrix;
}

/**
 * Advances one defender against the room's threats.
 *
 * Returns `"completed"` when the room holds nothing to defend against, which lets
 * the task planner retire the defender instead of paying for it every tick.
 */
export function runActiveDefender(
  creep: Creep,
  intel: TickRoomIntel,
): "executing" | "completed" {
  const targets =
    intel.playerHostiles.length > 0 ? intel.playerHostiles : intel.invaders;
  if (targets.length === 0) {
    return "completed";
  }

  let didMeleeAttack = false;
  const adjacentTarget = selectAdjacentTarget(creep, targets);
  if (adjacentTarget) {
    const result = creep.attack(adjacentTarget);
    if (result === OK) {
      didMeleeAttack = true;
      TowerController.fireBurstAt(intel.towers, adjacentTarget);
    }
  } else {
    const goals = targets.map((hostile) => ({ pos: hostile.pos, range: 1 }));
    const search = PathFinder.search(creep.pos, goals, {
      maxRooms: 1,
      roomCallback: (roomName: string): CostMatrix | boolean => {
        if (roomName !== intel.room.name) {
          return true;
        }
        return getDefenderMatrix(intel);
      },
    });

    if (search.path.length > 0) {
      creep.move(creep.pos.getDirectionTo(search.path[0]));
    }
  }

  // Ranged attack can fire in parallel with movement/melee without conflict.
  if (creep.getActiveBodyparts(RANGED_ATTACK) > 0) {
    const rangedTarget = targets.find((t) => creep.pos.inRangeTo(t.pos, 3));
    if (rangedTarget) {
      creep.rangedAttack(rangedTarget);
    }
  }

  // Self-heal only when not overriding melee attack in the same tick.
  if (!didMeleeAttack && creep.hits < creep.hitsMax && creep.getActiveBodyparts(HEAL) > 0) {
    creep.heal(creep);
  }

  return "executing";
}
