import { calcBodyCost } from "./BodyBuilder.ts";
import { Priority } from "../constants/priorities.ts";
import { telemetry } from "../telemetry/TelemetryLogger.ts";
import type { TickRoomIntel } from "../core/RoomIntel.ts";
import type { SpawnRequest } from "../types/spawn.ts";

/** Priority floor that marks a request as emergency recovery. */
const EMERGENCY_PRIORITY = Priority.EMERGENCY;
const NON_REFILL_ROLES = new Set(["miner", "upgrader", "wallbuilder", "defender"]);

/**
 * True when at least one creep with CARRY capacity can actually step away
 * from its loop to refill spawns/extensions (excludes static miners and
 * long-running upgraders/wallbuilders/defenders).
 */
export function hasSpawnRefillCreep(creeps: readonly Creep[]): boolean {
  return creeps.some((creep) => {
    if (creep.memory.targetRoom !== undefined) {
      return false;
    }
    if ((creep.store.getCapacity(RESOURCE_ENERGY) ?? 0) === 0) {
      return false;
    }
    const role = creep.memory.role;
    return !role || !NON_REFILL_ROLES.has(role);
  });
}

/**
 * Tick-scoped queue of spawn requests.
 *
 * Pure data: the planner fills it during the planning pass and the spawn pass
 * drains it, so the whole breeding policy can be unit-tested without a Screeps
 * runtime.
 */
export class SpawnQueue {
  private readonly requests = new Map<string, SpawnRequest>();

  /** Inserts or replaces a request, keeping one slot per logical role. */
  enqueue(req: SpawnRequest): void {
    this.requests.set(req.id, req);
  }

  remove(id: string): void {
    this.requests.delete(id);
  }

  /** Requests belonging to a colony, highest priority first. */
  getForColony(colony: string): SpawnRequest[] {
    const requests = [...this.requests.values()].filter((req) => req.colony === colony);
    requests.sort((a, b) => b.priority - a.priority);
    return requests;
  }

  /**
   * Removes and returns the best request the colony can afford right now.
   *
   * A request is affordable when its body cost fits both the energy currently
   * banked and the colony's total capacity — a body that never fits the capacity
   * is skipped instead of blocking the queue forever. Higher priority wins; ties
   * are broken by spending as much of the energy bank as possible. In emergency
   * mode recovery requests move to the front and the cheapest body is preferred,
   * which returns the colony to working state with the least energy.
   */
  popNextAffordable(
    colony: string,
    energyAvailable: number,
    energyCapacity: number,
    emergency = false,
  ): SpawnRequest | undefined {
    let best: SpawnRequest | undefined;
    let bestTier = Number.NEGATIVE_INFINITY;
    let bestPriority = Number.NEGATIVE_INFINITY;
    let bestCostPreference = Number.NEGATIVE_INFINITY;

    for (const req of this.requests.values()) {
      if (req.colony !== colony) {
        continue;
      }

      const cost = calcBodyCost(req.body as BodyPartConstant[]);
      if (cost === 0 || cost > energyAvailable || cost > energyCapacity) {
        continue;
      }

      const isEmergency = req.priority >= EMERGENCY_PRIORITY;
      // Emergency mode pushes recovery requests to the front and prefers the
      // cheapest body, so a collapsed colony gets as many working creeps back
      // as its remaining energy allows.
      const tier = emergency && isEmergency ? 1 : 0;
      const costPreference = emergency ? -cost : cost;

      if (
        tier > bestTier ||
        (tier === bestTier && req.priority > bestPriority) ||
        (tier === bestTier && req.priority === bestPriority && costPreference > bestCostPreference)
      ) {
        best = req;
        bestTier = tier;
        bestPriority = req.priority;
        bestCostPreference = costPreference;
      }
    }

    if (!best) {
      return undefined;
    }

    this.requests.delete(best.id);
    return best;
  }

  /** Requests the queue currently holds, for telemetry. */
  size(): number {
    return this.requests.size;
  }
}

/** Energy banked in a colony's spawns and extensions. */
function bankEnergy(spawners: Array<StructureSpawn | StructureExtension>): number {
  let used = 0;
  let capacity = 0;

  for (const spawner of spawners) {
    used += spawner.store.getUsedCapacity(RESOURCE_ENERGY);
    capacity += spawner.store.getCapacity(RESOURCE_ENERGY);
  }

  return Math.min(used, capacity);
}

/** Total energy a colony could ever spend on one creep. */
function bankCapacity(spawners: Array<StructureSpawn | StructureExtension>): number {
  let capacity = 0;

  for (const spawner of spawners) {
    capacity += spawner.store.getCapacity(RESOURCE_ENERGY);
  }

  return capacity;
}

/**
 * Turns queued requests into creeps.
 *
 * Only spawns that are not already spawning are used, and the energy budget is
 * re-read after every spawn because extensions drain as the tick progresses.
 * New creeps get their memory seeded so the next planning pass can match them
 * to their initial task immediately. Returns the names spawned this tick.
 */
export function processColonySpawns(intel: TickRoomIntel, queue: SpawnQueue): string[] {
  const spawned: string[] = [];

  const mySpawns = intel.spawns.filter((spawn) => spawn.my);
  if (mySpawns.length === 0) {
    return spawned;
  }

  const idleSpawns = mySpawns.filter((spawn) => !spawn.spawning);
  if (idleSpawns.length === 0) {
    return spawned;
  }

  const spawners: Array<StructureSpawn | StructureExtension> = [...mySpawns, ...intel.extensions];
  const capacity = bankCapacity(spawners);

  // A colony with no refill-capable creep (hauler/worker) can only
  // rebuild itself with cheap recovery bodies, so the queue runs in emergency mode.
  const emergency = !hasSpawnRefillCreep(intel.myCreeps);

  let available = bankEnergy(spawners);

  for (const spawn of idleSpawns) {
    const request = queue.popNextAffordable(intel.room.name, available, capacity, emergency);
    if (!request) {
      break;
    }

    const body = request.body as BodyPartConstant[];
    const cost = calcBodyCost(body);
    const name = `${request.role}_${intel.room.name}_${Game.time}_${spawned.length}`;

    if (spawn.spawnCreep(body, name) !== OK) {
      // Put the request back so another tick can try it again.
      queue.enqueue(request);
      continue;
    }

    available -= cost;
    Memory.creeps[name] = {
      colony: intel.room.name,
      role: request.role,
      taskId: request.initialTaskId,
      ...request.memory,
    };
    telemetry.log("info", "spawn", intel.room.name, `spawning ${name} role=${request.role} cost=${cost}`);
    spawned.push(name);
  }

  return spawned;
}
