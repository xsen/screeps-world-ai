import {
  analyzePerimeterGrid,
  packPos,
  unpackPosXY,
} from "../src/defense/PerimeterAnalyzer.ts";
import { describe, expect, it } from "vitest";

const GRID = 50;
const CENTER = 25;

function chebyshev(x: number, y: number): number {
  return Math.max(Math.abs(x - CENTER), Math.abs(y - CENTER));
}

/** Every tile of the square rings at those Chebyshev distances from the centre. */
function ringTiles(distances: readonly number[]): { x: number; y: number }[] {
  const tiles: { x: number; y: number }[] = [];
  for (let x = 0; x < GRID; x += 1) {
    for (let y = 0; y < GRID; y += 1) {
      if (distances.includes(chebyshev(x, y))) {
        tiles.push({ x, y });
      }
    }
  }
  return tiles;
}

function shellRamparts(
  distances: readonly number[],
  breaches: readonly { x: number; y: number }[] = [],
): { id: string; x: number; y: number }[] {
  return ringTiles(distances)
    .filter((tile) => !breaches.some((b) => b.x === tile.x && b.y === tile.y))
    .map((tile) => ({ id: `rampart-${tile.x}-${tile.y}`, x: tile.x, y: tile.y }));
}

const EXITS = [
  { x: 0, y: CENTER },
  { x: GRID - 1, y: CENTER },
  { x: CENTER, y: 0 },
  { x: CENTER, y: GRID - 1 },
];

const OPEN_TERRAIN = () => false;

describe("packPos / unpackPosXY", () => {
  it("round-trips every tile", () => {
    for (let x = 0; x < GRID; x += 1) {
      for (let y = 0; y < GRID; y += 1) {
        expect(unpackPosXY(packPos(x, y))).toEqual({ x, y });
      }
    }
  });

  it("packs as x * 50 + y", () => {
    expect(packPos(0, 0)).toBe(0);
    expect(packPos(1, 0)).toBe(50);
    expect(packPos(49, 49)).toBe(2499);
  });
});

describe("analyzePerimeterGrid", () => {
  // A width-3 rampart shell: rings 5, 6 and 7 around the centre.
  const ramparts = shellRamparts([5, 6, 7]);
  const walls = [
    { id: "wall-24-25", x: 24, y: 25 },
    { id: "wall-26-25", x: 26, y: 25 },
  ];

  const result = analyzePerimeterGrid({
    exits: EXITS,
    isWallTerrain: OPEN_TERRAIN,
    ramparts,
    walls,
    coreAnchors: [{ x: CENTER, y: CENTER }],
  });

  it("marks the 1-tile outer ring around the shell as border tiles", () => {
    const expected = new Set(ringTiles([8]).map((tile) => packPos(tile.x, tile.y)));

    expect(new Set(result.borderPacked)).toEqual(expected);
    expect(result.borderPacked).toHaveLength(expected.size);
  });

  it("classifies only the outermost ramparts as the outer shell", () => {
    const expected = new Set(
      ringTiles([7]).map((tile) => `rampart-${tile.x}-${tile.y}`),
    );

    expect(new Set(result.outerRampartIds)).toEqual(expected);
  });

  it("keeps the inner shell layers and walls as inner fortification", () => {
    const expected = new Set([
      ...ringTiles([5, 6]).map((tile) => `rampart-${tile.x}-${tile.y}`),
      ...walls.map((wall) => wall.id),
    ]);

    expect(new Set(result.innerFortIds)).toEqual(expected);
  });

  it("reports an intact core while the shell holds", () => {
    expect(result.intact).toBe(true);
  });

  it("reports a breached core when the shell is tunnelled", () => {
    const breached = analyzePerimeterGrid({
      exits: EXITS,
      isWallTerrain: OPEN_TERRAIN,
      ramparts: shellRamparts([5, 6, 7], [
        { x: 18, y: CENTER },
        { x: 19, y: CENTER },
        { x: 20, y: CENTER },
      ]),
      walls,
      coreAnchors: [{ x: CENTER, y: CENTER }],
    });

    expect(breached.intact).toBe(false);
  });

  it("records a rampart sitting on an exit without walking past it", () => {
    const result = analyzePerimeterGrid({
      exits: [{ x: 0, y: CENTER }],
      isWallTerrain: OPEN_TERRAIN,
      ramparts: [{ id: "gate-0-25", x: 0, y: CENTER }],
      walls: [],
      coreAnchors: [{ x: CENTER, y: CENTER }],
    });

    expect(result.outerRampartIds).toEqual(["gate-0-25"]);
    expect(result.borderPacked).toEqual([]);
    expect(result.intact).toBe(true);
  });

  it("treats terrain walls as impassable", () => {
    // A solid wall column at x = 1 seals the room off from the single exit.
    const result = analyzePerimeterGrid({
      exits: [{ x: 0, y: CENTER }],
      isWallTerrain: (x: number) => x >= 1,
      ramparts: [{ id: "rampart-2-25", x: 2, y: CENTER }],
      walls: [],
      coreAnchors: [{ x: CENTER, y: CENTER }],
    });

    expect(result.borderPacked).toEqual([]);
    expect(result.outerRampartIds).toEqual([]);
    expect(result.intact).toBe(true);
  });

  it("treats constructed walls as impassable barriers when mixed with ramparts", () => {
    const result = analyzePerimeterGrid({
      exits: [{ x: 0, y: CENTER }],
      isWallTerrain: OPEN_TERRAIN,
      ramparts: [{ id: "gate-1", x: 5, y: CENTER }],
      walls: Array.from({ length: 50 }, (_, y) => ({
        id: `wall-5-${y}`,
        x: 5,
        y,
      })).filter((w) => w.y !== CENTER),
      coreAnchors: [{ x: CENTER, y: CENTER }],
    });

    expect(result.outerRampartIds).toEqual(["gate-1"]);
    expect(result.intact).toBe(true);
  });
});
