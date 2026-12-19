import { acquireEnergy, nearestObject, type EnergyAcquireOptions } from "./EnergySourceHelper.ts";
import {
  DEFAULT_INNER_CAP,
  MIN_DROPPED_AMOUNT,
  STORAGE_RESERVE,
  TOWER_REFILL_THRESHOLD,
} from "../../constants/economy.ts";
import { runActiveDefender } from "../../defense/ActiveDefender.ts";
import { moveCreep } from "../../movement/MoveHelper.ts";
import type { TickRoomIntel } from "../../core/RoomIntel.ts";
import type { PackedPos, TaskDescriptor, TaskTickResult } from "../../types/task.ts";

/** Hits below which a non-fort structure is worth repairing. */
const REPAIR_RATIO = 0.8;

/**
 * Storage reserve for repair tasks on vital structures (roads and containers):
 * a broken road or container stalls the whole haul network, so those repairs may
 * drain the storage far below the default reserve.
 */
const VITAL_REPAIR_STORAGE_RESERVE = 1_000;

/** Resolves a stored structure id, or `undefined` when the object is gone. */
function resolveStructure(id?: string): Structure | undefined {
  if (!id) return undefined;
  return Game.getObjectById(id as Id<Structure>) ?? undefined;
}

/** Resolves a stored construction-site id, or `undefined` when it is gone. */
function resolveConstructionSite(id?: string): ConstructionSite | undefined {
  if (!id) return undefined;
  return Game.getObjectById(id as Id<ConstructionSite>) ?? undefined;
}

/** Turns a packed position into a usable target. */
function unpackPos(pos: PackedPos): RoomPosition {
  return new RoomPosition(pos.x, pos.y, pos.roomName);
}

/**
 * Dual-phase energy hysteresis using `creep.memory.working`:
 * returns `true` when the creep has energy and should work, or `false` when it
 * spent a tick acquiring energy.
 */
function ensureWorkingEnergy(
  creep: Creep,
  intel: TickRoomIntel,
  acquireOpts: EnergyAcquireOptions = {},
): boolean {
  const used = creep.store[RESOURCE_ENERGY];
  if (used === 0) {
    creep.memory.working = false;
  } else if (creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) {
    creep.memory.working = true;
  } else if (creep.memory.working === undefined) {
    creep.memory.working = used > 0;
  }

  if (!creep.memory.working) {
    const acquired = acquireEnergy(creep, intel, acquireOpts);
    if (!acquired && used > 0) {
      // No new energy available right now — spend what the creep already carries.
      creep.memory.working = true;
      return true;
    }
    return false;
  }
  return true;
}

/** Transfers when in range, otherwise starts walking towards the target. */
function transferOrMove(creep: Creep, target: Structure): boolean {
  if (creep.pos.isNearTo(target.pos)) {
    return creep.transfer(target, RESOURCE_ENERGY) === OK;
  }
  moveCreep(creep, target.pos, { range: 1 });
  return true;
}

/**
 * Deposits mined energy to a Link (range <= 2) or Container (range <= 2),
 * dropping the energy only when no sink is in reach. Never leaves the source tile.
 */
function depositMinedEnergy(creep: Creep, intel: TickRoomIntel): void {
  const nearLink = intel.links.find(
    (l) => creep.pos.getRangeTo(l.pos) <= 2 && l.store.getFreeCapacity(RESOURCE_ENERGY) > 0,
  );
  if (nearLink) {
    creep.transfer(nearLink, RESOURCE_ENERGY);
    return;
  }

  const nearContainer = intel.containers.find(
    (c) => creep.pos.getRangeTo(c.pos) <= 2 && c.store.getFreeCapacity(RESOURCE_ENERGY) > 0,
  );
  if (nearContainer) {
    creep.transfer(nearContainer, RESOURCE_ENERGY);
    return;
  }

  creep.drop(RESOURCE_ENERGY);
}

