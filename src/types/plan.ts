/**
 * Buildable Screeps structure types accepted inside a room layout plan.
 * Matches `BuildableStructureConstant` string literals so plans remain
 * runtime-independent for offline CLI parsing and Vitest suites.
 */
export const PLAN_STRUCTURE_TYPES = [
  "spawn",
  "extension",
  "road",
  "constructedWall",
  "rampart",
  "link",
  "storage",
  "tower",
  "observer",
  "powerSpawn",
  "extractor",
  "lab",
  "terminal",
  "container",
  "nuker",
  "factory",
] as const;

export type PlanStructureType = (typeof PLAN_STRUCTURE_TYPES)[number];

/** Compact persisted room layout stored in `Memory.rooms[roomName].plan`. */
export interface RoomPlan {
  /** Schema version. */
  v: 1;
  /** Packed tile coordinates (`x * 50 + y`) grouped by structure type. */
  buildings: Partial<Record<PlanStructureType, number[]>>;
  /** Whether `constructedWall` and `rampart` sites are placed automatically (default true). */
  buildDefense?: boolean;
  /** Minimum RCL before `constructedWall` and `rampart` sites are placed (default 4). */
  minDefenseRcl?: number;
  /** When true, extra structures/sites absent from `buildings` are safely pruned. */
  rebuild?: boolean;
  /** Game tick or timestamp when this plan was last written/updated. */
  updatedAt: number;
}

/** Tile coordinate emitted by screeps-room-planner JSON exports. */
export interface RawPlannerPoint {
  x: number;
  y: number;
}

/** Raw JSON schema produced by https://screeps-room-planner.vercel.app/. */
export interface RawPlannerJson {
  name?: string;
  shard?: string;
  rcl?: number;
  buildings?: Record<string, unknown>;
  roomFeatures?: unknown;
}

/** Per-sync outcome returned by `syncRoomLayout`. */
export interface RoomLayoutSyncReport {
  placed: number;
  prunedStructures: number;
  prunedSites: number;
  rebuildCompleted: boolean;
}
