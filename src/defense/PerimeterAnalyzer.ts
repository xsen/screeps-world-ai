/**
 * Perimeter doctrine: which tiles form the outer border of a room's fortifications
 * and whether the room's core can still be reached from its exits.
 *
 * The grid walk is pure and iterative on purpose. Recursion over 2500 cells risks
 * blowing the stack, and a pure function over plain `{ x, y }` data can be unit-tested
 * without a Screeps runtime. `scanRoomPerimeter` is the thin adapter that feeds it
 * real terrain, exits and structures, then caches the outcome in room memory.
 */
import "../types/memory.ts";
import type { PerimeterScanResult, RoomDefenseMemory } from "../types/defense.ts";
import { telemetry } from "../telemetry/TelemetryLogger.ts";

/** Rooms are always 50x50, so one packed index addresses every tile. */
const GRID_SIZE = 50;
const CELL_COUNT = GRID_SIZE * GRID_SIZE;
/** Terrain value `Terrain.get` reports for an unwalkable tile. */
const TERRAIN_WALL = 1;
/** Repair cap for inner walls and ramparts when room memory has none. */
const DEFAULT_INNER_CAP = 1_000_000;
/** Target hits for the outer rampart shell when room memory has none. */
const DEFAULT_OUTER_TARGET_HITS = 10_000_000;

/** Packs a tile coordinate into a single index: `x * 50 + y`. */
export function packPos(x: number, y: number): number {
  return x * GRID_SIZE + y;
}

/** Inverse of `packPos`. */
export function unpackPosXY(packed: number): { x: number; y: number } {
  return { x: Math.floor(packed / GRID_SIZE), y: packed % GRID_SIZE };
}

/** Everything the pure grid walk needs, pre-gathered by the caller. */
export interface PerimeterGridInput {
  /** Tiles reported by `FIND_EXIT`: the seeds of the walk. */
  exits: readonly { x: number; y: number }[];
  /** Terrain lookup, so the caller decides what counts as unwalkable. */
  isWallTerrain: (x: number, y: number) => boolean;
  /** Own ramparts, the fortifications the walk classifies. */
  ramparts: readonly { id: string; x: number; y: number }[];
  /** Natural or built walls, always treated as inner fortification. */
  walls: readonly { id: string; x: number; y: number }[];
  /** Spawn/storage/controller tiles: reaching one means the core is exposed. */
  coreAnchors: readonly { x: number; y: number }[];
}

/**
 * Walks inwards from the exits and classifies every fortification.
 *
 * A tile is a border tile when it is reachable from an exit without crossing a
 * rampart and it touches at least one rampart. The ramparts adjacent to those tiles
 * are the outer shell; everything behind them is inner fortification. The core is
 * `intact` while no anchor tile was ever reached.
 */
