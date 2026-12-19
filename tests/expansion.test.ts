const globalScope = globalThis as Record<string, unknown>;
globalScope["RESOURCE_ENERGY"] = "energy";
globalScope["OK"] = 0;
globalScope["STRUCTURE_SPAWN"] = "spawn";
globalScope["STRUCTURE_CONTAINER"] = "container";
globalScope["STRUCTURE_EXTENSION"] = "extension";
globalScope["STRUCTURE_TOWER"] = "tower";
globalScope["STRUCTURE_STORAGE"] = "storage";
globalScope["STRUCTURE_ROAD"] = "road";
globalScope["STRUCTURE_RAMPART"] = "rampart";
globalScope["STRUCTURE_WALL"] = "wall";
globalScope["FIND_STRUCTURES"] = 107;
globalScope["FIND_MY_CREEPS"] = 103;
globalScope["FIND_HOSTILE_CREEPS"] = 104;
globalScope["FIND_CONSTRUCTION_SITES"] = 108;
globalScope["FIND_DROPPED_RESOURCES"] = 109;
globalScope["FIND_TOMBSTONES"] = 110;
globalScope["FIND_MINERALS"] = 111;
globalScope["FIND_SOURCES"] = 106;
globalScope["FIND_EXIT"] = 102;
globalScope["TERRAIN_MASK_WALL"] = 1;

import { describe, expect, it, vi } from "vitest";
import {
  computeExpansionNeeds,
  computeSupplyNeeds,
  inferRoleFromName,
  pickDonorRoom,
  planExpansionOperations,
  resolveNextHopRoom,
  runExpansionCreeps,
  selectPioneerConstructionSite,
  type DonorRoomCandidate,
} from "../src/colony/ExpansionManager.ts";
import { SpawnQueue } from "../src/colony/SpawnManager.ts";
import type { OperationRecord } from "../src/types/operation.ts";

function makeExpandOp(room: string, params: OperationRecord["params"] = {}): OperationRecord {
  return {
    id: `op-expand-${room}`,
    type: "expand_room",
    room,
    status: "active",
    createdAt: 100,
    updatedAt: 100,
    createdBy: "player",
    params,
  };
}

function makeSupplyOp(room: string, params: OperationRecord["params"] = {}): OperationRecord {
  return {
    id: `op-supply-${room}`,
    type: "supply_energy",
    room,
    status: "active",
    createdAt: 100,
    updatedAt: 100,
    createdBy: "player",
    params,
  };
}

describe("pickDonorRoom", () => {
  const candidates: DonorRoomCandidate[] = [
    { name: "E1S34", rcl: 8, hasSpawn: true, storageEnergy: 800_000, energyCapacity: 12_400 },
    { name: "E1S37", rcl: 8, hasSpawn: true, storageEnergy: 300_000, energyCapacity: 10_300 },
    { name: "E2S37", rcl: 1, hasSpawn: false, storageEnergy: 0, energyCapacity: 300 },
  ];

  const distMap: Record<string, number> = {
    E1S37: 1,
    E1S34: 3,
  };

  it("picks the closest eligible funded donor", () => {
    expect(pickDonorRoom("E2S37", candidates, undefined, (a) => distMap[a] ?? 99)).toBe("E1S37");
  });

  it("honours an explicit eligible donor and rejects ineligible ones", () => {
    expect(pickDonorRoom("E2S37", candidates, "E1S34", (a) => distMap[a] ?? 99)).toBe("E1S34");
    expect(pickDonorRoom("E2S37", candidates, "W9W9", (a) => distMap[a] ?? 99)).toBeUndefined();
    expect(pickDonorRoom("E2S37", candidates, "E2S37", (a) => distMap[a] ?? 99)).toBeUndefined();
  });

  it("breaks distance ties towards richer storage", () => {
    expect(
      pickDonorRoom(
        "E2S37",
        [
          { name: "E1S36", rcl: 8, hasSpawn: true, storageEnergy: 100_000, energyCapacity: 12_900 },
          { name: "E1S37", rcl: 8, hasSpawn: true, storageEnergy: 500_000, energyCapacity: 10_300 },
        ],
        undefined,
        () => 1,
      ),
    ).toBe("E1S37");
  });
});

