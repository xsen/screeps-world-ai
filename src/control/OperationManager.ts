import { Priority } from "../constants/priorities.ts";
import type { TaskQueue } from "../tasks/TaskQueue.ts";
import type { RoomDefenseMemory } from "../types/defense.ts";
import type { OperationRecord, OperationSummary } from "../types/operation.ts";

export interface ColonyOperationDirectives {
  forceDefenderCount: number;
  overrideOuterTargetHits?: number;
  overrideInnerCap?: number;
}

/**
 * Applies strategic operations targeting `roomName` to the colony's tactical
 * TaskQueue and returns spawn/fortification overrides for ColonyPlanner.
 */
export function applyOperationsToColony(
  operations: readonly OperationRecord[],
  roomName: string,
  intel: { hostilesCount: number; defense?: RoomDefenseMemory },
  taskQueue: TaskQueue,
  tick: number,
): ColonyOperationDirectives {
  const directives: ColonyOperationDirectives = {
    forceDefenderCount: 0,
  };

  for (const op of operations) {
    if (op.room !== roomName) {
      continue;
    }

    if (op.type === "manual_task") {
      const taskId = `op:${op.id}`;
      if (op.status === "active" && op.params.task) {
        const spec = op.params.task;
        taskQueue.upsert({
          id: taskId,
          type: spec.type,
          scope: "operation",
          room: op.room,
          priority: spec.priority ?? Priority.MANUAL,
          requiredCap: spec.requiredCap ?? {},
          preferredRole: spec.roleTag,
          targetId: spec.targetId,
          pos: spec.pos,
          opId: op.id,
          createdAt: op.createdAt || tick,
        });
      } else {
        taskQueue.remove(taskId);
      }
      continue;
    }

    if (op.status !== "active") {
      continue;
    }

    if (op.type === "defend_room") {
      const needed = Math.max(1, intel.hostilesCount);
      directives.forceDefenderCount = Math.max(directives.forceDefenderCount, needed);
      if (op.params.targetHits !== undefined) {
        directives.overrideOuterTargetHits = Math.max(
          directives.overrideOuterTargetHits ?? 0,
          op.params.targetHits,
        );
      }
      if (op.params.innerCap !== undefined) {
        directives.overrideInnerCap = Math.max(
          directives.overrideInnerCap ?? 0,
          op.params.innerCap,
        );
      }
    } else if (op.type === "fortify_target") {
      if (op.params.targetHits !== undefined) {
        directives.overrideOuterTargetHits = Math.max(
          directives.overrideOuterTargetHits ?? 0,
          op.params.targetHits,
        );
      }
      if (op.params.innerCap !== undefined) {
        directives.overrideInnerCap = Math.max(
          directives.overrideInnerCap ?? 0,
          op.params.innerCap,
        );
      }
    }
  }

  return directives;
}

/** Compact summary list published to StateSnapshot for CLI and AI agents. */
export function getOperationSummaries(
  operations: Record<string, OperationRecord>,
): OperationSummary[] {
  return Object.values(operations).map((op) => ({
    id: op.id,
    type: op.type,
    room: op.room,
    status: op.status,
    createdAt: op.createdAt,
    note: op.note,
  }));
}
