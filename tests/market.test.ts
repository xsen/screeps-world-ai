/**
 * Screeps exposes `RESOURCE_ENERGY`, `OK`, `ORDER_BUY` and `Game` as runtime globals;
 * the vitest worker does not, so they are stubbed with their real values before the
 * module under test runs.
 */
const globalScope = globalThis as Record<string, unknown>;
globalScope["RESOURCE_ENERGY"] = "energy";
globalScope["OK"] = 0;
globalScope["ORDER_BUY"] = "buy";
// `TelemetryLogger.log` stamps its lines with `Game.time`.
globalScope["Game"] = { time: 5000 };

import { describe, expect, it } from "vitest";
import {
  estimateEnergyTxCost,
  initOrSyncRoomSellProgress,
  maxDealAmountForBudget,
  pickBestEnergyOrder,
  processSellEnergyOperations,
} from "../src/market/EnergyMarket.ts";
import type { EnergyBuyOrderLike } from "../src/market/EnergyMarket.ts";
import type { OperationRecord, RoomSellProgress } from "../src/types/operation.ts";

const TICK = 5000;

/** Straight-line distances the fake market charges for, keyed by destination room. */
const DISTANCES: Record<string, number> = {
  W2N2: 5,
  W10N10: 100,
  W5N5: 150,
};

const costTo = (amount: number, destRoom: string) =>
  estimateEnergyTxCost(amount, DISTANCES[destRoom] ?? 0);

function sellOp(room: string, params: OperationRecord["params"] = {}): OperationRecord {
  return {
    id: `op-sell-${room}`,
    type: "sell_energy",
    room,
    status: "active",
    createdAt: 10,
    updatedAt: 10,
    createdBy: "agent",
    params,
  };
}

function progressOf(op: OperationRecord, roomName: string): RoomSellProgress | undefined {
  return op.params.sellProgress?.[roomName];
}

function fakeRoom(
  name: string,
  opts: { terminalEnergy: number; storageEnergy?: number; cooldown?: number; terminal?: boolean },
): Room {
  const room: Record<string, unknown> = {
    name,
    controller: { my: true },
  };

  if (opts.terminal !== false) {
    room["terminal"] = {
      my: true,
      cooldown: opts.cooldown ?? 0,
      store: { [RESOURCE_ENERGY]: opts.terminalEnergy },
    };
  }

  if (opts.storageEnergy !== undefined) {
    room["storage"] = { my: true, store: { [RESOURCE_ENERGY]: opts.storageEnergy } };
  }

  return room as unknown as Room;
}

/**
 * Fake market: counts order queries, records every deal, and charges the Screeps
 * transaction cost for the distance table above.
 */
function fakeMarket(orders: readonly EnergyBuyOrderLike[]) {
  const stats = { orderQueries: 0, deals: [] as string[] };

  globalScope["Game"] = {
    time: TICK,
    market: {
      getAllOrders: () => {
        stats.orderQueries += 1;
        return orders.map((order) => ({ ...order }));
      },
      calcTransactionCost: (amount: number, _from: string, to: string) =>
        estimateEnergyTxCost(amount, DISTANCES[to] ?? 0),
      deal: (id: string, amount: number, roomName: string) => {
        stats.deals.push(`${id}:${amount}:${roomName}`);
        return OK;
      },
    },
  };

  return stats;
}

describe("estimateEnergyTxCost", () => {
  it("matches the Screeps formula", () => {
    expect(estimateEnergyTxCost(1000, 30)).toBe(Math.ceil(1000 * (1 - Math.exp(-1))));
    expect(estimateEnergyTxCost(1000, 30)).toBe(633);
    expect(estimateEnergyTxCost(1000, 100)).toBe(965);
  });

  it("is free for same-room, empty or negative deals", () => {
    expect(estimateEnergyTxCost(1000, 0)).toBe(0);
    expect(estimateEnergyTxCost(0, 10)).toBe(0);
    expect(estimateEnergyTxCost(-5, 10)).toBe(0);
  });
});