export function analyzePerimeterGrid(input: PerimeterGridInput): PerimeterScanResult {
  const rampartAt = new Map<number, string>();
  for (const rampart of input.ramparts) {
    rampartAt.set(packPos(rampart.x, rampart.y), rampart.id);
  }
  const wallSet = new Set<number>();
  for (const wall of input.walls) {
    wallSet.add(packPos(wall.x, wall.y));
  }

  const visited = new Uint8Array(CELL_COUNT);
  const outerRampartSet = new Set<string>();
  const queue: number[] = [];

  for (const exit of input.exits) {
    if (exit.x < 0 || exit.x >= GRID_SIZE || exit.y < 0 || exit.y >= GRID_SIZE) {
      continue;
    }
    const packed = packPos(exit.x, exit.y);
    const rampartId = rampartAt.get(packed);
    if (rampartId !== undefined) {
      // The exit is already sealed: record the rampart, do not walk past it.
      outerRampartSet.add(rampartId);
      continue;
    }
    if (wallSet.has(packed) || input.isWallTerrain(exit.x, exit.y) || visited[packed] === 1) {
      continue;
    }
    visited[packed] = 1;
    queue.push(packed);
  }

  const borderPacked: number[] = [];

  for (let head = 0; head < queue.length; head += 1) {
    const packed = queue[head];
    const { x, y } = unpackPosXY(packed);
    let isNearRampart = false;

    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        if (dx === 0 && dy === 0) {
          continue;
        }
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= GRID_SIZE || ny < 0 || ny >= GRID_SIZE) {
          continue;
        }
        const neighborPacked = packPos(nx, ny);
        const rampartId = rampartAt.get(neighborPacked);
        if (rampartId !== undefined) {
          isNearRampart = true;
          outerRampartSet.add(rampartId);
          continue;
        }
        if (
          wallSet.has(neighborPacked) ||
          visited[neighborPacked] === 1 ||
          input.isWallTerrain(nx, ny)
        ) {
          continue;
        }
        visited[neighborPacked] = 1;
        queue.push(neighborPacked);
      }
    }

    if (isNearRampart) {
      borderPacked.push(packed);
    }
  }

  const innerFortIds: string[] = [];
  for (const rampart of input.ramparts) {
    if (!outerRampartSet.has(rampart.id)) {
      innerFortIds.push(rampart.id);
    }
  }
  for (const wall of input.walls) {
    innerFortIds.push(wall.id);
  }

  const intact = !input.coreAnchors.some(
    (anchor) => visited[packPos(anchor.x, anchor.y)] === 1,
  );

  return {
    borderPacked,
    outerRampartIds: Array.from(outerRampartSet),
    innerFortIds,
    intact,
  };
}

/**
 * Scans a live room and caches the outcome as `room.memory.defense`.
 *
 * Repair tuning (`innerCap`, `outerTargetHits`) survives the rescan: whatever the
 * console or an earlier tick configured is preserved, and only the geometry is
 * recomputed.
 */
export function scanRoomPerimeter(room: Room): RoomDefenseMemory {
  const terrain = room.getTerrain();
  const isWallTerrain = (x: number, y: number) => terrain.get(x, y) === TERRAIN_WALL;

  const myStructures = room.find(FIND_MY_STRUCTURES);
  const ramparts = myStructures
    .filter((structure) => structure.structureType === STRUCTURE_RAMPART)
    .map((structure) => ({ id: structure.id, x: structure.pos.x, y: structure.pos.y }));
  const spawns = myStructures.filter(
    (structure) => structure.structureType === STRUCTURE_SPAWN,
  );
  const walls = room
    .find(FIND_STRUCTURES)
    .filter((structure) => structure.structureType === STRUCTURE_WALL)
    .map((structure) => ({ id: structure.id, x: structure.pos.x, y: structure.pos.y }));

  const coreAnchors = [
    ...spawns,
    ...(room.storage ? [room.storage] : []),
    ...(room.controller ? [room.controller] : []),
  ].map((structure) => ({ x: structure.pos.x, y: structure.pos.y }));

  const result = analyzePerimeterGrid({
    exits: room.find(FIND_EXIT),
    isWallTerrain,
    ramparts,
    walls,
    coreAnchors,
  });

  const previous = room.memory.defense;
  const defense: RoomDefenseMemory = {
    borderPacked: result.borderPacked,
    outerRampartIds: result.outerRampartIds,
    innerCap: previous?.innerCap ?? DEFAULT_INNER_CAP,
    outerTargetHits: previous?.outerTargetHits ?? DEFAULT_OUTER_TARGET_HITS,
    intact: result.intact,
    scannedAt: Game.time,
  };
  room.memory.defense = defense;

  telemetry.log(
    "info",
    "defense",
    room.name,
    `perimeter scan: border=${defense.borderPacked.length} outer=${defense.outerRampartIds.length} ` +
      `inner=${result.innerFortIds.length} intact=${defense.intact}`,
  );

  return defense;
}