describe("computeExpansionNeeds", () => {
  const op = makeExpandOp("E2S37");

  it("requests a claimer and pioneers while the target room is unowned", () => {
    expect(
      computeExpansionNeeds({
        op,
        targetVisible: false,
        targetOwned: false,
        targetRcl: 0,
        targetSpawnsCount: 0,
        targetEnergyCapacity: 0,
        targetHasStorage: false,
        targetStorageEnergy: 0,
        donorStorageEnergy: 500_000,
      }),
    ).toEqual({
      completed: false,
      desiredClaimers: 1,
      desiredPioneers: 2,
      desiredCouriers: 0,
    });
  });

  it("drops claimers once owned and drops pioneers after spawn + 800 cap, adding couriers for storage", () => {
    expect(
      computeExpansionNeeds({
        op,
        targetVisible: true,
        targetOwned: true,
        targetRcl: 1,
        targetSpawnsCount: 0,
        targetEnergyCapacity: 300,
        targetHasStorage: false,
        targetStorageEnergy: 0,
        donorStorageEnergy: 500_000,
      }),
    ).toEqual({
      completed: false,
      desiredClaimers: 0,
      desiredPioneers: 2,
      desiredCouriers: 0,
    });

    expect(
      computeExpansionNeeds({
        op,
        targetVisible: true,
        targetOwned: true,
        targetRcl: 4,
        targetSpawnsCount: 1,
        targetEnergyCapacity: 1300,
        targetHasStorage: true,
        targetStorageEnergy: 20_000,
        donorStorageEnergy: 200_000,
      }),
    ).toEqual({
      completed: false,
      desiredClaimers: 0,
      desiredPioneers: 0,
      desiredCouriers: 1,
    });

    expect(
      computeExpansionNeeds({
        op,
        targetVisible: true,
        targetOwned: true,
        targetRcl: 4,
        targetSpawnsCount: 1,
        targetEnergyCapacity: 1300,
        targetHasStorage: true,
        targetStorageEnergy: 20_000,
        donorStorageEnergy: 500_000,
      }),
    ).toEqual({
      completed: false,
      desiredClaimers: 0,
      desiredPioneers: 0,
      desiredCouriers: 2,
    });
  });

  it("marks completed when targetRcl goal is reached", () => {
    expect(
      computeExpansionNeeds({
        op: makeExpandOp("E2S37", { targetRcl: 6 }),
        targetVisible: true,
        targetOwned: true,
        targetRcl: 6,
        targetSpawnsCount: 1,
        targetEnergyCapacity: 2300,
        targetHasStorage: true,
        targetStorageEnergy: 200_000,
        donorStorageEnergy: 500_000,
      }).completed,
    ).toBe(true);
  });

  it("sends couriers to container-only rooms before RCL 4 storage when targetHasContainerSpace is true", () => {
    const base = {
      op,
      targetVisible: true,
      targetOwned: true,
      targetRcl: 3,
      targetSpawnsCount: 1,
      targetEnergyCapacity: 550,
      targetHasStorage: false,
      targetStorageEnergy: 0,
      donorStorageEnergy: 500_000,
    };

    expect(computeExpansionNeeds(base).desiredCouriers).toBe(0);
    expect(
      computeExpansionNeeds({ ...base, targetHasContainerSpace: false }).desiredCouriers,
    ).toBe(0);
    expect(
      computeExpansionNeeds({ ...base, targetHasContainerSpace: true }).desiredCouriers,
    ).toBe(1);
  });
});

