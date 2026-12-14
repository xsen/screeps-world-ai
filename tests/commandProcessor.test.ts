import { applyCommandAction, processCommandBatch, type CommandState } from "../src/control/CommandProcessor.ts";
import type { CommandEnvelope } from "../src/types/command.ts";
import type { RoomPlan } from "../src/types/plan.ts";
import { describe, expect, it } from "vitest";

function makeState(lastAckSeq = 0): CommandState {
  return {
    settings: { bucketReserve: 8, snapshotInterval: 15, statsInterval: 30, lastAckSeq },
    operations: {},
    manualTasks: {},
    rooms: {},
  };
}

/** A small persisted plan: 1 spawn + 2 extensions + 1 road = 4 tiles. */
function samplePlan(): RoomPlan {
  return {
    v: 1,
    buildings: { spawn: [1275], extension: [1274, 1276], road: [1277] },
    updatedAt: 7,
  };
}

describe("applyCommandAction", () => {
  it("creates an operation record with generated id and defaults", () => {
    const state = makeState();

    const result = applyCommandAction({ kind: "op.add", type: "defend_room", room: "X0W0" }, state, 1_000);

    expect(result.log).toContain("op.add op-defend_room-X0W0-1000");
    expect(state.operations["op-defend_room-X0W0-1000"]).toMatchObject({
      id: "op-defend_room-X0W0-1000",
      type: "defend_room",
      room: "X0W0",
      status: "active",
      createdAt: 1_000,
      updatedAt: 1_000,
      createdBy: "agent",
      params: {},
    });
  });

  it("honours explicit id, author and params", () => {
    const state = makeState();

    applyCommandAction(
      {
        kind: "op.add",
        id: "op-1",
        type: "remote_mine",
        room: "X0W0",
        createdBy: "player",
        note: "fuel",
        params: { remoteRooms: ["X0W1"] },
      },
      state,
      10,
    );

    expect(state.operations["op-1"].createdBy).toBe("player");
    expect(state.operations["op-1"].params).toEqual({ remoteRooms: ["X0W1"] });
  });

  it("updates status and updatedAt, and rejects unknown ids", () => {
    const state = makeState();
    applyCommandAction({ kind: "op.add", id: "op-1", type: "fortify_target", room: "X0W0" }, state, 10);

    expect(applyCommandAction({ kind: "op.status", id: "op-1", status: "paused" }, state, 20).log).toContain(
      "-> paused",
    );
    expect(state.operations["op-1"].status).toBe("paused");
    expect(state.operations["op-1"].updatedAt).toBe(20);

    expect(applyCommandAction({ kind: "op.status", id: "missing", status: "active" }, state, 30).log).toContain(
      "unknown operation",
    );
  });

  it("merges operation parameters without dropping existing keys", () => {
    const state = makeState();
    applyCommandAction(
      { kind: "op.add", id: "op-1", type: "defend_room", room: "X0W0", params: { targetHits: 100_000 } },
      state,
      10,
    );

    applyCommandAction({ kind: "op.update", id: "op-1", params: { innerCap: 900_000 } }, state, 25);

    expect(state.operations["op-1"].params).toEqual({ targetHits: 100_000, innerCap: 900_000 });
    expect(state.operations["op-1"].updatedAt).toBe(25);
  });

  it("adds and cancels manual tasks", () => {
    const state = makeState();
    const task = {
      id: "task-1",
      type: "repair",
      scope: "manual",
      room: "X0W0",
      priority: 40,
      requiredCap: { work: 1 },
    } as const;

    applyCommandAction({ kind: "task.add", task }, state, 12);
    expect(state.manualTasks["task-1"].createdAt).toBe(12);
    expect(state.manualTasks["task-1"].type).toBe("repair");

    expect(applyCommandAction({ kind: "task.cancel", id: "task-1" }, state, 13).log).toContain("ok");
    expect(state.manualTasks["task-1"]).toBeUndefined();
    expect(applyCommandAction({ kind: "task.cancel", id: "task-1" }, state, 14).log).toContain("unknown task");
  });

  it("reports the room that must be rescanned for defense.scan", () => {
    const state = makeState();

    const result = applyCommandAction({ kind: "defense.scan", room: "X0W0" }, state, 5);

    expect(result.scanRoom).toBe("X0W0");
    expect(result.log).toContain("defense.scan X0W0");
  });

  it("initializes defense memory defaults before applying config overrides", () => {
    const state = makeState();

    const result = applyCommandAction(
      { kind: "defense.config", room: "X0W0", innerCap: 500_000, focusInvaders: false },
      state,
      7,
    );

    const roomMemory = state.rooms["X0W0"];
    expect(roomMemory).toBeDefined();
    expect(roomMemory.defense).toEqual({
      borderPacked: [],
      outerRampartIds: [],
      innerCap: 500_000,
      outerTargetHits: 10_000_000,
      intact: false,
      scannedAt: 0,
    });
    expect(roomMemory.towerPolicy).toEqual({
      focusInvaders: false,
      fallbackTowerDefense: false,
      minHealEnergy: 200,
    });
    expect(result.log).toContain("innerCap=500000");
  });

  it("keeps an existing defense memory and only touches requested fields", () => {
    const state = makeState();
    state.rooms["X0W0"] = {
      defense: {
        borderPacked: [1234],
        outerRampartIds: ["abc"],
        innerCap: 1_000_000,
        outerTargetHits: 10_000_000,
        intact: true,
        scannedAt: 3,
      },
    };

    applyCommandAction({ kind: "defense.config", room: "X0W0", outerTargetHits: 12_000_000 }, state, 9);

    expect(state.rooms["X0W0"].defense).toEqual({
      borderPacked: [1234],
      outerRampartIds: ["abc"],
      innerCap: 1_000_000,
      outerTargetHits: 12_000_000,
      intact: true,
      scannedAt: 3,
    });
  });

  it("writes bot settings through config.set", () => {
    const state = makeState();

    applyCommandAction({ kind: "config.set", key: "bucketReserve", value: 12 }, state, 4);

    expect(state.settings.bucketReserve).toBe(12);
  });

  it("stores a RoomPlan, stamps updatedAt, and reports the planned room", () => {
    const state = makeState();

    const result = applyCommandAction({ kind: "plan.set", room: "X0W0", plan: samplePlan() }, state, 4_242);

    expect(result.planRoom).toBe("X0W0");
    expect(state.rooms["X0W0"].plan).toEqual({ ...samplePlan(), updatedAt: 4_242 });
    expect(result.log).toBe("plan.set X0W0 total=4 rebuild=false");
  });

  it("creates room memory on demand and echoes the rebuild flag", () => {
    const state = makeState();

    const result = applyCommandAction(
      {
        kind: "plan.set",
        room: "X0W1",
        plan: { v: 1, buildings: { constructedWall: [51, 101] }, rebuild: true, updatedAt: 1 },
      },
      state,
      99,
    );

    expect(result.log).toBe("plan.set X0W1 total=2 rebuild=true");
    expect(state.rooms["X0W1"].plan?.rebuild).toBe(true);
  });

  it("toggles rebuild, buildDefense and minDefenseRcl on an existing plan", () => {
    const state = makeState();
    state.rooms["X0W0"] = { plan: samplePlan() };

    const result = applyCommandAction(
      { kind: "plan.config", room: "X0W0", rebuild: true, buildDefense: false, minDefenseRcl: 6 },
      state,
      55,
    );

    expect(result.planRoom).toBe("X0W0");
    expect(state.rooms["X0W0"].plan).toEqual({
      v: 1,
      buildings: { spawn: [1275], extension: [1274, 1276], road: [1277] },
      updatedAt: 55,
      rebuild: true,
      buildDefense: false,
      minDefenseRcl: 6,
    });
    expect(result.log).toBe("plan.config X0W0 rebuild=true buildDefense=false minDefenseRcl=6");
  });

  it("echoes plan defaults and only stamps updatedAt when no field is given", () => {
    const state = makeState();
    state.rooms["X0W0"] = { plan: { v: 1, buildings: { spawn: [1275] }, updatedAt: 10 } };

    const result = applyCommandAction({ kind: "plan.config", room: "X0W0" }, state, 56);

    expect(result.log).toBe("plan.config X0W0 rebuild=false buildDefense=true minDefenseRcl=4");
    expect(state.rooms["X0W0"].plan).toEqual({ v: 1, buildings: { spawn: [1275] }, updatedAt: 56 });
  });

  it("rejects plan.config for a room without a plan and creates no room memory", () => {
    const state = makeState();

    const result = applyCommandAction({ kind: "plan.config", room: "X0W1", rebuild: true }, state, 60);

    expect(result.log).toBe("plan.config X0W1 rejected: no plan");
    expect(result.planRoom).toBeUndefined();
    expect(state.rooms["X0W1"]).toBeUndefined();
  });

  it("deletes the stored plan with plan.clear while leaving other room memory alone", () => {
    const state = makeState();
    state.rooms["X0W0"] = {
      plan: samplePlan(),
      towerPolicy: { focusInvaders: true, fallbackTowerDefense: true, minHealEnergy: 200 },
    };

    const result = applyCommandAction({ kind: "plan.clear", room: "X0W0" }, state, 70);

    expect(result.log).toBe("plan.clear X0W0 ok");
    expect(state.rooms["X0W0"].plan).toBeUndefined();
    expect(state.rooms["X0W0"].towerPolicy).toEqual({
      focusInvaders: true,
      fallbackTowerDefense: true,
      minHealEnergy: 200,
    });
  });

  it("treats plan.clear as a no-op when the room has no plan", () => {
    const state = makeState();

    const result = applyCommandAction({ kind: "plan.clear", room: "X0W9" }, state, 71);

    expect(result.log).toBe("plan.clear X0W9 noop: no plan");
    expect(result.planRoom).toBeUndefined();
    expect(state.rooms["X0W9"]).toBeUndefined();
  });
});

