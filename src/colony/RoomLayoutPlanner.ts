/**
 * Manual room layout planner.
 *
 * Imports JSON exports from https://screeps-room-planner.vercel.app/, stores them
 * as packed tile coordinates in `Memory.rooms[roomName].plan`, then turns that
 * plan into RCL-ordered construction sites. Kept free of Screeps globals at
 * module scope (see `DEFAULT_CONTROLLER_STRUCTURES`) so offline Vitest suites can
 * exercise every code path.
 */
import {
  PLAN_STRUCTURE_TYPES,
  PlanStructureType,
  RoomPlan,
  RawPlannerJson,
  RawPlannerPoint,
  RoomLayoutSyncReport,
} from "../types/plan.ts";
import { telemetry } from "../telemetry/TelemetryLogger.ts";

/** Plans only use the 1..48 interior so a wall/rampart ring can hug the border. */
const MIN_BUILD_TILE = 1;
const MAX_BUILD_TILE = 48;
/** Construction sites a room keeps active at once (Screeps throttles beyond this). */
const DEFAULT_MAX_ACTIVE_SITES = 5;
/** New sites queued per sync, so a plan import does not flood the site budget. */
const DEFAULT_MAX_NEW_PLACEMENTS = 5;
/** Default RCL before `rampart` / `constructedWall` sites are queued. */
const DEFAULT_MIN_DEFENSE_RCL = 4;
/** Neutral structures that may be removed even though they are not owned. */
const NEUTRAL_REMOVABLE = new Set<PlanStructureType>(["road", "container", "constructedWall"]);
/** Immortal room objects that must never be pruned. */
const IMMORTAL_TYPES = new Set<string>(["controller", "source", "mineral", "keeperLair"]);
/** Structures whose store must be emptied before pruning. */
const STORE_GATED = new Set<PlanStructureType>(["storage", "terminal", "factory"]);

const PLAN_TYPE_LOOKUP: ReadonlySet<string> = new Set<string>(PLAN_STRUCTURE_TYPES);

/**
 * Fast-bootstrap build order: core economy first, defense last.
 *
 * `PERIMETER_RAMPART_STEP` is a synthetic step (not a structure type): it queues
 * the ramparts that hug the wall ring right after `storage`, so a young room gets
 * its perimeter sealed long before `minDefenseRcl` would allow any defense.
 */
const PERIMETER_RAMPART_STEP = "perimeterRampart" as const;
const BUILD_SEQUENCE: readonly (PlanStructureType | typeof PERIMETER_RAMPART_STEP)[] = [
  "spawn",
  "container",
  "extension",
  "tower",
  "storage",
  PERIMETER_RAMPART_STEP,
  "link",
  "terminal",
  "road",
  "extractor",
  "lab",
  "factory",
  "observer",
  "powerSpawn",
  "nuker",
  "rampart",
  "constructedWall",
];
/** Types that must be finished before `road` is worth spending energy on. */
const CORE_BUILD_TYPES: PlanStructureType[] = ["spawn", "container", "extension"];
/** RCL at which roads queue when the plan has no storage to feed. */
const MIN_ROAD_RCL_WITHOUT_STORAGE = 3;
/** RCL at which planned roads queue, and only once that storage really exists. */
const MIN_ROAD_RCL_WITH_STORAGE = 4;
/** RCL at which ramparts adjacent to the wall ring start queueing. */
const MIN_PERIMETER_DEFENSE_RCL = 2;

function isPlanStructureType(value: string): value is PlanStructureType {
  return PLAN_TYPE_LOOKUP.has(value);
}

/** Packs a room tile into a single integer for compact memory storage. */
export function packPlanCoord(x: number, y: number): number {
  return x * 50 + y;
}

/** Inverse of `packPlanCoord`. */
export function unpackPlanCoord(packed: number): RawPlannerPoint {
  return { x: Math.floor(packed / 50), y: packed % 50 };
}

/** Tile counts for a plan, used by command output and telemetry summaries. */
export function summarizeRoomPlan(
  plan: RoomPlan,
): { total: number; byType: Partial<Record<PlanStructureType, number>> } {
  const byType: Partial<Record<PlanStructureType, number>> = {};
  let total = 0;
  for (const type of PLAN_STRUCTURE_TYPES) {
    const coords = plan.buildings[type];
    if (!coords || coords.length === 0) continue;
    byType[type] = coords.length;
    total += coords.length;
  }
  return { total, byType };
}

