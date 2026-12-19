import { Priority } from "../constants/priorities.ts";
import type { TaskQueue } from "../tasks/TaskQueue.ts";
import type { RoomDefenseMemory } from "../types/defense.ts";
import type { OperationRecord, OperationSummary } from "../types/operation.ts";

/** Default energy buffer staged in the terminal while a sell runs. */
const DEFAULT_TERMINAL_TARGET_ENERGY = 250_000;

export interface ColonyOperationDirectives {
  forceDefenderCount: number;
  overrideOuterTargetHits?: number;
  overrideInnerCap?: number;
  /**
   * Set while a `sell_energy` operation is active for this room. The planner
   * uses it to keep the storage's sell reserve untouched and to stage energy in
   * the terminal, so haulers can feed the deals EnergyMarket places.
   */
  sellEnergy?: {
    /** Operation whose deals the terminal stock is being sold for. */
    opId: string;
    /** Combined storage + terminal energy floor that must stay in the room. */
    reserveEnergy: number;
    /** Energy still to be spent (amount + txCost) before the room is done. */
    remainingSpend: number;
    /** Energy to stage in the terminal, capped by `reserveEnergy`. */
    terminalTargetEnergy: number;
  };
  /** Set while an `expand_room` or `supply_energy` operation targets this room, so terminal energy is drained into storage. */
  drainTerminal?: boolean;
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
  let hasRoomSpecificSell = false;

  for (const op of operations) {
    // `*` is only meaningful for market operations: deals are placed per room,
    // so one wildcard operation drives the sell in every colony that has a
    // terminal. Everything else must name the room it acts on.
    if (op.room !== roomName && !(op.type === "sell_energy" && op.room === "*")) {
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
    } else if (op.type === "sell_energy") {
      // Room-specific sell_energy takes precedence over a wildcard `*` operation.
      if (op.room === "*" && hasRoomSpecificSell) {
        continue;
      }
      const progress = op.params.sellProgress?.[roomName];
      if (progress && !progress.completed) {
        const remainingSpend = Math.max(0, progress.targetSpend - progress.spentEnergy);
        if (remainingSpend > 0) {
          if (op.room === roomName) {
            hasRoomSpecificSell = true;
          }
          directives.sellEnergy = {
            opId: op.id,
            reserveEnergy: progress.reserveEnergy,
            remainingSpend,
            terminalTargetEnergy:
              op.params.terminalTargetEnergy ?? DEFAULT_TERMINAL_TARGET_ENERGY,
          };
        }
      }
    } else if (op.type === "expand_room" || op.type === "supply_energy") {
      directives.drainTerminal = true;
    }
  }

  return directives;
}

/** Compact summary list published to StateSnapshot for CLI and AI agents. */
export function getOperationSummaries(
  operations: Record<string, OperationRecord>,
): OperationSummary[] {
  return Object.values(operations).map((op) => {
    let note = op.note;
    if (op.type === "sell_energy" && op.params.sellProgress) {
      const entries = Object.values(op.params.sellProgress);
      if (entries.length > 0) {
        const sold = entries.reduce((sum, item) => sum + item.soldEnergy, 0);
        const spent = entries.reduce((sum, item) => sum + item.spentEnergy, 0);
        const target = entries.reduce((sum, item) => sum + item.targetSpend, 0);
        const credits = Math.round(entries.reduce((sum, item) => sum + item.creditsEarned, 0));
        const done = entries.filter((item) => item.completed).length;
        const summary = `rooms=${done}/${entries.length} sold=${sold} spent=${spent}/${target} credits=${credits}`;
        note = note ? `${note} | ${summary}` : summary;
      }
    }
    if (op.type === "supply_energy") {
      const summary = `delivered=${op.params.deliveredEnergy ?? 0}/${op.params.targetEnergy ?? 100_000}`;
      note = note ? `${note} | ${summary}` : summary;
    }
    return {
      id: op.id,
      type: op.type,
      room: op.room,
      status: op.status,
      createdAt: op.createdAt,
      note,
    };
  });
}
