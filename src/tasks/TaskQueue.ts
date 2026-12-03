import { meetsCapabilities } from "./CapabilityMatcher.ts";
import type { BodyPartName, CreepRoleTag, TaskDescriptor, TaskScope } from "../types/task.ts";

/** Bonus a task gains per tick of age, saturating at this many points. */
const MAX_AGING_BONUS = 20;
/** Bonus when the creep's role tag matches the task's preferred role. */
const ROLE_MATCH_BONUS = 15;
/** Bonus for a task located in the creep's own room. */
const SAME_ROOM_BONUS = 10;
/** Penalty for a task the creep would have to leave its room to perform. */
const CROSS_ROOM_PENALTY = -15;

/** Everything the matcher knows about a creep when it picks a task. */
export interface TaskProfile {
  role?: CreepRoleTag;
  room: string;
  caps: Partial<Record<BodyPartName, number>>;
}

/** How many tasks of a room are still free and how many are held. */
export interface RoomTaskCounts {
  available: number;
  assigned: number;
}

/**
 * Tick-scoped task registry.
 *
 * Deliberately free of the Screeps API: it stores plain `TaskDescriptor` data
 * and the creep↔task bijection, so the whole matching policy is unit-testable
 * and the planner can rebuild the queue every tick without touching Memory.
 */
export class TaskQueue {
  private readonly tasks = new Map<string, TaskDescriptor>();
  private readonly taskAssignee = new Map<string, string>();
  private readonly creepTask = new Map<string, string>();
  private readonly assignedAt = new Map<string, number>();

  /** Inserts or replaces a task, keeping any existing assignment intact. */
  upsert(task: TaskDescriptor): void {
    this.tasks.set(task.id, task);
  }

  /** Drops a task and every link that pointed at it. */
  remove(taskId: string): void {
    const assignee = this.taskAssignee.get(taskId);
    if (assignee !== undefined) {
      this.creepTask.delete(assignee);
      this.taskAssignee.delete(taskId);
      this.assignedAt.delete(taskId);
    }
    this.tasks.delete(taskId);
  }

  get(taskId: string): TaskDescriptor | undefined {
    return this.tasks.get(taskId);
  }

  getAll(): TaskDescriptor[] {
    return [...this.tasks.values()];
  }

  /** Task counters for one room, used to size spawn requests and telemetry. */
  getRoomCounts(room: string): RoomTaskCounts {
    let total = 0;
    let assigned = 0;

    for (const task of this.tasks.values()) {
      if (task.room !== room) {
        continue;
      }
      total += 1;
      if (this.taskAssignee.has(task.id)) {
        assigned += 1;
      }
    }

    return { available: total - assigned, assigned };
  }

  /**
   * Links a creep to a task.
   *
   * A creep holds at most one task and a task at most one creep, so any previous
   * link on either side is dropped before the new one is recorded.
   */
  assign(taskId: string, creepName: string, tick: number): void {
    if (!this.tasks.has(taskId)) {
      return;
    }

    const previousTaskId = this.creepTask.get(creepName);
    if (previousTaskId !== undefined) {
      this.taskAssignee.delete(previousTaskId);
      this.assignedAt.delete(previousTaskId);
    }

    const previousAssignee = this.taskAssignee.get(taskId);
    if (previousAssignee !== undefined && previousAssignee !== creepName) {
      this.creepTask.delete(previousAssignee);
    }

    this.creepTask.set(creepName, taskId);
    this.taskAssignee.set(taskId, creepName);
    this.assignedAt.set(taskId, tick);
  }

  /** Frees a task while keeping the descriptor available for another creep. */
  unassign(taskId: string): void {
    const assignee = this.taskAssignee.get(taskId);
    if (assignee === undefined) {
      return;
    }

    this.creepTask.delete(assignee);
    this.taskAssignee.delete(taskId);
    this.assignedAt.delete(taskId);
  }

  getTaskForCreep(creepName: string): TaskDescriptor | undefined {
    const taskId = this.creepTask.get(creepName);
    return taskId === undefined ? undefined : this.tasks.get(taskId);
  }

  getAssignedCreep(taskId: string): string | undefined {
    return this.taskAssignee.get(taskId);
  }

  /** Tick at which a task was assigned; lets the planner honour task commitment. */
  getAssignedAt(taskId: string): number | undefined {
    return this.assignedAt.get(taskId);
  }

  /**
   * Reconciles the queue with reality.
   *
   * Tasks past their `expiresAt` are dropped, and tasks whose assignee died are
   * freed so an idle creep can pick them up again. Returns the affected ids for
   * logging.
   */
  cleanup(aliveCreeps: Set<string>, currentTick: number): { freed: string[]; expired: string[] } {
    const expired: string[] = [];
    for (const task of this.tasks.values()) {
      if (task.expiresAt !== undefined && task.expiresAt <= currentTick) {
        expired.push(task.id);
      }
    }
    for (const taskId of expired) {
      this.remove(taskId);
    }

    const freed: string[] = [];
    for (const [taskId, creepName] of this.taskAssignee) {
      if (!aliveCreeps.has(creepName)) {
        freed.push(taskId);
      }
    }
    for (const taskId of freed) {
      this.unassign(taskId);
    }

    return { freed, expired };
  }

  /**
   * Scores a task from one creep's point of view, or `null` when the creep
   * cannot take it.
   *
   * A creep missing the required parts is rejected outright, and a `strictRole`
   * task is reserved for its preferred role. Everything else is ranked by base
   * priority plus an aging bonus (starving tasks float up), a role match bonus
   * and a distance term that keeps creeps working in their own room.
   */
  scoreTask(task: TaskDescriptor, profile: TaskProfile, currentTick: number): number | null {
    if (task.scope === "colony" && task.room !== profile.room) {
      return null;
    }
    if (!meetsCapabilities(profile.caps, task.requiredCap)) {
      return null;
    }
    if (task.strictRole && task.preferredRole && task.preferredRole !== profile.role) {
      return null;
    }

    const age = currentTick - task.createdAt;
    const agingBonus = age > 0 ? Math.min(MAX_AGING_BONUS, age) : 0;
    const roleBonus = task.preferredRole === profile.role ? ROLE_MATCH_BONUS : 0;
    const distanceBonus = task.room === profile.room ? SAME_ROOM_BONUS : CROSS_ROOM_PENALTY;

    return task.priority + agingBonus + roleBonus + distanceBonus;
  }

  /** Returns the highest-scoring task still available to this creep. */
  findBestTask(profile: TaskProfile, currentTick: number): TaskDescriptor | undefined {
    let best: TaskDescriptor | undefined;
    let bestScore = Number.NEGATIVE_INFINITY;

    for (const task of this.tasks.values()) {
      if (this.taskAssignee.has(task.id)) {
        continue;
      }

      const score = this.scoreTask(task, profile, currentTick);
      if (score === null || score <= bestScore) {
        continue;
      }

      best = task;
      bestScore = score;
    }

    return best;
  }

  /**
   * Removes tasks in `room` matching `scope` whose IDs are not in `validIds`.
   * Keeps heap task memory free of stale completed/cancelled tasks.
   */
  pruneRoomScopeTasks(room: string, scope: TaskScope, validIds: ReadonlySet<string>): number {
    let removed = 0;
    for (const task of this.tasks.values()) {
      if (task.room === room && task.scope === scope && !validIds.has(task.id)) {
        this.remove(task.id);
        removed += 1;
      }
    }
    return removed;
  }
}