/**
 * Built-in RCL 0..8 structure caps mirroring Screeps `CONTROLLER_STRUCTURES`.
 * Used as the offline fallback so planners and Vitest never depend on a game
 * global being present.
 */
export const DEFAULT_CONTROLLER_STRUCTURES: Record<PlanStructureType, readonly number[]> = {
  spawn: [0, 1, 1, 1, 1, 1, 1, 2, 3],
  extension: [0, 0, 5, 10, 20, 30, 40, 50, 60],
  road: [2500, 2500, 2500, 2500, 2500, 2500, 2500, 2500, 2500],
  constructedWall: [0, 0, 2500, 2500, 2500, 2500, 2500, 2500, 2500],
  rampart: [0, 0, 2500, 2500, 2500, 2500, 2500, 2500, 2500],
  link: [0, 0, 0, 0, 0, 2, 3, 4, 6],
  storage: [0, 0, 0, 0, 1, 1, 1, 1, 1],
  tower: [0, 0, 0, 1, 1, 2, 2, 3, 6],
  observer: [0, 0, 0, 0, 0, 0, 0, 0, 1],
  powerSpawn: [0, 0, 0, 0, 0, 0, 0, 0, 1],
  extractor: [0, 0, 0, 0, 0, 0, 1, 1, 1],
  lab: [0, 0, 0, 0, 0, 0, 3, 6, 10],
  terminal: [0, 0, 0, 0, 0, 0, 1, 1, 1],
  container: [5, 5, 5, 5, 5, 5, 5, 5, 5],
  nuker: [0, 0, 0, 0, 0, 0, 0, 0, 1],
  factory: [0, 0, 0, 0, 0, 0, 0, 1, 1],
};

/** Structure cap for a type at a controller level, live global first. */
export function getStructureLimit(type: PlanStructureType, rcl: number): number {
  const liveTable = (globalThis as Record<string, unknown>).CONTROLLER_STRUCTURES as
    | Record<string, { [level: number]: number } | undefined>
    | undefined;
  const live = liveTable?.[type]?.[rcl];
  if (typeof live === "number") return live;

  const level = Math.max(0, Math.min(8, Math.floor(rcl)));
  return DEFAULT_CONTROLLER_STRUCTURES[type][level] ?? 0;
}

/**
 * Tile sharing rules for plan validation and placement.
 *
 * `constructedWall` owns its tile exclusively, `rampart` may overlay anything else,
 * and `road` may only be shared by `rampart`, `container`, or `extractor`.
 */
export function canShareTile(a: PlanStructureType, b: PlanStructureType): boolean {
  if (a === b) return false;
  if (a === "constructedWall" || b === "constructedWall") return false;
  if (a === "rampart" || b === "rampart") return true;
  if (a === "road") return b === "container" || b === "extractor";
  if (b === "road") return a === "container" || a === "extractor";
  return false;
}

/** Reads one `{ x, y }` point out of raw planner JSON, rejecting bad coordinates. */
function readPlannerPoint(type: string, point: unknown): RawPlannerPoint {
  if (typeof point !== "object" || point === null) {
    throw new Error(`planner building '${type}' contains a malformed point`);
  }
  const record = point as Record<string, unknown>;
  const { x, y } = record;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isInteger(x) || !Number.isInteger(y)) {
    throw new Error(`planner point (${String(x)}, ${String(y)}) in '${type}' must use integer coordinates`);
  }
  if (x < MIN_BUILD_TILE || x > MAX_BUILD_TILE || y < MIN_BUILD_TILE || y > MAX_BUILD_TILE) {
    throw new Error(
      `planner point (${x}, ${y}) in '${type}' is outside the buildable ${MIN_BUILD_TILE}..${MAX_BUILD_TILE} range`,
    );
  }
  return { x, y };
}

/**
 * Converts a raw planner export into a persisted `RoomPlan`.
 *
 * Coordinates are validated, deduplicated per type, checked against terrain and
 * cross-type tile conflicts, then stored as packed integers sorted ascending.
 */