describe("processCommandBatch", () => {
  it("drops already acknowledged commands and advances lastAckSeq", () => {
    const state = makeState(100);

    const effects = processCommandBatch(
      {
        commands: [
          { seq: 50, issuedAt: 1, source: "cli", action: { kind: "config.set", key: "bucketReserve", value: 1 } },
          { seq: 101, issuedAt: 2, source: "cli", action: { kind: "config.set", key: "bucketReserve", value: 2 } },
        ],
      },
      state,
      10,
    );

    expect(effects.ackedSeqs).toEqual([101]);
    expect(state.settings.lastAckSeq).toBe(101);
  });

  it("replays commands in ascending seq order", () => {
    const state = makeState();

    const effects = processCommandBatch(
      {
        commands: [
          { seq: 30, issuedAt: 1, source: "cli", action: { kind: "op.status", id: "op-1", status: "paused" } },
          { seq: 10, issuedAt: 2, source: "cli", action: { kind: "op.add", id: "op-1", type: "defend_room", room: "X0W0" } },
          { seq: 20, issuedAt: 3, source: "cli", action: { kind: "op.status", id: "op-1", status: "cancelled" } },
        ],
      },
      state,
      500,
    );

    expect(effects.ackedSeqs).toEqual([10, 20, 30]);
    expect(state.operations["op-1"].status).toBe("paused");
    expect(state.settings.lastAckSeq).toBe(30);
  });

  it("applies a duplicated sequence number only once", () => {
    const state = makeState();
    const command: CommandEnvelope = {
      seq: 7,
      issuedAt: 1,
      source: "cli",
      action: { kind: "config.set", key: "bucketReserve", value: 3 },
    };

    const effects = processCommandBatch({ commands: [command, { ...command }] }, state, 1);

    expect(effects.ackedSeqs).toEqual([7]);
    expect(state.settings.bucketReserve).toBe(3);
  });

  it("collects scan rooms and log lines for every applied command", () => {
    const state = makeState();

    const effects = processCommandBatch(
      {
        commands: [
          { seq: 1, issuedAt: 1, source: "cli", action: { kind: "defense.scan", room: "X0W0" } },
          { seq: 2, issuedAt: 2, source: "cli", action: { kind: "defense.scan", room: "X0W1" } },
          { seq: 3, issuedAt: 3, source: "cli", action: { kind: "op.add", type: "manual_task", room: "X0W2" } },
        ],
      },
      state,
      42,
    );

    expect(effects.scanRooms).toEqual(["X0W0", "X0W1"]);
    expect(effects.logs).toHaveLength(3);
    expect(effects.logs[2]).toContain("op.add");
  });

  it("deduplicates planRooms, drops cleared rooms, and rejects malformed plan.set", () => {
    const state = makeState();

    const effects = processCommandBatch(
      {
        commands: [
          { seq: 1, issuedAt: 1, source: "agent", action: { kind: "plan.set", room: "X0W0", plan: samplePlan() } },
          { seq: 2, issuedAt: 2, source: "agent", action: { kind: "plan.config", room: "X0W0", rebuild: true } },
          { seq: 3, issuedAt: 3, source: "agent", action: { kind: "plan.clear", room: "X0W0" } },
          { seq: 4, issuedAt: 4, source: "agent", action: { kind: "plan.set", room: "X0W1", plan: samplePlan() } },
          { seq: 5, issuedAt: 5, source: "agent", action: { kind: "plan.config", room: "X0W1", rebuild: true } },
          {
            seq: 6,
            issuedAt: 6,
            source: "agent",
            action: { kind: "plan.set", room: "X0W2", plan: {} as unknown as ReturnType<typeof samplePlan> },
          },
          { seq: 7, issuedAt: 7, source: "agent", action: { kind: "plan.config", room: "X0W5" } },
        ],
      },
      state,
      500,
    );

    expect(effects.planRooms).toEqual(["X0W1"]);
    expect(effects.scanRooms).toEqual([]);
    expect(effects.ackedSeqs).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(effects.logs[2]).toBe("plan.clear X0W0 ok");
    expect(effects.logs[5]).toContain("malformed plan");
    expect(effects.logs[6]).toBe("plan.config X0W5 rejected: no plan");
    expect(state.rooms["X0W0"].plan).toBeUndefined();
    expect(state.rooms["X0W1"].plan?.rebuild).toBe(true);
    expect(state.settings.lastAckSeq).toBe(7);
  });

  it("returns empty effects for an empty inbox", () => {
    const state = makeState(5);

    expect(processCommandBatch({ commands: [] }, state, 1)).toEqual({
      scanRooms: [],
      planRooms: [],
      ackedSeqs: [],
      logs: [],
    });
    expect(state.settings.lastAckSeq).toBe(5);
  });

  it("fills defaults for partial task.add CLI payloads so TaskQueue never crashes", () => {
    const state = makeState(0);
    const partialTask = { id: "t1", type: "repair", room: "W1N1" } as unknown as Parameters<
      typeof applyCommandAction
    >[0] extends infer A
      ? A extends { kind: "task.add"; task: infer T }
        ? T
        : never
      : never;

    applyCommandAction({ kind: "task.add", task: partialTask }, state, 77);
    expect(state.manualTasks["t1"]).toMatchObject({
      id: "t1",
      type: "repair",
      room: "W1N1",
      scope: "manual",
      requiredCap: {},
      createdAt: 77,
    });
  });
});
