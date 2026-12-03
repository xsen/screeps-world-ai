const globalScope = globalThis as Record<string, unknown>;
globalScope["RESOURCE_ENERGY"] = "energy";
globalScope["OK"] = 0;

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
});
