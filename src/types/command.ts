import type { OperationParams, OperationStatus, OperationType } from "./operation.ts";
import type { TaskDescriptor } from "./task.ts";
import type { RoomPlan } from "./plan.ts";

export type CommandAction =
  | {
      kind: "op.add";
      id?: string;
      type: OperationType;
      room: string;
      createdBy?: "player" | "agent";
      note?: string;
      params?: OperationParams;
    }
  | { kind: "op.status"; id: string; status: OperationStatus }
  | { kind: "op.update"; id: string; params: Partial<OperationParams> }
  | { kind: "task.add"; task: Omit<TaskDescriptor, "createdAt"> }
  | { kind: "task.cancel"; id: string }
  | { kind: "defense.scan"; room: string }
  | {
      kind: "defense.config";
      room: string;
      innerCap?: number;
      outerTargetHits?: number;
      fallbackTowerDefense?: boolean;
      focusInvaders?: boolean;
    }
  | {
      kind: "config.set";
      key: "bucketReserve" | "snapshotInterval" | "statsInterval";
      value: number;
    }
  | {
      kind: "plan.set";
      room: string;
      plan: RoomPlan;
    }
  | {
      kind: "plan.config";
      room: string;
      rebuild?: boolean;
      buildDefense?: boolean;
      minDefenseRcl?: number;
    }
  | {
      kind: "plan.clear";
      room: string;
    };

export interface CommandEnvelope {
  seq: number;
  issuedAt: number;
  source: "cli" | "agent" | "console";
  action: CommandAction;
}

export interface CommandBatch {
  commands: CommandEnvelope[];
}