/** Static/semi-static source harvesting bound to `task.targetId` with same-tick transfer. */
function executeHarvest(creep: Creep, task: TaskDescriptor, intel: TickRoomIntel): TaskTickResult {
  const source = task.targetId
    ? Game.getObjectById(task.targetId as Id<Source>)
    : null;
  if (!source) return "aborted";

  if (creep.pos.isNearTo(source.pos)) {
    const sourceContainer = intel.containers.find((c) => source.pos.isNearTo(c.pos));
    if (sourceContainer && !creep.pos.isEqualTo(sourceContainer.pos)) {
      const occupied = intel.myCreeps.some(
        (other) => other.id !== creep.id && other.pos.isEqualTo(sourceContainer.pos),
      );
      if (!occupied) {
        moveCreep(creep, sourceContainer.pos, { range: 0 });
      }
    }
  }

  const capacity = creep.store.getCapacity(RESOURCE_ENERGY);
  if (capacity > 0 && creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) {
    depositMinedEnergy(creep, intel);
  }

  const code = creep.harvest(source);
  if (code === ERR_NOT_IN_RANGE) {
    moveCreep(creep, source.pos, { range: 1 });
    return "executing";
  }

  // Same-tick transfer when carrying >= half capacity or source just depleted.
  const used = creep.store[RESOURCE_ENERGY];
  if (
    used > 0 &&
    ((code === OK && capacity > 0 && used >= capacity * 0.5) || source.energy === 0)
  ) {
    depositMinedEnergy(creep, intel);
  }
  return "executing";
}

/** Withdraws from `task.targetId` (container or storageLink) and delivers to storage/spawners/towers. */
function executeHaul(creep: Creep, task: TaskDescriptor, intel: TickRoomIntel): TaskTickResult {
  if (creep.store[RESOURCE_ENERGY] > 0) {
    const explicitDest = resolveStructure(task.secondaryTargetId);
    const dest =
      explicitDest &&
      "store" in explicitDest &&
      (explicitDest as StructureStorage | StructureLink).store.getFreeCapacity(RESOURCE_ENERGY) > 0
        ? explicitDest
        : intel.room.storage?.my && intel.room.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0
          ? intel.room.storage
          : undefined;
    if (dest) {
      if (creep.pos.isNearTo(dest.pos)) {
        // Release the haul task on delivery so higher-priority fill_spawn/fill_tower run next tick.
        return creep.transfer(dest, RESOURCE_ENERGY) === OK ? "completed" : "aborted";
      }
      moveCreep(creep, dest.pos, { range: 1 });
      return "executing";
    }
    const consumer = nearestObject(
      creep.pos,
      [...intel.spawns, ...intel.extensions, ...intel.towers].filter(
        (s) => s.store.getFreeCapacity(RESOURCE_ENERGY) > 0,
      ),
    );
    if (consumer) {
      if (creep.pos.isNearTo(consumer.pos)) {
        return creep.transfer(consumer, RESOURCE_ENERGY) === OK ? "completed" : "aborted";
      }
      moveCreep(creep, consumer.pos, { range: 1 });
      return "executing";
    }
    return "completed";
  }

  const explicitTarget = resolveStructure(task.targetId) as
    | StructureContainer
    | StructureLink
    | StructureStorage
    | StructureTerminal
    | undefined;
  // A storage source carries a reserve floor: `minSourceEnergy` is the combined
  // storage + terminal energy the sell operation keeps in the room, so only the
  // energy above it may be lifted out.
  const sourceIsStorage = explicitTarget?.structureType === STRUCTURE_STORAGE;
  const minSourceEnergy = Number(task.meta?.minSourceEnergy ?? 0);
  const available =
    explicitTarget === undefined
      ? 0
      : Math.max(0, (explicitTarget.store[RESOURCE_ENERGY] ?? 0) - (sourceIsStorage ? minSourceEnergy : 0));
  const minExplicitAmount =
    explicitTarget?.structureType === STRUCTURE_LINK ||
    explicitTarget?.structureType === STRUCTURE_TERMINAL ||
    sourceIsStorage
      ? 1
      : MIN_DROPPED_AMOUNT;
  const controllerPos = intel.room.controller?.pos;
  const source =
    explicitTarget && "store" in explicitTarget && available >= minExplicitAmount
      ? explicitTarget
      : // A storage task that has reached its reserve is done: falling back to
        // containers would drain energy the operation is preserving in the room.
        sourceIsStorage
        ? undefined
        : nearestObject(
            creep.pos,
            intel.containers.filter(
              (c) =>
                c.store[RESOURCE_ENERGY] >= MIN_DROPPED_AMOUNT &&
                (!controllerPos || !c.pos.inRangeTo(controllerPos, 2)),
            ),
          );

  if (!source) return "completed";

  if (creep.pos.isNearTo(source.pos)) {
    if (sourceIsStorage) {
      const amount = Math.min(creep.store.getFreeCapacity(RESOURCE_ENERGY), available);
      return creep.withdraw(source, RESOURCE_ENERGY, amount) === OK ? "executing" : "aborted";
    }
    return creep.withdraw(source, RESOURCE_ENERGY) === OK ? "executing" : "aborted";
  }
  moveCreep(creep, source.pos, { range: 1 });
  return "executing";
}

