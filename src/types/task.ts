export type CreepRoleTag =
  | "miner"
  | "hauler"
  | "worker"
  | "upgrader"
  | "wallbuilder"
  | "defender"
  | "claimer"
  | "pioneer"
  | "courier"
  | "scout";

export type TaskScope = "colony" | "operation" | "manual";

export type TaskType =
  | "harvest"
  | "pickup"
  | "haul"
  | "fill_spawn"
  | "fill_tower"
  | "upgrade"
  | "build"
  | "repair"
  | "repair_fort"
  | "defend_room"
  | "reserve"
  | "dismantle"
  | "move_to";

export type BodyPartName =
  | "move"
  | "work"
  | "carry"
  | "attack"
  | "ranged_attack"
  | "tough"
  | "heal"
  | "claim";

export type CapabilityRequirement = Partial<Record<BodyPartName, number>>;

export interface PackedPos {
  x: number;
  y: number;
  roomName: string;
}

export interface TaskDescriptor {
  id: string;
  type: TaskType;
  scope: TaskScope;
  room: string;
  priority: number;
  requiredCap: CapabilityRequirement;
  /** Optional specialization hint; if set, matching roleTag creeps are strongly preferred. */
  preferredRole?: CreepRoleTag;
  /** If true, only creeps with preferredRole may take this task. */
  strictRole?: boolean;
  targetId?: string;
  secondaryTargetId?: string;
  pos?: PackedPos;
  opId?: string;
  createdAt: number;
  expiresAt?: number;
  /** Number of ticks creep commits before preemption is allowed. */
  minCommitTicks?: number;
  meta?: Record<string, unknown>;
}

export type TaskTickResult = "executing" | "completed" | "aborted";
