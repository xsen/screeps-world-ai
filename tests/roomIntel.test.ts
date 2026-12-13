const globalScope = globalThis as Record<string, unknown>;
globalScope["STRUCTURE_SPAWN"] = "spawn";

import { classifyHostiles, shouldInvalidateStaticCache } from "../src/core/RoomIntel.ts";
import { describe, expect, it } from "vitest";

interface FakeHostile {
  name: string;
  owner?: { username?: string };
}

function hostile(name: string, username?: string): FakeHostile {
  return username === undefined ? { name } : { name, owner: { username } };
}

describe("classifyHostiles", () => {
  it("separates NPC invaders from player hostiles", () => {
    const hostiles = [hostile("raider", "PlayerOne"), hostile("npc", "Invader")];

    const result = classifyHostiles(hostiles);

    expect(result.playerHostiles.map((creep) => creep.name)).toEqual(["raider"]);
    expect(result.invaders.map((creep) => creep.name)).toEqual(["npc"]);
  });

  it("drops source keepers from both buckets", () => {
    const hostiles = [hostile("keeper", "Source Keeper"), hostile("raider", "PlayerOne")];

    const result = classifyHostiles(hostiles);

    expect(result.playerHostiles.map((creep) => creep.name)).toEqual(["raider"]);
    expect(result.invaders).toEqual([]);
  });

  it("counts hostiles without an owner as player hostiles", () => {
    const result = classifyHostiles([hostile("ownerless")]);

    expect(result.playerHostiles.map((creep) => creep.name)).toEqual(["ownerless"]);
    expect(result.invaders).toEqual([]);
  });

  it("returns empty buckets for an empty room", () => {
    expect(classifyHostiles([])).toEqual({ playerHostiles: [], invaders: [] });
  });
});

describe("shouldInvalidateStaticCache", () => {
  const spawnStructure = [{ structureType: "spawn" }];
  const noSpawnStructures = [{ structureType: "wall" }, { structureType: "container" }];

  it("builds the cache the first time a room is scanned", () => {
    expect(shouldInvalidateStaticCache(undefined, noSpawnStructures)).toBe(true);
    expect(shouldInvalidateStaticCache(undefined, [])).toBe(true);
  });

  it("rebuilds a spawnless cache once the colony's first spawn appears", () => {
    expect(shouldInvalidateStaticCache({ hasSpawn: false }, spawnStructure)).toBe(true);
    expect(shouldInvalidateStaticCache({}, spawnStructure)).toBe(true);
  });

  it("keeps a cache that already covers a spawn", () => {
    expect(shouldInvalidateStaticCache({ hasSpawn: true }, spawnStructure)).toBe(false);
    expect(shouldInvalidateStaticCache({ hasSpawn: true }, noSpawnStructures)).toBe(false);
  });

  it("keeps a spawnless cache while the room still has no spawn", () => {
    expect(shouldInvalidateStaticCache({ hasSpawn: false }, noSpawnStructures)).toBe(false);
    expect(shouldInvalidateStaticCache({ hasSpawn: false }, [])).toBe(false);
  });
});
