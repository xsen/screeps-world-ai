const globalScope = globalThis as Record<string, unknown>;
globalScope["RESOURCE_ENERGY"] = "energy";
globalScope["OK"] = 0;
globalScope["STRUCTURE_STORAGE"] = "storage";
globalScope["STRUCTURE_LINK"] = "link";
globalScope["STRUCTURE_TERMINAL"] = "terminal";
globalScope["STRUCTURE_ROAD"] = "road";
globalScope["STRUCTURE_CONTAINER"] = "container";
globalScope["STRUCTURE_WALL"] = "wall";
globalScope["STRUCTURE_RAMPART"] = "rampart";

import { describe, expect, it } from "vitest";
import { classifyLinks } from "../src/colony/LinkController.ts";
import { hasSpawnRefillCreep } from "../src/colony/SpawnManager.ts";
import { executeTask } from "../src/tasks/executors/TaskExecutors.ts";
import { selectNearestCandidate } from "../src/tasks/executors/EnergySourceHelper.ts";
import type { TickRoomIntel } from "../src/core/RoomIntel.ts";
import type { TaskDescriptor } from "../src/types/task.ts";

function fakePos(x: number, y: number): RoomPosition {
  return {
    x,
    y,
    roomName: "W1N1",
    getRangeTo(other: { x: number; y: number }): number {
      return Math.max(Math.abs(x - other.x), Math.abs(y - other.y));
    },
  } as unknown as RoomPosition;
}

describe("classifyLinks", () => {
  it("separates source links, storage link, and controller link by range", () => {
    const s1 = { id: "s1", pos: fakePos(10, 10) };
    const s2 = { id: "s2", pos: fakePos(40, 40) };
    const storagePos = fakePos(25, 25);
    const controllerPos = fakePos(25, 10);

    const links = [
      { id: "link-s1", pos: fakePos(11, 10) },
      { id: "link-s2", pos: fakePos(40, 38) },
      { id: "link-storage", pos: fakePos(26, 25) },
      { id: "link-ctrl", pos: fakePos(25, 13) },
    ];

    const result = classifyLinks(links, [s1, s2], storagePos, controllerPos);

    expect(result.sourceLinks.map((l) => l.id)).toEqual(["link-s1", "link-s2"]);
    expect(result.storageLink?.id).toBe("link-storage");
    expect(result.controllerLink?.id).toBe("link-ctrl");
  });
});

describe("selectNearestCandidate", () => {
  it("picks the candidate with minimum range", () => {
    const chosen = selectNearestCandidate([
      { id: "far-drop", range: 18 },
      { id: "near-container", range: 4 },
      { id: "mid-storage", range: 9 },
    ]);

    expect(chosen?.id).toBe("near-container");
  });

  it("returns undefined for empty list", () => {
    expect(selectNearestCandidate([])).toBeUndefined();
  });
});

describe("hasSpawnRefillCreep", () => {
  it("ignores static miners, upgraders, wallbuilders, and defenders", () => {
    const fakeCreep = (role: string, carry = 50): Creep =>
      ({
        memory: { role },
        store: { getCapacity: () => carry },
      }) as unknown as Creep;

    expect(hasSpawnRefillCreep([fakeCreep("miner"), fakeCreep("upgrader"), fakeCreep("wallbuilder")])).toBe(
      false,
    );
    expect(hasSpawnRefillCreep([fakeCreep("miner"), fakeCreep("worker")])).toBe(true);
    expect(hasSpawnRefillCreep([fakeCreep("hauler")])).toBe(true);

    const expeditionPioneer = {
      memory: { role: "pioneer", targetRoom: "E2S37" },
      store: { getCapacity: () => 500 },
    } as unknown as Creep;
    expect(hasSpawnRefillCreep([fakeCreep("miner"), expeditionPioneer])).toBe(false);
  });
});

