import { moveCreep } from "../../movement/MoveHelper.ts";
import { roomIntel } from "../../core/RoomIntel.ts";
import type { TickRoomIntel } from "../../core/RoomIntel.ts";

/** Dropped energy worth walking over to pick up. */
const MIN_DROPPED_AMOUNT = 50;
/** Container, tombstone or link energy worth withdrawing. */
const MIN_STORE_AMOUNT = 50;
/** Energy left in a source below which harvesting it is pointless. */
const MIN_SOURCE_AMOUNT = 1;
/** A link is treated as a source link when it stands this close to a source. */
const SOURCE_LINK_RANGE = 2;
/** A controller link sits within this range of the controller. */
const CONTROLLER_LINK_RANGE = 4;
/** Storage energy a normal task may not drain below. */
const DEFAULT_STORAGE_RESERVE = 10_000;

/**
 * Returns the object closest to a position, measured inside a single room.
 *
 * Used instead of `findClosestByPath` so choosing a target stays linear in the
 * number of candidates the room intel already collected.
 */
export function nearestObject<T extends RoomObject>(from: RoomPosition, objects: readonly T[]): T | undefined {
  let best: T | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const object of objects) {
    const distance = from.getRangeTo(object.pos);
    if (distance < bestDistance) {
      best = object;
      bestDistance = distance;
    }
  }

  return best;
}

/**
 * Picks the cheapest of a pre-measured candidate list.
 *
 * Distances are computed by the caller, so this stays a pure function that can
 * be unit-tested without the Screeps runtime. `priorityBias` subtracts from the
 * range, letting a role prefer a kind of target that is a little further away.
 */
export function selectNearestCandidate<T extends { id: string; range: number; priorityBias?: number }>(
  candidates: readonly T[],
): T | undefined {
  let best: T | undefined;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const score = candidate.range - (candidate.priorityBias ?? 0);
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }

  return best;
}

/**
 * Nearest source in a room that still contains energy.
 *
 * Resolved through the static room cache and `Game.getObjectById`, so no
 * `room.find()` call is needed to feed a starving creep.
 */
export function nearestActiveSource(from: RoomPosition, roomName: string): Source | undefined {
  const cache = roomIntel.getStatic(roomName);
  if (!cache) {
    return undefined;
  }

  let best: Source | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const sourceId of cache.sourceIds) {
    const source = Game.getObjectById(sourceId);
    if (!source || source.energy < MIN_SOURCE_AMOUNT) {
      continue;
    }

    const distance = from.getRangeTo(source.pos);
    if (distance < bestDistance) {
      best = source;
      bestDistance = distance;
    }
  }

  return best;
}

/** Positions of the room's sources, read from the static cache. */
function sourcePositions(roomName: string): RoomPosition[] {
  const cache = roomIntel.getStatic(roomName);
  if (!cache) {
    return [];
  }

  return cache.sourceIds
    .map((id) => Game.getObjectById(id))
    .filter((source): source is Source => source !== null)
    .map((source) => source.pos);
}

/**
 * Controller link of a room: the closest link that is near the controller and
 * is not a source link, so a miner's sink is never drained by an upgrader.
 */
function findControllerLink(intel: TickRoomIntel): StructureLink | undefined {
  const controller = intel.room.controller;
  if (!controller) {
    return undefined;
  }

  const sources = sourcePositions(intel.room.name);
  const storagePos = intel.room.storage?.pos;
  let best: StructureLink | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const link of intel.links) {
    if (link.store[RESOURCE_ENERGY] <= 0) {
      continue;
    }
    if (sources.some((source) => link.pos.getRangeTo(source) <= SOURCE_LINK_RANGE)) {
      continue;
    }
    if (storagePos && link.pos.getRangeTo(storagePos) <= 2) {
      continue;
    }

    const distance = link.pos.getRangeTo(controller.pos);
    if (distance <= CONTROLLER_LINK_RANGE && distance < bestDistance) {
      best = link;
      bestDistance = distance;
    }
  }

  return best;
}

/** Takes energy out of a structure, link or tombstone. */
function drawFrom(creep: Creep, target: Structure | Tombstone): boolean {
  if (creep.pos.isNearTo(target.pos)) {
    return creep.withdraw(target, RESOURCE_ENERGY) === OK;
  }

  moveCreep(creep, target.pos, { range: 1 });
  return true;
}

