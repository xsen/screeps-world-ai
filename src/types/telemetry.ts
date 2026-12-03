import type { OperationSummary } from "./operation.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogCategory =
  | "kernel"
  | "spawn"
  | "task"
  | "economy"
  | "defense"
  | "op"
  | "command"
  | "error";

export interface LogEvent {
  tick: number;
  level: LogLevel;
  category: LogCategory;
  room: string;
  message: string;
}

export interface ErrorRecord {
  tick: number;
  room: string;
  context: string;
  message: string;
  stack: string;
}

export interface RoomStats {
  energyAvailable: number;
  energyCapacityAvailable: number;
  storageEnergy: number;
  terminalEnergy: number;
  controllerLevel: number;
  controllerProgress: number;
  controllerProgressTotal: number;
  creeps: number;
  hostiles: number;
  minOuterRampartHits: number;
  minerals: Record<string, number>;
}

export interface BotStats {
  tick: number;
  shard: string;
  gcl: {
    level: number;
    progress: number;
    progressTotal: number;
  };
  cpu: {
    used: number;
    limit: number;
    bucket: number;
  };
  rooms: Record<string, RoomStats>;
}

export interface DefenseSnapshot {
  scannedAt: number;
  intact: boolean;
  borderTileCount: number;
  outerRampartCount: number;
  innerCap: number;
  minOuterHits: number;
  minInnerHits: number;
  hostileCount: number;
  playerHostileCount: number;
  invaderCount: number;
  activeDefenderCount: number;
}

export interface RoomSnapshot {
  rcl: number;
  rclProgress: number;
  energyAvailable: number;
  energyCapacity: number;
  storageEnergy: number;
  creepCount: number;
  creepsByRole: Record<string, number>;
  spawnQueueSize: number;
  availableTasks: number;
  assignedTasks: number;
  idleCreeps: number;
  defense?: DefenseSnapshot;
  anomalies: string[];
}

export interface BotSnapshot {
  tick: number;
  shard: string;
  heapResetTick: number;
  lastAckSeq: number;
  cpu: {
    used: number;
    limit: number;
    bucket: number;
    avgUsed: number;
  };
  gcl: {
    level: number;
    progressRatio: number;
  };
  rooms: Record<string, RoomSnapshot>;
  operations: OperationSummary[];
}
