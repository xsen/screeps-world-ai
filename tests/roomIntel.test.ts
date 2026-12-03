import { classifyHostiles } from "../src/core/RoomIntel.ts";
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