/** Picks up dropped energy, walking onto it when it is not adjacent. */
function pickUp(creep: Creep, resource: Resource<RESOURCE_ENERGY>): boolean {
  if (creep.pos.isNearTo(resource.pos)) {
    return creep.pickup(resource) === OK;
  }

  moveCreep(creep, resource.pos, { range: 0 });
  return true;
}

/** Last resort: harvest the nearest source that still holds energy. */
function harvestFallback(creep: Creep, from: RoomPosition): boolean {
  if (creep.getActiveBodyparts(WORK) === 0) {
    return false;
  }

  const source = nearestActiveSource(from, from.roomName);
  if (!source) {
    return false;
  }

  const code = creep.harvest(source);
  if (code === OK) {
    return true;
  }
  if (code === ERR_NOT_IN_RANGE) {
    moveCreep(creep, source.pos, { range: 1 });
    return true;
  }

  return false;
}

/** Tuning knobs for `acquireEnergy`, set by the task that needs energy. */
export interface EnergyAcquireOptions {
  /** Prefer the controller link, so an upgrader refills from the link network. */
  preferControllerLink?: boolean;
  /**
   * Storage energy that must stay behind. `0` means "drain storage freely",
   * which is what fill-spawn and emergency tasks pass.
   */
  storageReserve?: number;
  /** Set to `false` when a creep must never harvest a source itself. */
  allowHarvestFallback?: boolean;
}

/**
 * A measured energy source the creep could take from this tick.
 *
 * `kind` decides which action is legal on the target, so the nearest-object
 * choice and the action stay separate.
 */
type EnergyCandidate =
  | { id: string; range: number; priorityBias?: number; kind: "draw"; target: Structure | Tombstone }
  | { id: string; range: number; priorityBias?: number; kind: "pickup"; target: Resource<RESOURCE_ENERGY> };

/**
 * Puts a working creep into an energy-acquiring state.
 *
 * Every usable store is measured once and the closest one is taken, instead of
 * a fixed priority order, so a creep standing next to a full container does not
 * walk to the storage. Storage is only offered while it keeps the reserve the
 * caller asked for, so builders never drain the colony's bank. Falls back to
 * harvesting a source only when nothing else holds energy. Returns `true` when
 * the creep now holds energy or has issued an action that will give it energy
 * soon.
 */
export function acquireEnergy(creep: Creep, intel: TickRoomIntel, opts: EnergyAcquireOptions = {}): boolean {
  if (creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) {
    return true;
  }

  // A controller link is the cheapest possible source: it is already inside the
  // base and needs no hauler round trip.
  if (opts.preferControllerLink) {
    const link = findControllerLink(intel);
    if (link) {
      return drawFrom(creep, link);
    }
  }

  const candidates: EnergyCandidate[] = [];
  const from = creep.pos;

  const storage = intel.room.storage;
  if (storage?.my) {
    const reserve = opts.storageReserve ?? DEFAULT_STORAGE_RESERVE;
    const stored = storage.store[RESOURCE_ENERGY];
    const usable = reserve === 0 ? stored >= MIN_STORE_AMOUNT : stored > reserve;
    if (usable) {
      candidates.push({ id: storage.id, range: from.getRangeTo(storage.pos), kind: "draw", target: storage });
    }
  }

  for (const container of intel.containers) {
    if (container.store[RESOURCE_ENERGY] < MIN_STORE_AMOUNT) {
      continue;
    }
    candidates.push({
      id: container.id,
      range: from.getRangeTo(container.pos),
      kind: "draw",
      target: container,
    });
  }

  for (const tombstone of intel.tombstonesWithEnergy) {
    if (tombstone.store[RESOURCE_ENERGY] < MIN_STORE_AMOUNT) {
      continue;
    }
    candidates.push({ id: tombstone.id, range: from.getRangeTo(tombstone.pos), kind: "draw", target: tombstone });
  }

  for (const resource of intel.droppedEnergy) {
    if (resource.amount < MIN_DROPPED_AMOUNT) {
      continue;
    }
    candidates.push({ id: resource.id, range: from.getRangeTo(resource.pos), kind: "pickup", target: resource });
  }

  const chosen = selectNearestCandidate(candidates);
  if (chosen === undefined) {
    return opts.allowHarvestFallback !== false ? harvestFallback(creep, from) : false;
  }

  return chosen.kind === "pickup" ? pickUp(creep, chosen.target) : drawFrom(creep, chosen.target);
}
