import type { CreepRoleTag, TaskType, CapabilityRequirement } from "./task.ts";

export type OperationStatus = "active" | "paused" | "completed" | "cancelled";

export type OperationType =
  | "defend_room"
  | "remote_mine"
  | "fortify_target"
  | "manual_task"
  | "sell_energy"
  | "expand_room"
  | "supply_energy";

export interface RoomSellProgress {
  /** Initial storage + terminal energy captured when room selling begins. */
  startTotal: number;
  /** Target cumulative energy spend (amount + txCost) for this room. */
  targetSpend: number;
  /** Cumulative energy spent so far via market deals (amount + txCost). */
  spentEnergy: number;
  /** Net energy sold via market deals (excluding txCost). */
  soldEnergy: number;
  /** Cumulative credits earned for this room. */
  creditsEarned: number;
  /** Combined storage + terminal energy floor preserved in the room. */
  reserveEnergy: number;
  completed: boolean;
}

export interface OperationParams {
  /** Target wall/rampart hits for fortify_target or defend_room. */
  targetHits?: number;
  /** Inner wall/rampart cap override (default 1_000_000). */
  innerCap?: number;
  /** Remote rooms for remote_mine. */
  remoteRooms?: string[];
  /** Share of initial (storage + terminal) energy to sell/spend (default 0.8). */
  sellRatio?: number;
  /** Minimum effective credits per total energy spent (including txCost). */
  minEffectivePrice?: number;
  /** Target energy buffer staged in terminal while selling (default 250_000). */
  terminalTargetEnergy?: number;
  /** Minimum energy staged in terminal before firing a deal while bulk remains (default 10_000). */
  minTerminalEnergy?: number;
  /** Per-room energy liquidation progress persisted on the operation. */
  sellProgress?: Record<string, RoomSellProgress>;
  /** Donor colony room supplying claimers/pioneers/energy for `expand_room`. */
  donorRoom?: string;
  /** Target RCL at which `expand_room` completes (default 8). */
  targetRcl?: number;
  /** Desired concurrent pioneer creeps sent by donor before the colony matures (default 2). */
  pioneerCount?: number;
  /** Desired concurrent energy couriers sent by donor while target storage < 150k (default 1). */
  courierCount?: number;
  /** Ordered intermediate rooms to traverse before reaching `op.room` (portal-ready). */
  waypoints?: string[];
  /** Future target shard identifier for portal transfers (reserved). */
  targetShard?: string;
  /** Target storage or cumulative energy goal for `supply_energy` (default 100_000). */
  targetEnergy?: number;
  /** Minimum donor storage energy preserved when supplying energy (default 100_000). */
  minDonorStorage?: number;
  /** Cumulative energy delivered by couriers/terminal bridge in `supply_energy`. */
  deliveredEnergy?: number;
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