describe("executeTask haul completion", () => {
  it("completes haul once energy transfers into storage so higher-priority refill tasks can run", () => {
    const storagePos = fakePos(25, 25);
    const storage = {
      id: "storage-1",
      my: true,
      pos: storagePos,
      store: { getFreeCapacity: () => 50_000 },
    } as unknown as StructureStorage;

    globalScope["Game"] = {
      time: 100,
      getObjectById: () => null,
    };

    const creep = {
      name: "hauler_1",
      pos: { ...fakePos(25, 26), isNearTo: () => true },
      store: { energy: 400, getFreeCapacity: () => 0 },
      transfer: () => 0,
      memory: { role: "hauler" },
    } as unknown as Creep;

    const intel = {
      room: { name: "W1N1", storage },
      spawns: [],
      extensions: [],
      towers: [],
      containers: [],
    } as unknown as TickRoomIntel;

    const task: TaskDescriptor = {
      id: "W1N1:haul:c1",
      type: "haul",
      scope: "colony",
      room: "W1N1",
      priority: 55,
      requiredCap: { carry: 1 },
      createdAt: 90,
    };

    expect(executeTask(creep, task, intel)).toBe("completed");
  });

  it("clamps storage withdrawals so the sell reserve stays in the room", () => {
    const storagePos = fakePos(25, 25);
    const storage = {
      id: "storage-1",
      my: true,
      structureType: "storage",
      pos: storagePos,
      store: { energy: 10_500, getFreeCapacity: () => 50_000 },
    } as unknown as StructureStorage;

    globalScope["Game"] = {
      time: 100,
      getObjectById: (id: string) => (id === "storage-1" ? storage : null),
    };

    const withdrawn: { target: Structure; resource: string; amount: number }[] = [];
    const creep = {
      name: "hauler_1",
      pos: { ...fakePos(25, 26), isNearTo: () => true },
      store: { energy: 0, getFreeCapacity: () => 2_000 },
      withdraw: (target: Structure, resource: string, amount?: number) => {
        withdrawn.push({ target, resource, amount: amount ?? -1 });
        return 0;
      },
      memory: { role: "hauler" },
    } as unknown as Creep;

    const intel = {
      room: { name: "W1N1", storage },
      spawns: [],
      extensions: [],
      towers: [],
      containers: [{ id: "c1", pos: fakePos(24, 26), store: { energy: 1_000 } }],
    } as unknown as TickRoomIntel;

    const task: TaskDescriptor = {
      id: "W1N1:haul:terminal:terminal-1:0",
      type: "haul",
      scope: "colony",
      room: "W1N1",
      priority: 50,
      requiredCap: { carry: 1 },
      preferredRole: "hauler",
      targetId: "storage-1",
      secondaryTargetId: "terminal-1",
      opId: "op-sell",
      meta: { minSourceEnergy: 10_000 },
      createdAt: 100,
    };

    expect(executeTask(creep, task, intel)).toBe("executing");
    // Only the 500 above the reserve may leave the storage, even though the
    // hauler could carry 2000 and a container sits next to it.
    expect(withdrawn.length).toBe(1);
    expect(withdrawn[0].target).toBe(storage);
    expect(withdrawn[0].resource).toBe("energy");
    expect(withdrawn[0].amount).toBe(500);
  });

  it("completes a storage haul at the reserve instead of draining containers", () => {
    const storage = {
      id: "storage-1",
      my: true,
      structureType: "storage",
      pos: fakePos(25, 25),
      store: { energy: 10_000, getFreeCapacity: () => 50_000 },
    } as unknown as StructureStorage;

    globalScope["Game"] = {
      time: 101,
      getObjectById: (id: string) => (id === "storage-1" ? storage : null),
    };

    const withdrawn: { target: Structure; resource: string; amount: number }[] = [];
    const creep = {
      name: "hauler_2",
      pos: { ...fakePos(25, 26), isNearTo: () => true },
      store: { energy: 0, getFreeCapacity: () => 2_000 },
      withdraw: (target: Structure, resource: string, amount?: number) => {
        withdrawn.push({ target, resource, amount: amount ?? -1 });
        return 0;
      },
      memory: { role: "hauler" },
    } as unknown as Creep;

    const intel = {
      room: { name: "W1N1", storage },
      spawns: [],
      extensions: [],
      towers: [],
      containers: [{ id: "c1", pos: fakePos(24, 26), store: { energy: 1_000 } }],
    } as unknown as TickRoomIntel;

    const task: TaskDescriptor = {
      id: "W1N1:haul:terminal:terminal-1:0",
      type: "haul",
      scope: "colony",
      room: "W1N1",
      priority: 50,
      requiredCap: { carry: 1 },
      preferredRole: "hauler",
      targetId: "storage-1",
      secondaryTargetId: "terminal-1",
      opId: "op-sell",
      meta: { minSourceEnergy: 10_000 },
      createdAt: 100,
    };

    expect(executeTask(creep, task, intel)).toBe("completed");
    expect(withdrawn).toEqual([]);
  });
});