describe("maxDealAmountForBudget", () => {
  const cost = (amount: number) => estimateEnergyTxCost(amount, 30);

  it("finds the exact boundary where amount + ceil-rounded cost fits the budget", () => {
    // 999 + ceil(999 * 0.63212) = 999 + 632 = 1631 fits; 1000 + 633 = 1633 does not.
    expect(maxDealAmountForBudget(1632, 5000, cost)).toBe(999);
    expect(maxDealAmountForBudget(1631, 5000, cost)).toBe(999);
    expect(maxDealAmountForBudget(1630, 5000, cost)).toBe(998);
  });

  it("caps the result at the order amount", () => {
    expect(maxDealAmountForBudget(10_000, 500, cost)).toBe(500);
  });

  it("returns 0 for an empty budget or when no positive amount fits", () => {
    expect(maxDealAmountForBudget(0, 5000, cost)).toBe(0);
    expect(maxDealAmountForBudget(-10, 5000, cost)).toBe(0);
    // 1 + ceil(1 * 0.63212) = 2 > 1, so even a single unit does not fit.
    expect(maxDealAmountForBudget(1, 5000, cost)).toBe(0);
  });
});

describe("pickBestEnergyOrder", () => {
  it("prefers the higher net effective price over the higher nominal price", () => {
    const selection = pickBestEnergyOrder({
      roomName: "W1N1",
      terminalEnergy: 20_000,
      remainingSpend: 20_000,
      minEffectivePrice: 0.5,
      orders: [
        { id: "far-expensive", roomName: "W10N10", amount: 5_000, price: 1.2 },
        { id: "near-cheaper", roomName: "W2N2", amount: 5_000, price: 0.9 },
      ],
      calcCost: costTo,
    });

    // Near: 5000 + 768 txCost -> 0.780/unit. Far: 5000 + 4822 txCost -> 0.611/unit.
    expect(selection?.orderId).toBe("near-cheaper");
    expect(selection?.txCost).toBe(768);
    expect(selection?.totalSpent).toBe(5_768);
    expect(selection?.effectivePrice).toBeCloseTo(4_500 / 5_768, 10);
    expect(selection?.credits).toBe(4_500);
  });

  it("shrinks an oversized order to what the budget can pay for", () => {
    const selection = pickBestEnergyOrder({
      roomName: "W1N1",
      terminalEnergy: 100_000,
      remainingSpend: 25_000,
      minEffectivePrice: 0,
      orders: [{ id: "huge", roomName: "W10N10", amount: 50_000, price: 1.5 }],
      calcCost: costTo,
    });

    // 12_727 + ceil(12_727 * 0.96435) = 12_727 + 12_273 = 25_000 fits exactly.
    expect(selection?.amount).toBe(12_727);
    expect(selection?.txCost).toBe(12_273);
    expect(selection?.totalSpent).toBe(25_000);
  });

  it("skips dust orders below the 1000 default while real budget remains", () => {
    const selection = pickBestEnergyOrder({
      roomName: "W1N1",
      terminalEnergy: 50_000,
      remainingSpend: 50_000,
      minEffectivePrice: 0,
      orders: [{ id: "dust", roomName: "W2N2", amount: 500, price: 2 }],
      calcCost: costTo,
    });

    expect(selection).toBeUndefined();
  });

  it("skips small partial terminal energy when large operation spend remains", () => {
    const selection = pickBestEnergyOrder({
      roomName: "W1N1",
      terminalEnergy: 800,
      remainingSpend: 50_000,
      minEffectivePrice: 0,
      orders: [{ id: "large", roomName: "W2N2", amount: 50_000, price: 2 }],
      calcCost: costTo,
    });

    expect(selection).toBeUndefined();
  });

  it("takes the leftover dust once the spend budget drops below the floor", () => {
    const selection = pickBestEnergyOrder({
      roomName: "W1N1",
      terminalEnergy: 50_000,
      remainingSpend: 400,
      minEffectivePrice: 0,
      orders: [{ id: "dust", roomName: "W2N2", amount: 400, price: 2 }],
      calcCost: costTo,
    });

    // 346 + ceil(346 * 0.15347) = 400 is the largest deal a 400 budget can pay for.
    expect(selection?.orderId).toBe("dust");
    expect(selection?.amount).toBe(346);
    expect(selection?.totalSpent).toBe(400);
  });

  it("skips orders whose txCost eats the profit below minEffectivePrice", () => {
    const selection = pickBestEnergyOrder({
      roomName: "W1N1",
      terminalEnergy: 50_000,
      remainingSpend: 50_000,
      minEffectivePrice: 0.1,
      // 0.05 * 5000 / 5768 = 0.043 < 0.1
      orders: [{ id: "cheap", roomName: "W2N2", amount: 5_000, price: 0.05 }],
      calcCost: costTo,
    });

    expect(selection).toBeUndefined();
  });

  it("ignores unusable orders, own-room orders and an exhausted budget", () => {
    const base = {
      roomName: "W1N1",
      terminalEnergy: 50_000,
      remainingSpend: 50_000,
      minEffectivePrice: 0,
      calcCost: costTo,
    };

    expect(
      pickBestEnergyOrder({
        ...base,
        orders: [
          { id: "no-room", amount: 5_000, price: 1 },
          { id: "empty", roomName: "W2N2", amount: 0, price: 1 },
          { id: "free", roomName: "W2N2", amount: 5_000, price: 0 },
          { id: "own-room", roomName: "W1N1", amount: 5_000, price: 3 },
        ],
      }),
    ).toBeUndefined();

    expect(
      pickBestEnergyOrder({
        ...base,
        terminalEnergy: 0,
        orders: [{ id: "near-cheaper", roomName: "W2N2", amount: 5_000, price: 1 }],
      }),
    ).toBeUndefined();
  });
});

