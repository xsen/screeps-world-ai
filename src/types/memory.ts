import type { RoomDefenseMemory, TowerPolicy } from "./defense.ts";
import type { OperationRecord } from "./operation.ts";
import type { CreepRoleTag, TaskDescriptor } from "./task.ts";
import type { RoomPlan } from "./plan.ts";

export interface BotSettingsMemory {
  bucketReserve: number;
  snapshotInterval: number;
  statsInterval: number;
  lastAckSeq: number;
}

declare global {
  interface RoomMemory {
    defense?: RoomDefenseMemory;
    towerPolicy?: TowerPolicy;
    remotes?: string[];
    maintainingRcl8?: boolean;
    plan?: RoomPlan;
  }

  interface CreepMemory {
    colony?: string;
    role?: CreepRoleTag;
    taskId?: string;
    taskAssignedAt?: number;
    /** Cached task working state (e.g. "harvesting" | "delivering"). */
    working?: boolean;
    /** Cross-room mission target room (used by claimer, pioneer, courier). */
    targetRoom?: string;
    /** Donor colony room for cross-room expeditions. */
    donorRoom?: string;
    /** Optional ordered room waypoints (supports safe detours and portal routing). */
    waypoints?: string[];
    /** Current index in `waypoints` during multi-hop travel. */
    waypointIdx?: number;
    /** Operation id that spawned this expedition creep. */
    expandOpId?: string;
  }

  interface Memory {
    settings?: BotSettingsMemory;
    operations?: Record<string, OperationRecord>;
    manualTasks?: Record<string, TaskDescriptor>;
  }

  namespace NodeJS {
    interface Global {
      bot?: unknown;
    }
  }
}

export {};