export function parseRoomPlannerJson(
  raw: RawPlannerJson,
  options?: {
    updatedAt?: number;
    buildDefense?: boolean;
    minDefenseRcl?: number;
    rebuild?: boolean;
    isWallTile?: (x: number, y: number) => boolean;
  },
): RoomPlan {
  if (typeof raw.buildings !== "object" || raw.buildings === null || Array.isArray(raw.buildings)) {
    throw new Error("planner JSON must contain a 'buildings' object");
  }

  const buildings: Partial<Record<PlanStructureType, number[]>> = {};
  const occupants = new Map<number, PlanStructureType[]>();

  for (const [key, points] of Object.entries(raw.buildings)) {
    if (!isPlanStructureType(key)) {
      throw new Error(`planner JSON contains unknown structure type '${key}'`);
    }
    if (!Array.isArray(points)) {
      throw new Error(`planner building '${key}' must be an array of { x, y } points`);
    }

    const packed: number[] = [];
    const seen = new Set<number>();
    for (const point of points) {
      const { x, y } = readPlannerPoint(key, point);
      if (options?.isWallTile?.(x, y)) {
        throw new Error(`planner point (${x}, ${y}) in '${key}' sits on impassable terrain`);
      }

      const coord = packPlanCoord(x, y);
      if (seen.has(coord)) continue;
      seen.add(coord);

      const here = occupants.get(coord);
      if (here) {
        for (const other of here) {
          if (other !== key && !canShareTile(other, key)) {
            throw new Error(
              `planner point (${x}, ${y}) conflicts: '${other}' cannot share a tile with '${key}'`,
            );
          }
        }
        here.push(key);
      } else {
        occupants.set(coord, [key]);
      }
      packed.push(coord);
    }

    if (packed.length > 0) {
      packed.sort((a, b) => a - b);
      buildings[key] = packed;
    }
  }

  const plan: RoomPlan = {
    v: 1,
    buildings,
    updatedAt: options?.updatedAt ?? 0,
  };
  if (options?.buildDefense !== undefined) plan.buildDefense = options.buildDefense;
  if (options?.minDefenseRcl !== undefined) plan.minDefenseRcl = options.minDefenseRcl;
  if (options?.rebuild !== undefined) plan.rebuild = options.rebuild;
  return plan;
}

/** A single construction site requested by the layout planner. */
export interface PlannedPlacement {
  x: number;
  y: number;
  structureType: PlanStructureType;
}

/** Everything `computePlannedPlacements` needs; all inputs are plain data. */
export interface LayoutPlacementInput {
  plan: RoomPlan;
  rcl: number;
  existingStructures: readonly { x: number; y: number; structureType: string }[];
  existingSites: readonly { x: number; y: number; structureType: string }[];
  sources?: readonly { x: number; y: number }[];
  controller?: { x: number; y: number };
  mineral?: { x: number; y: number };
  blockedTiles?: readonly { x: number; y: number }[];
  isWallTile?: (x: number, y: number) => boolean;
  maxStructuresByRcl?: (type: PlanStructureType, rcl: number) => number;
  maxActiveSites?: number;
  maxNewPlacements?: number;
}

const chebyshev = (a: RawPlannerPoint, b: RawPlannerPoint): number =>
  Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

/**
 * Queues the next construction sites for a planned room.
 *
 * Pure: it never touches the game objects, so callers can unit-test ordering,
 * caps, and fast-start guards without a Screeps runtime.
 */
