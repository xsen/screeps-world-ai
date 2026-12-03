import { getRoomCostMatrix } from "./CostMatrixCache.ts";
import { roomIntel } from "../core/RoomIntel.ts";

/** Ticks a computed path is reused for, trading reaction time for CPU. */
const DEFAULT_REUSE_PATH = 5;
/** Consecutive stalled ticks (with zero fatigue) before routing around creeps. */
const STUCK_TICKS_THRESHOLD = 2;
/** Keep avoiding creeps for a few ticks after unblocking to prevent road ping-pong. */
const AVOID_CREEPS_HOLD_TICKS = 3;
const COST_IMPASSABLE = 255;

export interface MoveProgressEntry {
  x: number;
  y: number;
  roomName: string;
  lastCallTick: number;
  stuckTicks: number;
  avoidUntilTick: number;
}

const moveProgress = new Map<string, MoveProgressEntry>();

/** Prunes heap progress entries for creeps that no longer exist. */
export function cleanDeadMoveProgress(aliveCreeps: ReadonlySet<string>): void {
  for (const name of moveProgress.keys()) {
    if (!aliveCreeps.has(name)) {
      moveProgress.delete(name);
    }
  }
}

/** Visible only for unit tests verifying dead-creep pruning. */
export function getTrackedMoveCount(): number {
  return moveProgress.size;
}

/**
 * Pure position-progress tracker used to detect traffic deadlocks without
 * serializing extra fields into `Memory.creeps`.
 */
export function updateMoveProgress(
  prev: MoveProgressEntry | undefined,
  pos: { x: number; y: number; roomName: string },
  tick: number,
  fatigue: number,
): { entry: MoveProgressEntry; shouldAvoidCreeps: boolean; enteredAvoidMode: boolean } {
  if (!prev || tick - prev.lastCallTick > 1) {
    const stillAvoiding = prev ? prev.avoidUntilTick > 0 && tick <= prev.avoidUntilTick : false;
    const entry: MoveProgressEntry = {
      x: pos.x,
      y: pos.y,
      roomName: pos.roomName,
      lastCallTick: tick,
      stuckTicks: 0,
      avoidUntilTick: stillAvoiding ? prev!.avoidUntilTick : 0,
    };
    return { entry, shouldAvoidCreeps: stillAvoiding, enteredAvoidMode: false };
  }

  const moved = prev.x !== pos.x || prev.y !== pos.y || prev.roomName !== pos.roomName;
  const stuckTicks = moved ? 0 : fatigue > 0 ? prev.stuckTicks : prev.stuckTicks + 1;
  const wasAvoiding = tick - 1 <= prev.avoidUntilTick && prev.avoidUntilTick > 0;
  let avoidUntilTick = prev.avoidUntilTick;

  if (stuckTicks >= STUCK_TICKS_THRESHOLD) {
    avoidUntilTick = tick + AVOID_CREEPS_HOLD_TICKS;
  } else if (moved && tick > avoidUntilTick) {
    avoidUntilTick = 0;
  }

  const shouldAvoidCreeps = tick <= avoidUntilTick && avoidUntilTick > 0;
  const enteredAvoidMode = shouldAvoidCreeps && !wasAvoiding;

  return {
    entry: {
      x: pos.x,
      y: pos.y,
      roomName: pos.roomName,
      lastCallTick: tick,
      stuckTicks,
      avoidUntilTick,
    },
    shouldAvoidCreeps,
    enteredAvoidMode,
  };
}

/**
 * Moves a creep towards a target using cached room cost matrices.
 * Automatically switches to `ignoreCreeps: false` with dynamic creep costs
 * for several ticks when stalled, preventing corridor deadlocks and ping-pong.
 */
export function moveCreep(
  creep: Creep,
  target: RoomPosition | _HasRoomPosition,
  opts?: { range?: number; reusePath?: number; ignoreCreeps?: boolean },
): CreepMoveReturnCode | ERR_NO_PATH | ERR_INVALID_TARGET | ERR_NOT_FOUND {
  const range = opts?.range ?? 0;
  const targetPos = "pos" in target ? target.pos : target;
  if (creep.pos.inRangeTo(targetPos, range)) {
    return OK;
  }

  const { entry, shouldAvoidCreeps, enteredAvoidMode } = updateMoveProgress(
    moveProgress.get(creep.name),
    creep.pos,
    Game.time,
    creep.fatigue,
  );
  moveProgress.set(creep.name, entry);

  const ignoreCreeps = opts?.ignoreCreeps ?? !shouldAvoidCreeps;
  if (!ignoreCreeps && enteredAvoidMode) {
    // Drop the stale `_move` path once on entering avoidance mode.
    delete (creep.memory as { _move?: unknown })._move;
  }

  return creep.moveTo(target, {
    range,
    reusePath: !ignoreCreeps ? AVOID_CREEPS_HOLD_TICKS : (opts?.reusePath ?? DEFAULT_REUSE_PATH),
    ignoreCreeps,
    costCallback: (roomName, costMatrix) => {
      const base = getRoomCostMatrix(roomName);
      if (!base) {
        return costMatrix;
      }
      if (ignoreCreeps) {
        return base;
      }

      const matrix = base.clone();
      const room = Game.rooms[roomName];
      if (room) {
        const intel = roomIntel.get(room);
        for (const other of [...intel.myCreeps, ...intel.hostiles]) {
          if (other.id !== creep.id) {
            matrix.set(other.pos.x, other.pos.y, COST_IMPASSABLE);
          }
        }
      }
      return matrix;
    },
  });
}
