import type { CreepRoleTag, TaskType, CapabilityRequirement } from "./task.ts";

export type OperationStatus = "active" | "paused" | "completed" | "cancelled";

export type OperationType =
  | "defend_room"
  | "remote_mine"
  | "fortify_target"
  | "manual_task";

export interface OperationParams {
  /** Target wall/rampart hits for fortify_target or defend_room. */
  targetHits?: number;
  /** Inner wall/rampart cap override (default 1_000_000). */
  innerCap?: number;
  /** Remote rooms for remote_mine. */
  remoteRooms?: string[];
  /** Custom task payload for manual_task operation. */
  task?: {
    type: TaskType;
    targetId?: string;
    pos?: { x: number; y: number; roomName: string };
    priority?: number;
    requiredCap?: CapabilityRequirement;
    roleTag?: CreepRoleTag;
  };
}

export interface OperationRecord {
  id: string;
  type: OperationType;
  room: string;
  status: OperationStatus;
  createdAt: number;
  updatedAt: number;
  createdBy: "player" | "agent" | "system";
  note?: string;
  params: OperationParams;
}

export interface OperationSummary {
  id: string;
  type: OperationType;
  room: string;
  status: OperationStatus;
  createdAt: number;
  note?: string;
}