export function computePlannedPlacements(input: LayoutPlacementInput): PlannedPlacement[] {
  const maxActiveSites = input.maxActiveSites ?? DEFAULT_MAX_ACTIVE_SITES;
  const remainingBudget = Math.max(0, maxActiveSites - input.existingSites.length);
  if (remainingBudget === 0) return [];

  const limit = Math.min(remainingBudget, input.maxNewPlacements ?? DEFAULT_MAX_NEW_PLACEMENTS);
  const { plan, rcl } = input;
  const capOf = input.maxStructuresByRcl ?? getStructureLimit;

  // Tile occupancy across built structures, live sites, and this pass's picks.
  const occupied = new Map<number, string[]>();
  const occupy = (x: number, y: number, structureType: string): void => {
    const coord = packPlanCoord(x, y);
    const here = occupied.get(coord);
    if (here) here.push(structureType);
    else occupied.set(coord, [structureType]);
  };
  for (const structure of input.existingStructures) occupy(structure.x, structure.y, structure.structureType);
  for (const site of input.existingSites) occupy(site.x, site.y, site.structureType);

  // Built-only view, used to decide whether core economy is still unfinished.
  const builtAt = new Map<number, PlanStructureType[]>();
  const totalBuilt = new Map<PlanStructureType, number>();
  const counts = new Map<PlanStructureType, number>();
  for (const structure of input.existingStructures) {
    if (!isPlanStructureType(structure.structureType)) continue;
    totalBuilt.set(structure.structureType, (totalBuilt.get(structure.structureType) ?? 0) + 1);
    counts.set(structure.structureType, (counts.get(structure.structureType) ?? 0) + 1);
    const coord = packPlanCoord(structure.x, structure.y);
    const here = builtAt.get(coord);
    if (here) here.push(structure.structureType);
    else builtAt.set(coord, [structure.structureType]);
  }
  for (const site of input.existingSites) {
    if (!isPlanStructureType(site.structureType)) continue;
    counts.set(site.structureType, (counts.get(site.structureType) ?? 0) + 1);
  }

  const isBuilt = (type: PlanStructureType, coord: number): boolean =>
    (builtAt.get(coord) ?? []).includes(type);

  const sourceCoords = new Set<number>(
    (input.sources ?? []).map((source) => packPlanCoord(source.x, source.y)),
  );
  const blockedCoords = new Set<number>(
    (input.blockedTiles ?? []).map((tile) => packPlanCoord(tile.x, tile.y)),
  );
  const mineralCoord = input.mineral ? packPlanCoord(input.mineral.x, input.mineral.y) : undefined;

  const isUnbuildableTile = (type: PlanStructureType, coord: number): boolean => {
    if (sourceCoords.has(coord) || blockedCoords.has(coord)) return true;
    if (mineralCoord !== undefined && coord === mineralCoord && type !== "extractor") return true;
    if (input.isWallTile) {
      const { x, y } = unpackPlanCoord(coord);
      if (input.isWallTile(x, y)) return true;
    }
    return false;
  };

  /** True when a tile already holds this type, or something it cannot share with. */
  const isBlocked = (type: PlanStructureType, coord: number): boolean => {
    if (isUnbuildableTile(type, coord)) return true;
    const here = occupied.get(coord);
    if (!here) return false;
    for (const occupant of here) {
      if (occupant === type) return true;
      if (!isPlanStructureType(occupant)) return true;
      if (!canShareTile(type, occupant)) return true;
    }
    return false;
  };

  // Core economy still unfinished decides whether roads are worth paving at all.
  const corePending = CORE_BUILD_TYPES.some((type) => {
    const coords = plan.buildings[type];
    if (!coords || coords.length === 0) return false;
    const cap = capOf(type, rcl);
    if (cap <= 0 || (totalBuilt.get(type) ?? 0) >= cap) return false;
    let built = 0;
    let buildableTarget = 0;
    for (const coord of coords) {
      if (isBuilt(type, coord)) built += 1;
      if (!isUnbuildableTile(type, coord)) buildableTarget += 1;
    }
    return built < Math.min(buildableTarget, cap);
  });

  // A planned storage changes the calculus: roads behind it only pay off once
  // that storage actually exists, at RCL 4 or later.
  const hasStoragePlan = Boolean(plan.buildings.storage && plan.buildings.storage.length > 0);
  const hasBuiltStorage = input.existingStructures.some(
    (structure) => structure.structureType === "storage",
  );

  // Tiles that make a rampart part of the defensive perimeter rather than an
  // inner building cover: connected to the plan's wall ring (handles multi-tile
  // W-R-R-R-W gates), or standalone non-building ramparts in pure-rampart plans.
  const planWalls = plan.buildings.constructedWall ?? [];
  const hasWallRing = planWalls.length > 0;

  const nonDefenseBuildingCoords = new Set<number>();
  for (const type of PLAN_STRUCTURE_TYPES) {
    if (type === "rampart" || type === "constructedWall" || type === "road") continue;
    for (const coord of plan.buildings[type] ?? []) nonDefenseBuildingCoords.add(coord);
  }

  const perimeterRampartSet = new Set<number>();
  const rampartCoords = plan.buildings.rampart ?? [];
  if (!hasWallRing) {
    for (const coord of rampartCoords) {
      if (!nonDefenseBuildingCoords.has(coord)) perimeterRampartSet.add(coord);
    }
  } else {
    const standaloneRamparts = rampartCoords.filter((coord) => !nonDefenseBuildingCoords.has(coord));
    const frontier: RawPlannerPoint[] = planWalls.map(unpackPlanCoord);
    for (let head = 0; head < frontier.length; head += 1) {
      const origin = frontier[head];
      for (const candidate of standaloneRamparts) {
        if (perimeterRampartSet.has(candidate)) continue;
        const point = unpackPlanCoord(candidate);
        if (chebyshev(origin, point) <= 1) {
          perimeterRampartSet.add(candidate);
          frontier.push(point);
        }
      }
    }
  }

  const isPerimeterRampartCoord = (coord: number): boolean => perimeterRampartSet.has(coord);

  const spawnAnchor: RawPlannerPoint =
    input.existingStructures.find((structure) => structure.structureType === "spawn") ??
    (plan.buildings.spawn?.[0] === undefined ? { x: 25, y: 25 } : unpackPlanCoord(plan.buildings.spawn[0]));
  const containerAnchors: RawPlannerPoint[] =
    input.sources && input.sources.length > 0 ? [...input.sources] : input.controller ? [input.controller] : [];

  const distanceFrom = (coord: number, anchors: readonly RawPlannerPoint[]): number => {
    if (anchors.length === 0) return 0;
    const point = unpackPlanCoord(coord);
    let best = Number.POSITIVE_INFINITY;
    for (const anchor of anchors) {
      best = Math.min(best, chebyshev(point, anchor));
    }
    return best;
  };

  const orderCoords = (type: PlanStructureType, coords: readonly number[]): number[] => {
    const anchors = type === "container" ? containerAnchors : [spawnAnchor];
    return [...coords].sort(
      (a, b) => distanceFrom(a, anchors) - distanceFrom(b, anchors) || a - b,
    );
  };

  const minDefenseRcl = plan.minDefenseRcl ?? DEFAULT_MIN_DEFENSE_RCL;
  const placements: PlannedPlacement[] = [];

  /** Queues up to `cap` sites of one type, nearest the anchor first. */
  const placeType = (type: PlanStructureType, coords: readonly number[]): void => {
    const cap = capOf(type, rcl);
    if (cap <= 0) return;

    for (const coord of orderCoords(type, coords)) {
      if (placements.length >= limit) break;
      if (isBlocked(type, coord)) continue;
      if ((counts.get(type) ?? 0) >= cap) break;

      const { x, y } = unpackPlanCoord(coord);
      placements.push({ x, y, structureType: type });
      counts.set(type, (counts.get(type) ?? 0) + 1);
      occupy(x, y, type);
    }
  };

  const perimeterRampartCoords = rampartCoords.filter(isPerimeterRampartCoord);
  const innerRampartCoords = rampartCoords.filter((coord) => !isPerimeterRampartCoord(coord));

  for (const step of BUILD_SEQUENCE) {
    if (placements.length >= limit) break;

    if (step === PERIMETER_RAMPART_STEP) {
      // The wall ring is sealed from RCL 2, well before inner defense is worth it.
      if (plan.buildDefense !== false && rcl >= MIN_PERIMETER_DEFENSE_RCL) {
        placeType("rampart", perimeterRampartCoords);
      }
      continue;
    }

    const type = step;
    const coords = type === "rampart" ? innerRampartCoords : plan.buildings[type];
    if (!coords || coords.length === 0) continue;

    if (type === "road") {
      const roadsAllowed = hasStoragePlan
        ? rcl >= MIN_ROAD_RCL_WITH_STORAGE && hasBuiltStorage
        : rcl >= MIN_ROAD_RCL_WITHOUT_STORAGE && !corePending;
      if (!roadsAllowed) continue;
    }
    if ((type === "rampart" || type === "constructedWall") && (plan.buildDefense === false || rcl < minDefenseRcl)) {
      continue;
    }

    placeType(type, coords);
  }

  return placements;
}

