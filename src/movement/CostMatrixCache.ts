/**
 * Heap-cached room cost matrices for the pathfinder.
 *
 * Building a matrix reads the cached `RoomIntel` snapshot, so the result is
 * cached and only rebuilt when the room's structure count changes or the entry
 * ages past its TTL. Callers that already know the structure count (the room
 * intel snapshot does) pass it in, which keeps staleness detection free of
 * extra scans.
 */

import { roomIntel } from "../core/RoomIntel.ts";

/** Cheap cost for tiles a creep should prefer to walk on. */
const COST_ROAD = 1;
/** Cost that makes the pathfinder treat a tile as unwalkable. */
const COST_IMPASSABLE = 255;
/** Ticks after which a matrix is rebuilt even if nothing looks different. */
const DEFAULT_TTL = 25;

/**
 * Structure types a creep cannot stand on.
 *
 * Containers are deliberately walkable (haulers park on them) and ramparts are
 * walkable while they are ours or public, so neither appears here.
 */
let impassableTypes: ReadonlySet<string> | undefined;

function getImpassableStructureTypes(): ReadonlySet<string> {
  if (!impassableTypes) {
    impassableTypes = new Set([
      STRUCTURE_SPAWN,
      STRUCTURE_EXTENSION,
      STRUCTURE_POWER_SPAWN,
      STRUCTURE_WALL,
      STRUCTURE_LINK,
      STRUCTURE_STORAGE,
      STRUCTURE_TERMINAL,
      STRUCTURE_TOWER,
      STRUCTURE_LAB,
      STRUCTURE_FACTORY,
      STRUCTURE_NUKER,
      STRUCTURE_EXTRACTOR,
      STRUCTURE_OBSERVER,
      STRUCTURE_PORTAL,
      STRUCTURE_KEEPER_LAIR,
      STRUCTURE_INVADER_CORE,
    ]);
  }
  return impassableTypes;
}

/** A cached matrix plus the tick and structure count it was built from. */
interface CostMatrixEntry {
  tick: number;
  structureCount: number;
  matrix: CostMatrix;
}

/** Heap cache, one entry per visible room; wiped on script reload. */
const cache = new Map<string, CostMatrixEntry>();

/**
 * Decides whether a cached matrix must be rebuilt.
 *
 * Pure so the invalidation policy can be unit-tested: rebuild when there is no
 * entry, when the structure count moved (builds, repairs, dismantles) or when
 * the entry is at least `ttl` ticks old.
 */
export function shouldRebuildMatrix(
  cached: { tick: number; structureCount: number } | undefined,
  currentCount: number,
  currentTick: number,
  ttl = DEFAULT_TTL,
): boolean {
  if (!cached) {
    return true;
  }
  if (cached.structureCount !== currentCount) {
    return true;
  }
  return currentTick - cached.tick >= ttl;
}

/** True when a creep is not allowed to occupy the structure's tile. */
function isImpassable(structure: Structure): boolean {
  if (getImpassableStructureTypes().has(structure.structureType)) {
    return true;
  }
  if (structure.structureType === STRUCTURE_RAMPART) {
    const rampart = structure as StructureRampart;
    return !rampart.my && !rampart.isPublic;
  }
  return false;
}

/** Uses RoomIntel's single-pass structure/site lists to fill a cost matrix. */
function buildCostMatrix(room: Room): { matrix: CostMatrix; structureCount: number } {
  const matrix = new PathFinder.CostMatrix();
  const intel = roomIntel.get(room);
  const impassable = getImpassableStructureTypes();

  for (const structure of intel.structures) {
    if (isImpassable(structure)) {
      matrix.set(structure.pos.x, structure.pos.y, COST_IMPASSABLE);
    } else if (
      structure.structureType === STRUCTURE_ROAD &&
      matrix.get(structure.pos.x, structure.pos.y) !== COST_IMPASSABLE
    ) {
      matrix.set(structure.pos.x, structure.pos.y, COST_ROAD);
    }
  }

  for (const site of intel.constructionSites) {
    if (site.my && impassable.has(site.structureType)) {
      matrix.set(site.pos.x, site.pos.y, COST_IMPASSABLE);
    }
  }

  return { matrix, structureCount: intel.structureCount };
}

/**
 * Returns the cost matrix of a visible room, rebuilding it only when stale.
 */
export function getRoomCostMatrix(roomName: string, structureCount?: number): CostMatrix | undefined {
  const room = Game.rooms[roomName];
  if (!room) {
    return undefined;
  }

  const tick = Game.time;
  const cached = cache.get(roomName);
  const currentCount = structureCount ?? roomIntel.get(room).structureCount;

  if (cached && !shouldRebuildMatrix(cached, currentCount, tick)) {
    return cached.matrix;
  }

  const built = buildCostMatrix(room);
  cache.set(roomName, { tick, structureCount: built.structureCount, matrix: built.matrix });
  return built.matrix;
}

/** Drops the cached matrix of a room, forcing a rebuild on the next request. */
export function invalidateCostMatrix(roomName: string): void {
  cache.delete(roomName);
}