/** Builds a construction site until it disappears. */
function executeBuild(creep: Creep, intel: TickRoomIntel, task: TaskDescriptor): TaskTickResult {
  const site = resolveConstructionSite(task.targetId) ?? nearestObject(creep.pos, intel.constructionSites);
  if (!site) return "completed";

  if (!ensureWorkingEnergy(creep, intel, { storageReserve: STORAGE_RESERVE })) {
    return "executing";
  }

  const code = creep.build(site);
  if (code === OK || code === ERR_NOT_ENOUGH_RESOURCES) {
    return "executing";
  }
  if (code === ERR_NOT_IN_RANGE) {
    moveCreep(creep, site.pos, { range: 3 });
    return "executing";
  }
  return "aborted";
}

/** Repairs a normal structure until its hits reach hitsMax (or target disappears). */
function executeRepair(creep: Creep, intel: TickRoomIntel, task: TaskDescriptor): TaskTickResult {
  const target = task.targetId
    ? resolveStructure(task.targetId)
    : intel.structures.find((s) => {
        if (s.structureType === STRUCTURE_WALL || s.structureType === STRUCTURE_RAMPART) {
          return false;
        }
        const ratio = s.structureType === STRUCTURE_ROAD ? 0.75 : REPAIR_RATIO;
        return s.hits < s.hitsMax * ratio;
      });

  if (!target || target.hits >= target.hitsMax) return "completed";

  const isVital =
    target.structureType === STRUCTURE_ROAD || target.structureType === STRUCTURE_CONTAINER;

  if (
    !ensureWorkingEnergy(creep, intel, {
      storageReserve: isVital ? VITAL_REPAIR_STORAGE_RESERVE : STORAGE_RESERVE,
    })
  ) {
    return "executing";
  }

  const code = creep.repair(target);
  if (code === OK || code === ERR_NOT_ENOUGH_RESOURCES) {
    return "executing";
  }
  if (code === ERR_NOT_IN_RANGE) {
    moveCreep(creep, target.pos, { range: 3 });
    return "executing";
  }
  return "aborted";
}

/**
 * Repairs walls/ramparts up to `task.meta.targetHits` (or specific `task.targetId`).
 */
function executeRepairFort(creep: Creep, intel: TickRoomIntel, task: TaskDescriptor): TaskTickResult {
  const targetHits = Number(task.meta?.targetHits ?? DEFAULT_INNER_CAP);
  const specific = resolveStructure(task.targetId);

  let target: Structure | undefined =
    specific && specific.hits < Math.min(targetHits, specific.hitsMax) ? specific : undefined;
  if (!target && !specific) {
    let weakest: Structure | undefined;
    for (const fort of [...intel.walls, ...intel.ramparts]) {
      if (fort.hits >= Math.min(targetHits, fort.hitsMax)) continue;
      if (!weakest || fort.hits < weakest.hits) {
        weakest = fort;
      }
    }
    target = weakest;
  }

  if (!target) return "completed";

  if (!ensureWorkingEnergy(creep, intel, { storageReserve: STORAGE_RESERVE })) {
    return "executing";
  }

  const code = creep.repair(target);
  if (code === OK || code === ERR_NOT_ENOUGH_RESOURCES) {
    return "executing";
  }
  if (code === ERR_NOT_IN_RANGE) {
    moveCreep(creep, target.pos, { range: 3 });
    return "executing";
  }
  return "aborted";
}

/** Upgrades the room controller, preferring controllerLink and respecting RCL 8 99% stop. */
function executeUpgrade(creep: Creep, intel: TickRoomIntel): TaskTickResult {
  const controller = intel.room.controller;
  if (!controller) return "completed";

  if (
    controller.level === 8 &&
    controller.ticksToDowngrade >= (CONTROLLER_DOWNGRADE[8] ?? 200_000) * 0.99
  ) {
    return "completed";
  }

  const emergency =
    controller.ticksToDowngrade < (CONTROLLER_DOWNGRADE[controller.level] ?? 20_000) * 0.5;
  if (
    !ensureWorkingEnergy(creep, intel, {
      preferControllerLink: true,
      storageReserve: emergency ? 0 : STORAGE_RESERVE,
    })
  ) {
    return "executing";
  }

  if (
    controller.sign &&
    controller.sign.text.length > 0 &&
    controller.sign.username !== creep.owner.username
  ) {
    if (creep.pos.isNearTo(controller.pos)) {
      creep.signController(controller, "");
    } else {
      moveCreep(creep, controller.pos, { range: 1 });
      return "executing";
    }
  }

  const code = creep.upgradeController(controller);
  if (code === OK || code === ERR_NOT_ENOUGH_RESOURCES) {
    return "executing";
  }
  if (code === ERR_NOT_IN_RANGE) {
    moveCreep(creep, controller.pos, { range: 3 });
    return "executing";
  }
  return "aborted";
}