describe("initOrSyncRoomSellProgress", () => {
  it("freezes the target spend at 80% of the initial energy, floored by the reserve", () => {
    const op = sellOp("W1N1");
    const room = fakeRoom("W1N1", { terminalEnergy: 100_000, storageEnergy: 400_000 });

    const progress = initOrSyncRoomSellProgress(op, room);

    expect(progress?.startTotal).toBe(500_000);
    expect(progress?.targetSpend).toBe(400_000);
    expect(progress?.reserveEnergy).toBe(100_000);
    expect(progress?.completed).toBe(false);
    // The entry is created once: a later call keeps the frozen numbers.
    expect(initOrSyncRoomSellProgress(op, fakeRoom("W1N1", { terminalEnergy: 10 }))).toBe(progress);
  });

  it("completes immediately when the room holds no more than its reserve", () => {
    const op = sellOp("W1N1");
    const progress = initOrSyncRoomSellProgress(op, fakeRoom("W1N1", { terminalEnergy: 5_000 }));

    expect(progress?.targetSpend).toBe(0);
    expect(progress?.reserveEnergy).toBe(5_000);
    expect(progress?.completed).toBe(true);
  });

  it("honours an explicit reserve override", () => {
    const op = sellOp("W1N1", { sellRatio: 0.9 });
    const progress = initOrSyncRoomSellProgress(op, fakeRoom("W1N1", { terminalEnergy: 5_000 }), 1_000);

    // floor(5_000 * 0.9) = 4_500, capped by startTotal - 1_000 = 4_000.
    expect(progress?.targetSpend).toBe(4_000);
    expect(progress?.reserveEnergy).toBe(1_000);
    expect(progress?.completed).toBe(false);
  });

  it("returns nothing for a room without an owned terminal", () => {
    const op = sellOp("W3W3");
    const room = fakeRoom("W3W3", { terminalEnergy: 0, terminal: false });

    expect(initOrSyncRoomSellProgress(op, room)).toBeUndefined();
    expect(op.params.sellProgress).toBeUndefined();
  });
});

