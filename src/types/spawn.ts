import type { CreepRoleTag } from "./task.ts";

export interface SpawnCreepMemorySeed {
  targetRoom?: string;
  donorRoom?: string;
  waypoints?: string[];
  waypointIdx?: number;
  expandOpId?: string;
}

export interface SpawnRequest {
  id: string;
  colony: string;
  role: CreepRoleTag;
  priority: number;
  body: string[];
  initialTaskId?: string;
  /** Optional mission metadata seeded onto `Memory.creeps[name]` when spawned. */
  memory?: SpawnCreepMemorySeed;
}
