import { describe, expect, it } from "vitest";
import { Priority } from "../src/constants/priorities.ts";
import {
  applyOperationsToColony,
  getOperationSummaries,
} from "../src/control/OperationManager.ts";
import { TaskQueue } from "../src/tasks/TaskQueue.ts";
import type { OperationRecord, RoomSellProgress } from "../src/types/operation.ts";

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

  it("derives sell_energy directives from a wildcard operation using this room's progress", () => {
    const queue = new TaskQueue();
    const sellOp = makeOp({
      id: "op-sell",
      type: "sell_energy",
      room: "*",
      params: {
        sellProgress: {
          W1N1: {
            startTotal: 500_000,
            targetSpend: 400_000,
            spentEnergy: 150_000,
            soldEnergy: 140_000,
            creditsEarned: 70,
            reserveEnergy: 100_000,
            completed: false,
          },
        },
      },
    });

    const directives = applyOperationsToColony([sellOp], "W1N1", { hostilesCount: 0 }, queue, 300);
    expect(directives.sellEnergy).toEqual({
      opId: "op-sell",
      reserveEnergy: 100_000,
      remainingSpend: 250_000,
      terminalTargetEnergy: 250_000,
    });

    // A colony without a progress entry keeps its ordinary plan.
    const untouched = applyOperationsToColony([sellOp], "W2N2", { hostilesCount: 0 }, queue, 300);
    expect(untouched.sellEnergy).toBeUndefined();
  });

  it("prefers the room-specific sell_energy operation over the wildcard one", () => {
    const queue = new TaskQueue();
    const wildcard = makeOp({
      id: "op-sell-global",
      type: "sell_energy",
      room: "*",
      params: {
        sellProgress: {
          W1N1: {
            startTotal: 500_000,
            targetSpend: 400_000,
            spentEnergy: 0,
            soldEnergy: 0,
            creditsEarned: 0,
            reserveEnergy: 100_000,
            completed: false,
          },
        },
      },
    });
    const local = makeOp({
      id: "op-sell-local",
      type: "sell_energy",
      room: "W1N1",
      params: {
        terminalTargetEnergy: 80_000,
        sellProgress: {
          W1N1: {
            startTotal: 300_000,
            targetSpend: 120_000,
            spentEnergy: 20_000,
            soldEnergy: 18_000,
            creditsEarned: 9,
            reserveEnergy: 40_000,
            completed: false,
          },
        },
      },
    });

    const directives = applyOperationsToColony(
      [wildcard, local],
      "W1N1",
      { hostilesCount: 0 },
      queue,
      300,
    );
    expect(directives.sellEnergy).toEqual({
      opId: "op-sell-local",
      reserveEnergy: 40_000,
      remainingSpend: 100_000,
      terminalTargetEnergy: 80_000,
    });

    // Reverse iteration order [local, wildcard]: local must still win.
    const reverseDirectives = applyOperationsToColony(
      [local, wildcard],
      "W1N1",
      { hostilesCount: 0 },
      queue,
      300,
    );
    expect(reverseDirectives.sellEnergy?.opId).toBe("op-sell-local");
  });

  it("drops sell_energy directives for paused ops, completed rooms, and spent-out rooms", () => {
    const queue = new TaskQueue();
    const progress = (overrides: Partial<RoomSellProgress> = {}): RoomSellProgress => ({
      startTotal: 500_000,
      targetSpend: 400_000,
      spentEnergy: 150_000,
      soldEnergy: 140_000,
      creditsEarned: 70,
      reserveEnergy: 100_000,
      completed: false,
      ...overrides,
    });

    const paused = makeOp({
      id: "op-sell-paused",
      type: "sell_energy",
      room: "W1N1",
      status: "paused",
      params: { sellProgress: { W1N1: progress() } },
    });
    expect(applyOperationsToColony([paused], "W1N1", { hostilesCount: 0 }, queue, 300).sellEnergy)
      .toBeUndefined();

    const done = makeOp({
      id: "op-sell-done",
      type: "sell_energy",
      room: "W1N1",
      params: { sellProgress: { W1N1: progress({ completed: true }) } },
    });
    expect(applyOperationsToColony([done], "W1N1", { hostilesCount: 0 }, queue, 300).sellEnergy)
      .toBeUndefined();

    const spent = makeOp({
      id: "op-sell-spent",
      type: "sell_energy",
      room: "W1N1",
      params: { sellProgress: { W1N1: progress({ spentEnergy: 400_000 }) } },
    });
    expect(applyOperationsToColony([spent], "W1N1", { hostilesCount: 0 }, queue, 300).sellEnergy)
      .toBeUndefined();
  });

  it("sets drainTerminal directive only while an expand_room operation is active for the room", () => {
    const queue = new TaskQueue();
    const active = makeOp({ id: "op-exp", type: "expand_room", room: "E2S37" });
    expect(applyOperationsToColony([active], "E2S37", { hostilesCount: 0 }, queue, 300).drainTerminal).toBe(
      true,
    );
    expect(applyOperationsToColony([active], "E1S37", { hostilesCount: 0 }, queue, 300).drainTerminal).toBeUndefined();

    const paused = { ...active, status: "paused" as const };
    expect(applyOperationsToColony([paused], "E2S37", { hostilesCount: 0 }, queue, 301).drainTerminal).toBeUndefined();
  });

  it("sets drainTerminal directive while an active supply_energy operation targets the room", () => {
    const queue = new TaskQueue();
    const active = makeOp({ id: "op-supply", type: "supply_energy", room: "E2S37" });
    expect(
      applyOperationsToColony([active], "E2S37", { hostilesCount: 0 }, queue, 300).drainTerminal,
    ).toBe(true);
    expect(
      applyOperationsToColony([active], "E1S37", { hostilesCount: 0 }, queue, 300).drainTerminal,
    ).toBeUndefined();

    const paused = { ...active, status: "paused" as const };
    expect(
      applyOperationsToColony([paused], "E2S37", { hostilesCount: 0 }, queue, 301).drainTerminal,
    ).toBeUndefined();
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

  it("appends delivered progress to supply_energy summaries", () => {
    const summaries = getOperationSummaries({
      a: makeOp({
        id: "a",
        type: "supply_energy",
        room: "E2S37",
        params: { targetEnergy: 150_000, deliveredEnergy: 60_000 },
      }),
      b: makeOp({ id: "b", type: "supply_energy", room: "E2S38" }),
    });
    expect(summaries[0]?.note).toBe("delivered=60000/150000");
    expect(summaries[1]?.note).toBe("delivered=0/100000");
  });
});