describe("computeSupplyNeeds", () => {
  it("keeps one courier flowing while a container-only room is below the goal", () => {
    const needs = computeSupplyNeeds({
      op: makeSupplyOp("E2S37", { targetEnergy: 100_000 }),
      targetVisible: true,
      targetOwned: true,
      targetHasStorage: false,
      targetStorageEnergy: 0,
      targetHasContainerSpace: true,
      donorStorageEnergy: 500_000,
    });
    expect(needs).toEqual({ completed: false, desiredCouriers: 1 });
  });

  it("completes a container-only room once deliveredEnergy reaches targetEnergy", () => {
    expect(
      computeSupplyNeeds({
        op: makeSupplyOp("E2S37", { targetEnergy: 100_000, deliveredEnergy: 100_000 }),
        targetVisible: true,
        targetOwned: true,
        targetHasStorage: false,
        targetStorageEnergy: 0,
        targetHasContainerSpace: true,
        donorStorageEnergy: 500_000,
      }),
    ).toEqual({ completed: true, desiredCouriers: 0 });
  });

  it("judges storage rooms by live stock against targetEnergy", () => {
    const base = {
      op: makeSupplyOp("E2S37", { targetEnergy: 100_000 }),
      targetVisible: true,
      targetOwned: true,
      targetHasStorage: true,
      targetHasContainerSpace: false,
      donorStorageEnergy: 500_000,
    };

    expect(
      computeSupplyNeeds({ ...base, targetStorageEnergy: 40_000 }),
    ).toEqual({ completed: false, desiredCouriers: 1 });
    expect(
      computeSupplyNeeds({ ...base, targetStorageEnergy: 100_000 }),
    ).toEqual({ completed: true, desiredCouriers: 0 });
    expect(
      computeSupplyNeeds({ ...base, targetStorageEnergy: 150_000 }),
    ).toEqual({ completed: true, desiredCouriers: 0 });
  });

  it("stops couriers while the donor stays at or below minDonorStorage", () => {
    expect(
      computeSupplyNeeds({
        op: makeSupplyOp("E2S37", { targetEnergy: 100_000, minDonorStorage: 150_000 }),
        targetVisible: true,
        targetOwned: true,
        targetHasStorage: true,
        targetStorageEnergy: 40_000,
        targetHasContainerSpace: true,
        donorStorageEnergy: 150_000,
      }),
    ).toEqual({ completed: false, desiredCouriers: 0 });

    expect(
      computeSupplyNeeds({
        op: makeSupplyOp("E2S37", { targetEnergy: 100_000 }),
        targetVisible: true,
        targetOwned: true,
        targetHasStorage: false,
        targetStorageEnergy: 0,
        targetHasContainerSpace: true,
        donorStorageEnergy: 100_000,
      }),
    ).toEqual({ completed: false, desiredCouriers: 0 });
  });
});

describe("resolveNextHopRoom & inferRoleFromName", () => {
  it("steps through waypoints sequentially until reaching the target room", () => {
    expect(resolveNextHopRoom("E1S37", "E2S37", ["E1S38", "E2S38"], 0)).toEqual({
      nextRoom: "E1S38",
      nextWaypointIdx: 0,
      atDestination: false,
    });
    expect(resolveNextHopRoom("E1S38", "E2S37", ["E1S38", "E2S38"], 0)).toEqual({
      nextRoom: "E2S38",
      nextWaypointIdx: 1,
      atDestination: false,
    });
    expect(resolveNextHopRoom("E2S38", "E2S37", ["E1S38", "E2S38"], 1)).toEqual({
      nextRoom: "E2S37",
      nextWaypointIdx: 2,
      atDestination: false,
    });
    expect(resolveNextHopRoom("E2S37", "E2S37", ["E1S38", "E2S38"], 2)).toEqual({
      nextRoom: "E2S37",
      nextWaypointIdx: 2,
      atDestination: true,
    });
  });

  it("recovers expedition roles from creep name prefixes after portal memory wipes", () => {
    expect(inferRoleFromName("claimer_E1S37_1234")).toBe("claimer");
    expect(inferRoleFromName("pioneer_E1S37_1235")).toBe("pioneer");
    expect(inferRoleFromName("courier_E1S37_1236")).toBe("courier");
    expect(inferRoleFromName("miner_E1S37_1237")).toBeUndefined();
  });
});