/** A structure that may be removed during a rebuild. */
export interface PrunableStructureInput {
  id: string;
  x: number;
  y: number;
  structureType: string;
  my?: boolean;
  storeUsed?: number;
}

/** A construction site that may be removed during a rebuild. */
export interface PrunableSiteInput {
  id: string;
  x: number;
  y: number;
  structureType: string;
  my?: boolean;
}

export interface PruneInput {
  plan: RoomPlan;
  structures: readonly PrunableStructureInput[];
  sites: readonly PrunableSiteInput[];
  rcl: number;
  maxStructuresByRcl?: (type: PlanStructureType, rcl: number) => number;
}

export interface PruneResult {
  structureIds: string[];
  siteIds: string[];
  rebuildCompleted: boolean;
  spawnRelocationBlocked?: boolean;
}

/**
 * Lists the structures and sites that fall outside the plan while `rebuild` is set.
 *
 * Destructive actions stay gated: the last spawn is preserved, and storages are
 * only removed once emptied, so a rebuild never strands the colony.
 */
export function computePruneTargets(input: PruneInput): PruneResult {
  if (input.plan.rebuild !== true) {
    return { structureIds: [], siteIds: [], rebuildCompleted: false };
  }

  const planned = new Map<PlanStructureType, Set<number>>();
  for (const type of PLAN_STRUCTURE_TYPES) {
    const coords = input.plan.buildings[type];
    if (!coords || coords.length === 0) continue;
    planned.set(type, new Set(coords));
  }

  const capOf = input.maxStructuresByRcl ?? getStructureLimit;
  // A room must keep at least one spawn whenever its RCL allows spawning at all.
  const minSurvivingSpawns = Math.min(1, capOf("spawn", input.rcl));
  const totalSpawns = input.structures.filter(
    (structure) => structure.structureType === "spawn" && structure.my !== false,
  ).length;

  const structureIds: string[] = [];
  const siteIds: string[] = [];
  let pendingBlocked = false;
  let spawnCapBlocked = false;
  let storeBlocked = false;
  let survivingSpawns = totalSpawns;

  for (const structure of input.structures) {
    if (IMMORTAL_TYPES.has(structure.structureType)) continue;
    if (!isPlanStructureType(structure.structureType)) continue;

    const type = structure.structureType;
    if (planned.get(type)?.has(packPlanCoord(structure.x, structure.y))) continue;
    if (structure.my === false && !NEUTRAL_REMOVABLE.has(type)) continue;

    if (type === "spawn") {
      if (survivingSpawns - 1 < minSurvivingSpawns) {
        pendingBlocked = true;
        if (capOf("spawn", input.rcl) <= 1) {
          spawnCapBlocked = true;
        }
        continue;
      }
      survivingSpawns -= 1;
    }
    if (STORE_GATED.has(type) && (structure.storeUsed ?? 0) > 0) {
      pendingBlocked = true;
      storeBlocked = true;
      continue;
    }

    structureIds.push(structure.id);
  }

  for (const site of input.sites) {
    if (site.my === false) continue;
    if (!isPlanStructureType(site.structureType)) continue;
    if (planned.get(site.structureType)?.has(packPlanCoord(site.x, site.y))) continue;
    siteIds.push(site.id);
  }

  const spawnRelocationBlocked =
    spawnCapBlocked && !storeBlocked && structureIds.length === 0 && siteIds.length === 0;

  return {
    structureIds,
    siteIds,
    rebuildCompleted: structureIds.length === 0 && siteIds.length === 0 && !pendingBlocked,
    ...(spawnRelocationBlocked ? { spawnRelocationBlocked: true } : {}),
  };
}

