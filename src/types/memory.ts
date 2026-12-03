import type { RoomDefenseMemory, TowerPolicy } from "./defense.ts";
import type { OperationRecord } from "./operation.ts";
import type { CreepRoleTag, TaskDescriptor } from "./task.ts";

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
  }

  interface CreepMemory {
    colony?: string;
    role?: CreepRoleTag;
    taskId?: string;
    taskAssignedAt?: number;
    /** Cached task working state (e.g. "harvesting" | "delivering"). */
    working?: boolean;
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