describe("planExpansionOperations", () => {
  it("enqueues claimer and pioneer spawn requests with mission metadata on donor colony", () => {
    const donorRoom = {
      name: "E1S37",
      controller: { my: true, level: 8 },
      storage: { my: true, store: { [RESOURCE_ENERGY]: 400_000 } },
      energyCapacityAvailable: 10_300,
      find: () => [{ structureType: "spawn", my: true }],
    } as unknown as Room;

    globalScope["Game"] = {
      time: 2000,
      creeps: {},
      rooms: { E1S37: donorRoom },
      map: { getRoomLinearDistance: () => 1 },
    };

    const op = makeExpandOp("E2S37", { donorRoom: "E1S37", waypoints: ["E1S38"] });
    const spawnQueue = new SpawnQueue();
    planExpansionOperations({ [op.id]: op }, [donorRoom], spawnQueue, 2000);

    const requests = spawnQueue.getForColony("E1S37");
    expect(requests.map((r) => r.role).sort()).toEqual(["claimer", "pioneer"]);
    expect(requests[0]?.memory).toEqual({
      targetRoom: "E2S37",
      donorRoom: "E1S37",
      waypoints: ["E1S38"],
      waypointIdx: 0,
      expandOpId: op.id,
    });
  });

  it("completes the operation once the target room reaches targetRcl", () => {
    const targetRoom = {
      name: "E2S37",
      controller: { my: true, level: 8 },
      storage: { my: true, store: { [RESOURCE_ENERGY]: 300_000 } },
      energyCapacityAvailable: 12_900,
      find: () => [{ structureType: "spawn", my: true }],
    } as unknown as Room;

    globalScope["Game"] = {
      time: 2005,
      creeps: {},
      rooms: { E2S37: targetRoom },
      map: { getRoomLinearDistance: () => 1 },
    };

    const op = makeExpandOp("E2S37");
    const spawnQueue = new SpawnQueue();
    planExpansionOperations({ [op.id]: op }, [targetRoom], spawnQueue, 2005);

    expect(op.status).toBe("completed");
    expect(op.updatedAt).toBe(2005);
  });

  it("clears queued expansion requests when an operation is paused or completed", () => {
    const donorRoom = {
      name: "E1S37",
      controller: { my: true, level: 8 },
      storage: { my: true, store: { [RESOURCE_ENERGY]: 400_000 } },
      energyCapacityAvailable: 10_300,
      find: () => [{ structureType: "spawn", my: true }],
    } as unknown as Room;

    globalScope["Game"] = {
      time: 2010,
      creeps: {},
      rooms: { E1S37: donorRoom },
      map: { getRoomLinearDistance: () => 1 },
    };

    const op = makeExpandOp("E2S37", { donorRoom: "E1S37" });
    const spawnQueue = new SpawnQueue();
    planExpansionOperations({ [op.id]: op }, [donorRoom], spawnQueue, 2010);
    expect(spawnQueue.getForColony("E1S37").length).toBeGreaterThan(0);

    op.status = "paused";
    planExpansionOperations({ [op.id]: op }, [donorRoom], spawnQueue, 2011);
    expect(spawnQueue.getForColony("E1S37")).toEqual([]);
  });

  it("ignores released creeps whose targetRoom was cleared even when expandOpId remains", () => {
    const donorRoom = {
      name: "E1S37",
      controller: { my: true, level: 8 },
      storage: { my: true, store: { [RESOURCE_ENERGY]: 400_000 } },
      energyCapacityAvailable: 10_300,
      find: () => [{ structureType: "spawn", my: true }],
    } as unknown as Room;

    const op = makeExpandOp("E2S37", { donorRoom: "E1S37" });
    globalScope["Game"] = {
      time: 2012,
      creeps: {
        oldClaimer: {
          name: "claimer_E1S37_1",
          memory: { role: "claimer", expandOpId: op.id, targetRoom: undefined },
        },
      },
      rooms: { E1S37: donorRoom },
      map: { getRoomLinearDistance: () => 1 },
    };

    const spawnQueue = new SpawnQueue();
    planExpansionOperations({ [op.id]: op }, [donorRoom], spawnQueue, 2012);
    expect(spawnQueue.getForColony("E1S37").some((r) => r.role === "claimer")).toBe(true);
  });

  it("skips bridgeTerminals when donor terminal is already busy this tick", () => {
    const sendSpy = vi.fn(() => 0);
    const donorRoom = {
      name: "E1S37",
      controller: { my: true, level: 8 },
      storage: { my: true, store: { [RESOURCE_ENERGY]: 400_000 } },
      terminal: { my: true, cooldown: 0, room: { name: "E1S37" }, store: { energy: 100_000 }, send: sendSpy },
      energyCapacityAvailable: 10_300,
      find: () => [{ structureType: "spawn", my: true }],
    } as unknown as Room;
    const targetRoom = {
      name: "E2S37",
      controller: { my: true, level: 6 },
      storage: { my: true, store: { [RESOURCE_ENERGY]: 20_000 } },
      terminal: {
        my: true,
        room: { name: "E2S37" },
        store: { energy: 0, getFreeCapacity: () => 100_000 },
      },
      energyCapacityAvailable: 2_300,
      find: () => [{ structureType: "spawn", my: true }],
    } as unknown as Room;

    globalScope["Game"] = {
      time: 2015,
      creeps: {},
      rooms: { E1S37: donorRoom, E2S37: targetRoom },
      map: { getRoomLinearDistance: () => 1 },
    };

    const op = makeExpandOp("E2S37", { donorRoom: "E1S37" });
    const spawnQueue = new SpawnQueue();
    const busy = new Set<string>(["E1S37"]);
    planExpansionOperations({ [op.id]: op }, [donorRoom, targetRoom], spawnQueue, 2015, undefined, busy);
    expect(sendSpy).not.toHaveBeenCalled();

    busy.clear();
    planExpansionOperations({ [op.id]: op }, [donorRoom, targetRoom], spawnQueue, 2016, undefined, busy);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(busy.has("E1S37")).toBe(true);
  });

  it("spawns couriers for supply_energy operations and completes them once storage hits the goal", () => {
    const donorRoom = {
      name: "E1S37",
      controller: { my: true, level: 8 },
      storage: { my: true, store: { [RESOURCE_ENERGY]: 400_000 } },
      energyCapacityAvailable: 10_300,
      find: () => [{ structureType: "spawn", my: true }],
    } as unknown as Room;
    const targetStorage = {
      my: true,
      store: { [RESOURCE_ENERGY]: 20_000 } as Record<string, number>,
    };
    const targetRoom = {
      name: "E2S37",
      controller: { my: true, level: 2 },
      storage: targetStorage,
      energyCapacityAvailable: 550,
      find: () => [{ structureType: "spawn", my: true }],
    } as unknown as Room;

    globalScope["Game"] = {
      time: 2018,
      creeps: {},
      rooms: { E1S37: donorRoom, E2S37: targetRoom },
      map: { getRoomLinearDistance: () => 1 },
    };

    const op = makeSupplyOp("E2S37", { donorRoom: "E1S37", targetEnergy: 100_000 });
    const spawnQueue = new SpawnQueue();
    planExpansionOperations({ [op.id]: op }, [donorRoom, targetRoom], spawnQueue, 2018);

    const requests = spawnQueue.getForColony("E1S37");
    expect(requests.map((r) => r.role)).toEqual(["courier"]);
    expect(requests[0]?.memory).toEqual({
      targetRoom: "E2S37",
      donorRoom: "E1S37",
      waypoints: undefined,
      waypointIdx: 0,
      expandOpId: op.id,
    });

    // Storage reaches the goal: the operation completes and its requests clear.
    targetStorage.store[RESOURCE_ENERGY] = 120_000;
    globalScope["Game"] = {
      time: 2019,
      creeps: {},
      rooms: { E1S37: donorRoom, E2S37: targetRoom },
      map: { getRoomLinearDistance: () => 1 },
    };
    planExpansionOperations({ [op.id]: op }, [donorRoom, targetRoom], spawnQueue, 2019);
    expect(op.status).toBe("completed");
    expect(op.updatedAt).toBe(2019);
    expect(spawnQueue.getForColony("E1S37")).toEqual([]);
  });
});

