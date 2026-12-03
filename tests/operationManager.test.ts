import { describe, expect, it } from "vitest";
import { Priority } from "../src/constants/priorities.ts";
import {
  applyOperationsToColony,
  getOperationSummaries,
} from "../src/control/OperationManager.ts";
import { TaskQueue } from "../src/tasks/TaskQueue.ts";
import type { OperationRecord } from "../src/types/operation.ts";

function makeOp(overrides: Partial<OperationRecord> = {}): OperationRecord {
  return {
    id: "op-1",
    type: "manual_task",
    room: "W1N1",
    status: "active",
    createdAt: 100,
    updatedAt: 100,
    createdBy: "agent",
    params: {},
    ...overrides,
  };
}

describe("applyOperationsToColony", () => {
  it("upserts manual_task while active and removes it when paused or cancelled", () => {
    const queue = new TaskQueue();
    const active = makeOp({
      id: "op-dismantle",
      type: "manual_task",
      params: {
        task: {
          type: "dismantle",
          targetId: "struct-1",
          priority: Priority.MANUAL,
          requiredCap: { work: 1 },
          roleTag: "worker",
        },
      },
    });

    applyOperationsToColony([active], "W1N1", { hostilesCount: 0 }, queue, 105);
    const created = queue.get("op:op-dismantle");
    expect(created).toBeDefined();
    expect(created?.type).toBe("dismantle");
    expect(created?.preferredRole).toBe("worker");

    const paused = { ...active, status: "paused" as const };
    applyOperationsToColony([paused], "W1N1", { hostilesCount: 0 }, queue, 106);
    expect(queue.get("op:op-dismantle")).toBeUndefined();
  });

  it("forces active defenders during defend_room operations", () => {
    const queue = new TaskQueue();
    const defendOp = makeOp({
      id: "op-defend",
      type: "defend_room",
      params: { targetHits: 20_000_000, innerCap: 1_500_000 },
    });

    const directives = applyOperationsToColony(
      [defendOp],
      "W1N1",
      { hostilesCount: 2 },
      queue,
      200,
    );

    expect(directives.forceDefenderCount).toBe(2);
    expect(directives.overrideOuterTargetHits).toBe(20_000_000);
    expect(directives.overrideInnerCap).toBe(1_500_000);
  });

  it("applies fortify_target hit overrides only to the matching room", () => {
    const queue = new TaskQueue();
    const fortifyOp = makeOp({
      id: "op-fort",
      type: "fortify_target",
      room: "W2N2",
      params: { targetHits: 50_000_000, innerCap: 1_000_000 },
    });

    const otherRoom = applyOperationsToColony(
      [fortifyOp],
      "W1N1",
      { hostilesCount: 0 },
      queue,
      200,
    );
    expect(otherRoom.overrideOuterTargetHits).toBeUndefined();

    const targetRoom = applyOperationsToColony(
      [fortifyOp],
      "W2N2",
      { hostilesCount: 0 },
      queue,
      200,
    );
    expect(targetRoom.overrideOuterTargetHits).toBe(50_000_000);
    expect(targetRoom.overrideInnerCap).toBe(1_000_000);
  });
});

describe("getOperationSummaries", () => {
  it("maps OperationRecord dictionary to compact summaries", () => {
    const summaries = getOperationSummaries({
      a: makeOp({ id: "a", note: "hold line" }),
    });
    expect(summaries).toEqual([
      {
        id: "a",
        type: "manual_task",
        room: "W1N1",
        status: "active",
        createdAt: 100,
        note: "hold line",
      },
    ]);
  });
});