describe("processSellEnergyOperations", () => {
  it("initialises an 80% target spend, executes the best deal and books the credits", () => {
    const op = sellOp("W1N1");
    const rooms = [fakeRoom("W1N1", { terminalEnergy: 100_000, storageEnergy: 400_000 })];
    const stats = fakeMarket([{ id: "order-1", roomName: "W10N10", amount: 50_000, price: 1.5 }]);

    processSellEnergyOperations({ [op.id]: op }, rooms, TICK);

    const progress = progressOf(op, "W1N1");
    expect(progress?.startTotal).toBe(500_000);
    expect(progress?.targetSpend).toBe(400_000);
    expect(progress?.reserveEnergy).toBe(100_000);
    expect(stats.deals).toEqual(["order-1:50000:W1N1"]);
    // 50_000 bought + ceil(50_000 * 0.96435) = 48_217 txCost.
    expect(progress?.spentEnergy).toBe(98_217);
    expect(progress?.soldEnergy).toBe(50_000);
    expect(progress?.creditsEarned).toBe(75_000);
    expect(progress?.completed).toBe(false);
    expect(op.status).toBe("active");
  });

  it("marks the operation completed once every tracked room reaches its target spend", () => {
    const op = sellOp("W1N1", { sellRatio: 0.05 });
    const rooms = [fakeRoom("W1N1", { terminalEnergy: 100_000, storageEnergy: 400_000 })];
    const stats = fakeMarket([{ id: "order-1", roomName: "W10N10", amount: 50_000, price: 1.5 }]);

    processSellEnergyOperations({ [op.id]: op }, rooms, TICK);

    // targetSpend = floor(500_000 * 0.05) = 25_000, spent by one clamped deal.
    expect(progressOf(op, "W1N1")?.targetSpend).toBe(25_000);
    expect(progressOf(op, "W1N1")?.spentEnergy).toBe(25_000);
    expect(progressOf(op, "W1N1")?.completed).toBe(true);
    expect(op.status).toBe("completed");
    expect(op.updatedAt).toBe(TICK);
    expect(stats.deals).toEqual(["order-1:12727:W1N1"]);
  });

  it("queries the market once per tick and never re-deals a drained order", () => {
    const op = sellOp("*");
    const rooms = [
      fakeRoom("W1N1", { terminalEnergy: 100_000, storageEnergy: 400_000 }),
      fakeRoom("W2N2", { terminalEnergy: 80_000, storageEnergy: 0 }),
    ];
    const stats = fakeMarket([
      { id: "order-1", roomName: "W10N10", amount: 20_000, price: 1.5 },
      { id: "order-2", roomName: "W5N5", amount: 20_000, price: 1.5 },
    ]);

    processSellEnergyOperations({ [op.id]: op }, rooms, TICK);

    expect(stats.orderQueries).toBe(1);
    // W1N1 takes the closer order-1; its amount is spent, so W2N2 takes order-2.
    expect(stats.deals).toEqual(["order-1:20000:W1N1", "order-2:20000:W2N2"]);
    expect(progressOf(op, "W1N1")?.spentEnergy).toBe(20_000 + estimateEnergyTxCost(20_000, 100));
    expect(progressOf(op, "W2N2")?.spentEnergy).toBe(20_000 + estimateEnergyTxCost(20_000, 150));
    expect(op.status).toBe("active");
  });

  it("never touches the market when no terminal can act", () => {
    const op = sellOp("W1N1");
    const rooms = [fakeRoom("W1N1", { terminalEnergy: 100_000, cooldown: 3 })];
    const stats = fakeMarket([{ id: "order-1", roomName: "W2N2", amount: 50_000, price: 1.5 }]);

    processSellEnergyOperations({ [op.id]: op }, rooms, TICK);

    expect(stats.orderQueries).toBe(0);
    expect(stats.deals).toEqual([]);
    expect(progressOf(op, "W1N1")?.targetSpend).toBe(80_000);
    expect(progressOf(op, "W1N1")?.completed).toBe(false);
    expect(op.status).toBe("active");
  });

  it("completes a room-specific operation when that room has no terminal", () => {
    const op = sellOp("W3W3");
    const rooms = [fakeRoom("W3W3", { terminalEnergy: 0, terminal: false })];
    const stats = fakeMarket([]);

    processSellEnergyOperations({ [op.id]: op }, rooms, TICK);

    expect(stats.orderQueries).toBe(0);
    expect(op.params.sellProgress).toBeUndefined();
    expect(op.status).toBe("completed");
    expect(op.updatedAt).toBe(TICK);
  });

  it("leaves the operation open while its room is not visible", () => {
    const op = sellOp("W9W9");
    const rooms = [fakeRoom("W1N1", { terminalEnergy: 100_000, storageEnergy: 400_000 })];
    const stats = fakeMarket([{ id: "order-1", roomName: "W2N2", amount: 50_000, price: 1.5 }]);

    processSellEnergyOperations({ [op.id]: op }, rooms, TICK);

    expect(stats.deals).toEqual([]);
    expect(op.params.sellProgress).toBeUndefined();
    expect(op.status).toBe("active");
  });

  it("ignores operations that are not active sell_energy operations", () => {
    const sell = sellOp("W1N1");
    sell.status = "completed";
    const defend = sellOp("W2N2");
    defend.type = "defend_room";

    const stats = fakeMarket([{ id: "order-1", roomName: "W2N2", amount: 50_000, price: 1.5 }]);
    processSellEnergyOperations({ [sell.id]: sell, [defend.id]: defend }, [], TICK);

    expect(stats.orderQueries).toBe(0);
    expect(sell.params.sellProgress).toBeUndefined();
    expect(defend.params.sellProgress).toBeUndefined();
  });

  it("caps deal size at roomEnergyTotal - reserveEnergy when storage drops below reserve", () => {
    const op = sellOp("W1N1", {
      sellProgress: {
        W1N1: {
          startTotal: 500_000,
          targetSpend: 400_000,
          spentEnergy: 100_000,
          soldEnergy: 90_000,
          creditsEarned: 180_000,
          reserveEnergy: 100_000,
          completed: false,
        },
      },
    });
    // Storage was spent down to 10k while terminal still has 150k -> total 160k -> only 60k above reserve.
    const rooms = [fakeRoom("W1N1", { terminalEnergy: 150_000, storageEnergy: 10_000 })];
    const stats = fakeMarket([{ id: "order-1", roomName: "W2N2", amount: 150_000, price: 2 }]);

    processSellEnergyOperations({ [op.id]: op }, rooms, TICK);

    const progress = progressOf(op, "W1N1");
    expect(progress?.spentEnergy).toBeGreaterThan(100_000);
    expect(progress?.spentEnergy).toBeLessThanOrEqual(160_000);
    // Combined room energy left after spending must stay >= 100_000 reserveEnergy.
    const spentThisTick = (progress?.spentEnergy ?? 0) - 100_000;
    expect(160_000 - spentThisTick).toBeGreaterThanOrEqual(100_000);
    expect(progress?.completed).toBe(true);
    expect(stats.deals).toHaveLength(1);
  });

  it("executes at most one deal per room per tick when two sell_energy operations overlap", () => {
    const localOp = sellOp("W1N1");
    const wildOp = sellOp("*");
    const rooms = [fakeRoom("W1N1", { terminalEnergy: 100_000, storageEnergy: 400_000 })];
    const stats = fakeMarket([{ id: "order-1", roomName: "W2N2", amount: 50_000, price: 2 }]);

    processSellEnergyOperations({ [localOp.id]: localOp, [wildOp.id]: wildOp }, rooms, TICK);

    expect(stats.deals).toHaveLength(1);
  });

  it("waits to accumulate MIN_TERMINAL_DEAL_ENERGY before burning cooldown while large spend remains", () => {
    const op = sellOp("W1N1");
    const rooms = [fakeRoom("W1N1", { terminalEnergy: 2_000, storageEnergy: 400_000 })];
    const stats = fakeMarket([{ id: "order-1", roomName: "W2N2", amount: 50_000, price: 2 }]);

    processSellEnergyOperations({ [op.id]: op }, rooms, TICK);

    expect(stats.orderQueries).toBe(0);
    expect(stats.deals).toEqual([]);
  });
});