describe("runExpansionCreeps", () => {
  it("claims neutral controllers, attacks rival reservations, and releases completed crews", () => {
    const claimSpy = vi.fn(() => 0);
    const attackSpy = vi.fn(() => 0);
    const neutralRoom = {
      name: "E2S37",
      controller: { my: false, owner: undefined, reservation: undefined, pos: { x: 25, y: 25 } },
    } as unknown as Room;
    const reservedRoom = {
      name: "E2S38",
      controller: { my: false, owner: undefined, reservation: { username: "Enemy" }, pos: { x: 25, y: 25 } },
    } as unknown as Room;

    globalScope["Game"] = {
      time: 2020,
      rooms: { E2S37: neutralRoom, E2S38: reservedRoom },
      map: { getRoomLinearDistance: () => 1 },
    };

    const neutralClaimer = {
      name: "claimer_1",
      spawning: false,
      pos: { roomName: "E2S37", isNearTo: () => true },
      owner: { username: "Me" },
      memory: { role: "claimer", targetRoom: "E2S37", expandOpId: "op-1" },
      claimController: claimSpy,
      attackController: attackSpy,
    } as unknown as Creep;

    const rivalClaimer = {
      name: "claimer_2",
      spawning: false,
      pos: { roomName: "E2S38", isNearTo: () => true },
      owner: { username: "Me" },
      memory: { role: "claimer", targetRoom: "E2S38", expandOpId: "op-2" },
      claimController: claimSpy,
      attackController: attackSpy,
    } as unknown as Creep;

    const releasedPioneer = {
      name: "pioneer_done",
      spawning: false,
      pos: { roomName: "E2S37" },
      memory: { role: "pioneer", targetRoom: "E2S37", expandOpId: "op-done" },
    } as unknown as Creep;

    runExpansionCreeps([neutralClaimer, rivalClaimer, releasedPioneer], {
      "op-1": makeExpandOp("E2S37"),
      "op-2": { ...makeExpandOp("E2S38"), id: "op-2" },
      "op-done": { ...makeExpandOp("E2S37"), id: "op-done", status: "completed" },
    });

    expect(claimSpy).toHaveBeenCalledTimes(1);
    expect(attackSpy).toHaveBeenCalledTimes(1);
    expect(releasedPioneer.memory.targetRoom).toBeUndefined();
    expect(releasedPioneer.memory.expandOpId).toBeUndefined();
  });

  it("reverses waypoints for empty returning couriers and resets waypointIdx", () => {
    const moveTargets: Array<{ x: number; y: number; roomName: string }> = [];
    globalScope["RoomPosition"] = class {
      x: number;
      y: number;
      roomName: string;
      constructor(x: number, y: number, roomName: string) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
      }
    };
    globalScope["Game"] = {
      time: 2025,
      rooms: {},
      map: { getRoomLinearDistance: () => 1 },
    };

    const courier = {
      name: "courier_1",
      spawning: false,
      fatigue: 0,
      pos: {
        x: 20,
        y: 20,
        roomName: "E2S37",
        inRangeTo: () => false,
      },
      store: { energy: 0, getFreeCapacity: () => 500 },
      memory: {
        role: "courier",
        targetRoom: "E2S37",
        donorRoom: "E1S37",
        waypoints: ["W1", "W2"],
        waypointIdx: 2,
        working: true,
        expandOpId: "op-1",
      },
      moveTo: (pos: { x: number; y: number; roomName: string }) => {
        moveTargets.push(pos);
        return 0;
      },
    } as unknown as Creep;

    runExpansionCreeps([courier], { "op-1": makeExpandOp("E2S37") });

    // Empty courier resets working=false and waypointIdx=0, heading back through W2 first.
    expect(courier.memory.working).toBe(false);
    expect(courier.memory.waypointIdx).toBe(0);
    expect(moveTargets[0]?.roomName).toBe("W2");
  });

  it("delivers couriers to the container closest to the controller and counts supply_energy progress", () => {
    const nearContainer = {
      structureType: "container",
      pos: { x: 24, y: 25 },
      store: { [RESOURCE_ENERGY]: 0, getFreeCapacity: () => 500 },
    };
    const farContainer = {
      structureType: "container",
      pos: { x: 2, y: 48 },
      store: { [RESOURCE_ENERGY]: 0, getFreeCapacity: () => 500 },
    };
    const targetRoom = {
      name: "E3S40",
      controller: {
        my: true,
        pos: {
          x: 25,
          y: 25,
          getRangeTo: (other: { x: number; y: number }) =>
            Math.max(Math.abs(other.x - 25), Math.abs(other.y - 25)),
        },
      },
      storage: null,
      terminal: null,
      find: (type: number) => (type === FIND_STRUCTURES ? [nearContainer, farContainer] : []),
      getTerrain: () => ({ get: () => 0 }),
    } as unknown as Room;

    globalScope["RoomPosition"] = class {
      x: number;
      y: number;
      roomName: string;
      constructor(x: number, y: number, roomName: string) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
      }
    };
    globalScope["Game"] = {
      time: 2026,
      creeps: {},
      rooms: { E3S40: targetRoom },
      map: { getRoomLinearDistance: () => 1 },
    };

    const transferSpy = vi.fn(() => 0);
    const courier = {
      name: "courier_E1S37_2",
      spawning: false,
      pos: { roomName: "E3S40", isNearTo: () => true },
      store: { [RESOURCE_ENERGY]: 500, getFreeCapacity: () => 0 },
      memory: {
        role: "courier",
        targetRoom: "E3S40",
        donorRoom: "E1S37",
        working: true,
        expandOpId: "op-supply-1",
      },
      transfer: transferSpy,
    } as unknown as Creep;

    const op = makeSupplyOp("E3S40", { targetEnergy: 100_000 });
    runExpansionCreeps([courier], { "op-supply-1": op });

    // The container next to the controller wins over the far corner one.
    expect(transferSpy).toHaveBeenCalledTimes(1);
    expect(transferSpy).toHaveBeenCalledWith(nearContainer, RESOURCE_ENERGY);
    expect(op.params.deliveredEnergy).toBe(500);
    expect(op.updatedAt).toBe(2026);
  });

  it("refuses to drain donor storage or donor containers once storage hits DONOR_STORAGE_RESERVE", () => {
    const withdrawSpy = vi.fn(() => 0);
    const donorContainer = {
      id: "c-donor",
      structureType: "container",
      pos: { x: 10, y: 10, getRangeTo: () => 1 },
      store: { [RESOURCE_ENERGY]: 1_500, getFreeCapacity: () => 500 },
    };
    const donorRoom = {
      name: "E1S36",
      storage: {
        id: "st-donor",
        my: true,
        pos: { x: 20, y: 20 },
        store: { [RESOURCE_ENERGY]: 100_000, getFreeCapacity: () => 900_000 },
      },
      terminal: null,
      find: (type: number) => (type === FIND_STRUCTURES ? [donorContainer] : []),
    } as unknown as Room;

    globalScope["Game"] = {
      time: 2030,
      creeps: {},
      rooms: { E1S36: donorRoom },
      map: { getRoomLinearDistance: () => 1 },
    };

    const courier = {
      name: "courier_E1S36_stop",
      spawning: false,
      pos: { roomName: "E1S36", isNearTo: () => true },
      store: { [RESOURCE_ENERGY]: 0, getFreeCapacity: () => 800 },
      memory: {
        role: "courier",
        targetRoom: "E2S37",
        donorRoom: "E1S36",
        working: false,
        expandOpId: "op-supply-1",
      },
      withdraw: withdrawSpy,
    } as unknown as Creep;

    runExpansionCreeps([courier], { "op-supply-1": makeSupplyOp("E2S37") });

    expect(withdrawSpy).not.toHaveBeenCalled();
    expect(courier.memory.working).toBe(false);
  });

  it("skips road construction sites for pioneers below RCL 4 while keeping core and rampart sites", () => {
    const road = { id: "road-1", my: true, structureType: "road", progress: 100 } as unknown as ConstructionSite;
    const rampart = { id: "ramp-1", my: true, structureType: "rampart", progress: 0 } as unknown as ConstructionSite;
    const spawn = { id: "spawn-1", my: true, structureType: "spawn", progress: 0 } as unknown as ConstructionSite;

    expect(selectPioneerConstructionSite([road], 2)).toBeUndefined();
    expect(selectPioneerConstructionSite([road, rampart], 2)?.id).toBe("ramp-1");
    expect(selectPioneerConstructionSite([road, rampart, spawn], 2)?.id).toBe("spawn-1");
    expect(selectPioneerConstructionSite([road], 4)?.id).toBe("road-1");
  });
});