/**
 * Picks up dropped energy, then delivers the load to storage (or the nearest
 * spawn/extension/tower). Stays `executing` after a pickup so the creep gets
 * dispatched again to deliver what it collected instead of dropping the task.
 */
function executePickup(creep: Creep, intel: TickRoomIntel): TaskTickResult {
  if (creep.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
    const dropped = intel.droppedEnergy.filter((r) => r.amount >= MIN_DROPPED_AMOUNT);
    const resource = nearestObject(creep.pos, dropped);
    if (resource) {
      if (creep.pos.isNearTo(resource.pos)) {
        return creep.pickup(resource) === OK ? "executing" : "aborted";
      }
      moveCreep(creep, resource.pos, { range: 1 });
      return "executing";
    }
  }

  if (creep.store[RESOURCE_ENERGY] === 0) return "completed";

  const dest =
    intel.room.storage?.my && intel.room.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0
      ? intel.room.storage
      : nearestObject(
          creep.pos,
          [...intel.spawns, ...intel.extensions, ...intel.towers].filter(
            (s) => s.store.getFreeCapacity(RESOURCE_ENERGY) > 0,
          ),
        );
  if (!dest) return "completed";

  if (creep.pos.isNearTo(dest.pos)) {
    return creep.transfer(dest, RESOURCE_ENERGY) === OK ? "completed" : "aborted";
  }
  moveCreep(creep, dest.pos, { range: 1 });
  return "executing";
}

/** Fills spawns and extensions with energy (allowed to draw storage down to 0). */
function executeFillSpawn(creep: Creep, intel: TickRoomIntel): TaskTickResult {
  const spawners = [...intel.spawns, ...intel.extensions].filter(
    (s) => s.store.getFreeCapacity(RESOURCE_ENERGY) > 0,
  );
  if (spawners.length === 0) return "completed";

  if (!ensureWorkingEnergy(creep, intel, { storageReserve: 0 })) {
    return "executing";
  }

  const target = nearestObject(creep.pos, spawners);
  if (!target) return "completed";

  return transferOrMove(creep, target) ? "executing" : "aborted";
}

/** Fills towers that need energy (allowed to draw storage down to 0). */
function executeFillTower(creep: Creep, intel: TickRoomIntel): TaskTickResult {
  const towers = intel.towers.filter(
    (t) => t.store.getFreeCapacity(RESOURCE_ENERGY) >= TOWER_REFILL_THRESHOLD,
  );
  if (towers.length === 0) return "completed";

  if (!ensureWorkingEnergy(creep, intel, { storageReserve: 0 })) {
    return "executing";
  }

  const target = nearestObject(creep.pos, towers);
  if (!target) return "completed";

  return transferOrMove(creep, target) ? "executing" : "aborted";
}

/** Dismantles a target structure. */
function executeDismantle(creep: Creep, task: TaskDescriptor): TaskTickResult {
  const target = resolveStructure(task.targetId);
  if (!target) return "completed";

  const code = creep.dismantle(target);
  if (code === OK) return "executing";
  if (code === ERR_NOT_IN_RANGE) {
    moveCreep(creep, target.pos, { range: 1 });
    return "executing";
  }
  return "aborted";
}

/** Walks the creep to a target coordinate. */
function executeMoveTo(creep: Creep, task: TaskDescriptor): TaskTickResult {
  if (!task.pos) return "aborted";
  const dest = unpackPos(task.pos);
  if (creep.pos.isEqualTo(dest)) return "completed";
  moveCreep(creep, dest, { range: 0 });
  return "executing";
}

/** Executes one tick of a data-only task descriptor. */
export function executeTask(creep: Creep, task: TaskDescriptor, intel: TickRoomIntel): TaskTickResult {
  switch (task.type) {
    case "harvest":
      return executeHarvest(creep, task, intel);
    case "pickup":
      return executePickup(creep, intel);
    case "haul":
      return executeHaul(creep, task, intel);
    case "fill_spawn":
      return executeFillSpawn(creep, intel);
    case "fill_tower":
      return executeFillTower(creep, intel);
    case "build":
      return executeBuild(creep, intel, task);
    case "repair":
      return executeRepair(creep, intel, task);
    case "repair_fort":
      return executeRepairFort(creep, intel, task);
    case "upgrade":
      return executeUpgrade(creep, intel);
    case "dismantle":
      return executeDismantle(creep, task);
    case "move_to":
      return executeMoveTo(creep, task);
    case "defend_room":
      return runActiveDefender(creep, intel);
    default:
      return "aborted";
  }
}