describe("executeTask pickup delivery", () => {
  const pickupTask: TaskDescriptor = {
    id: "W1N1:pickup:drop-1",
    type: "pickup",
    scope: "colony",
    room: "W1N1",
    priority: 40,
    requiredCap: { carry: 1 },
    createdAt: 100,
  };

  it("deposits a full creep into storage and completes the task", () => {
    const storage = {
      id: "storage-1",
      my: true,
      pos: fakePos(25, 25),
      store: { getFreeCapacity: () => 50_000 },
    } as unknown as StructureStorage;

    globalScope["Game"] = { time: 102, getObjectById: () => null };

    const transferred: { target: Structure; resource: string }[] = [];
    const creep = {
      name: "picker_1",
      pos: { ...fakePos(25, 26), isNearTo: () => true },
      store: { energy: 400, getFreeCapacity: () => 0 },
      transfer: (target: Structure, resource: string) => {
        transferred.push({ target, resource });
        return 0;
      },
      memory: { role: "worker" },
    } as unknown as Creep;

    const intel = {
      room: { name: "W1N1", storage },
      spawns: [],
      extensions: [],
      towers: [],
      droppedEnergy: [],
    } as unknown as TickRoomIntel;

    expect(executeTask(creep, pickupTask, intel)).toBe("completed");
    expect(transferred.length).toBe(1);
    expect(transferred[0].target).toBe(storage);
    expect(transferred[0].resource).toBe("energy");
  });

  it("keeps the task executing after an adjacent pickup so the creep delivers its load", () => {
    globalScope["Game"] = { time: 103, getObjectById: () => null };

    const picked: { id: string }[] = [];
    const creep = {
      name: "picker_2",
      pos: { ...fakePos(25, 25), isNearTo: () => true },
      store: { energy: 0, getFreeCapacity: () => 100 },
      pickup: (resource: Resource) => {
        picked.push({ id: (resource as unknown as { id: string }).id });
        return 0;
      },
      memory: { role: "worker" },
    } as unknown as Creep;

    const drop = { id: "drop-1", amount: 100, pos: fakePos(25, 26) };
    const intel = {
      room: { name: "W1N1" },
      spawns: [],
      extensions: [],
      towers: [],
      droppedEnergy: [drop],
    } as unknown as TickRoomIntel;

    // Returning "completed" here would drop the task with the energy still in
    // the creep, so the pile decays instead of reaching storage.
    expect(executeTask(creep, pickupTask, intel)).toBe("executing");
    expect(picked).toEqual([{ id: "drop-1" }]);
  });
});

describe("executeTask repair storage reserve", () => {
  it("lets vital road repair drain the storage to its low reserve", () => {
    const storage = {
      id: "storage-1",
      my: true,
      pos: fakePos(25, 25),
      store: { energy: 3_000, getFreeCapacity: () => 50_000 },
    } as unknown as StructureStorage;

    globalScope["Game"] = { time: 104, getObjectById: () => null };

    const withdrawn: Structure[] = [];
    const creep = {
      name: "builder_1",
      pos: { ...fakePos(25, 26), isNearTo: () => true },
      store: { energy: 0, getFreeCapacity: () => 500 },
      withdraw: (target: Structure) => {
        withdrawn.push(target);
        return 0;
      },
      repair: () => 0,
      memory: { role: "worker" },
    } as unknown as Creep;

    const road = { id: "road-1", structureType: "road", hits: 200, hitsMax: 1_000 };
    const intel = {
      room: { name: "W1N1", storage },
      structures: [road],
      containers: [],
      tombstonesWithEnergy: [],
      droppedEnergy: [],
    } as unknown as TickRoomIntel;

    const task: TaskDescriptor = {
      id: "W1N1:repair:road-1",
      type: "repair",
      scope: "colony",
      room: "W1N1",
      priority: 30,
      requiredCap: { carry: 1 },
      createdAt: 100,
    };

    // A road repair may drain the storage to 1_000, so with 3_000 stored the
    // builder refuels from it instead of stalling on the 10_000 default reserve.
    expect(executeTask(creep, task, intel)).toBe("executing");
    expect(withdrawn.length).toBe(1);
    expect(withdrawn[0]).toBe(storage);
  });
});