/** Used capacity of a structure store, when the structure has one. */
function storeUsedOf(structure: Structure): number {
  const store = (
    structure as unknown as { store?: { getUsedCapacity?: (resource?: string) => number | null } }
  ).store;
  if (!store || typeof store.getUsedCapacity !== "function") return 0;
  return store.getUsedCapacity() ?? 0;
}

/** Owner flag for a structure; neutral walls/roads report `undefined`. */
function structureOwnerFlag(structure: Structure): boolean | undefined {
  return (structure as unknown as { my?: boolean }).my;
}

/**
 * Applies a room plan to a live room: prune first (while rebuilding), then queue
 * the next sites in fast-bootstrap order.
 */
export function syncRoomLayout(room: Room, plan: RoomPlan, tick: number): RoomLayoutSyncReport {
  const structures = room.find(FIND_STRUCTURES);
  const sites = room.find(FIND_MY_CONSTRUCTION_SITES);
  const sources = room.find(FIND_SOURCES);
  const rcl = room.controller?.level ?? 0;

  let prunedStructures = 0;
  let prunedSites = 0;
  let rebuildCompleted = false;

  let activeStructures = structures;
  let activeSites = sites;

  if (plan.rebuild === true) {
    const prune = computePruneTargets({
      plan,
      structures: structures.map((structure) => ({
        id: structure.id,
        x: structure.pos.x,
        y: structure.pos.y,
        structureType: structure.structureType,
        my: structureOwnerFlag(structure),
        storeUsed: storeUsedOf(structure),
      })),
      sites: sites.map((site) => ({
        id: site.id,
        x: site.pos.x,
        y: site.pos.y,
        structureType: site.structureType,
        my: site.my,
      })),
      rcl,
    });

    const doomedStructures = new Map<string, Structure>(
      structures.map((structure) => [structure.id as string, structure]),
    );
    const removedStructureIds = new Set<string>();
    for (const id of prune.structureIds) {
      const target = doomedStructures.get(id);
      if (!target) continue;
      if (target.destroy() === OK) {
        removedStructureIds.add(id);
        prunedStructures += 1;
      }
    }
    const doomedSites = new Map<string, ConstructionSite>(
      sites.map((site) => [site.id as string, site]),
    );
    const removedSiteIds = new Set<string>();
    for (const id of prune.siteIds) {
      const target = doomedSites.get(id);
      if (!target) continue;
      if (target.remove() === OK) {
        removedSiteIds.add(id);
        prunedSites += 1;
      }
    }

    if (prune.rebuildCompleted) {
      plan.rebuild = false;
      plan.updatedAt = tick;
      rebuildCompleted = true;
      telemetry.log("info", "economy", room.name, `layout rebuild complete at rcl ${rcl}`);
    } else if (prune.spawnRelocationBlocked) {
      plan.rebuild = false;
      plan.updatedAt = tick;
      telemetry.log(
        "warn",
        "economy",
        room.name,
        `layout rebuild stopped at rcl ${rcl}: cannot relocate sole spawn below RCL 7`,
      );
    }

    activeStructures = structures.filter((s) => !removedStructureIds.has(s.id as string));
    activeSites = sites.filter((s) => !removedSiteIds.has(s.id as string));
  }

  const terrain = typeof room.getTerrain === "function" ? room.getTerrain() : undefined;
  const wallMask = typeof TERRAIN_MASK_WALL === "number" ? TERRAIN_MASK_WALL : 1;
  const minerals =
    typeof FIND_MINERALS !== "undefined" && typeof room.find === "function"
      ? room.find(FIND_MINERALS)
      : [];

  const placements = computePlannedPlacements({
    plan,
    rcl,
    existingStructures: activeStructures.map((structure) => ({
      x: structure.pos.x,
      y: structure.pos.y,
      structureType: structure.structureType,
    })),
    existingSites: activeSites.map((site) => ({
      x: site.pos.x,
      y: site.pos.y,
      structureType: site.structureType,
    })),
    sources: sources.map((source) => ({ x: source.pos.x, y: source.pos.y })),
    controller: room.controller ? { x: room.controller.pos.x, y: room.controller.pos.y } : undefined,
    mineral: minerals[0] ? { x: minerals[0].pos.x, y: minerals[0].pos.y } : undefined,
    isWallTile: terrain ? (x, y) => terrain.get(x, y) === wallMask : undefined,
  });

  let placed = 0;
  for (const placement of placements) {
    if (room.createConstructionSite(placement.x, placement.y, placement.structureType) === OK) {
      placed += 1;
    }
  }

  return { placed, prunedStructures, prunedSites, rebuildCompleted };
}
