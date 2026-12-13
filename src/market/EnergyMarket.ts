import { STORAGE_RESERVE } from "../constants/economy.ts";
import { telemetry } from "../telemetry/TelemetryLogger.ts";
import type { OperationRecord, RoomSellProgress } from "../types/operation.ts";

/** Deals below this size are dust: the market fee is not worth the energy. */
const MIN_DEAL_LOT = 1000;
/** Minimum terminal energy before firing a deal while large target remains. */
const MIN_TERMINAL_DEAL_ENERGY = 10_000;

/** Structurally compatible with the `Order` records `Game.market.getAllOrders` returns. */
export interface EnergyBuyOrderLike {
  id: string;
  /** Absent for orders placed by players without visibility of their room. */
  roomName?: string;
  amount: number;
  price: number;
}

/** A fully costed deal: the amount to buy plus the energy the transaction itself costs. */
export interface EnergyDealSelection {
  orderId: string;
  /** Room the order sits in; energy is bought into `roomName`'s terminal. */
  destRoom: string;
  price: number;
  amount: number;
  /** Energy charged by the deal itself (terminal-to-terminal transfer). */
  txCost: number;
  /** Total energy charged by the deal: `amount + txCost`. */
  totalSpent: number;
  /** Credits per unit of energy actually spent, the value used for ranking. */
  effectivePrice: number;
  /** Credits the deal is charged: `amount * price`. */
  credits: number;
}

/**
 * Screeps' own transaction-cost formula, applied to a straight-line distance.
 *
 * Used as the fallback estimate when `Game.market.calcTransactionCost` is
 * unavailable, and by tests to model a distant order without the runtime.
 */
export function estimateEnergyTxCost(amount: number, linearDistance: number): number {
  if (amount <= 0 || linearDistance <= 0) {
    return 0;
  }
  return Math.ceil(amount * (1 - Math.exp(-linearDistance / 30)));
}

/**
 * Largest integer amount whose total charge (`amount + cost`) still fits the budget.
 *
 * `amount + calcCost(amount)` grows monotonically with `amount`, so a binary
 * search over `[0, min(budget, maxOrderAmount)]` finds the boundary exactly —
 * including the `Math.ceil` steps Screeps uses, where one extra unit of amount
 * can jump the cost by a whole unit.
 */
export function maxDealAmountForBudget(
  energyBudget: number,
  maxOrderAmount: number,
  calcCost: (amount: number) => number,
): number {
  if (energyBudget <= 0 || maxOrderAmount <= 0) {
    return 0;
  }

  let lo = 0;
  let hi = Math.min(Math.floor(energyBudget), Math.floor(maxOrderAmount));
  let best = 0;

  while (lo <= hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (mid + calcCost(mid) <= energyBudget) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return best;
}

/**
 * Chooses the buy order with the best *net* value for one terminal.
 *
 * A nominal price is not what the bot gains: the deal itself charges
 * `calcTransactionCost` energy, so the ranking uses `price * amount / (amount + txCost)`.
 * That is why a closer order with a slightly lower price beats a far, expensive
 * one whose transaction cost eats most of the profit. The chosen amount is
 * clamped to what the terminal and the remaining spend can actually pay for, so an
 * oversized order never turns into a deal that Screeps would refuse. Orders below
 * `minDealAmount` are skipped while there is real budget left, but once the
 * remaining spend drops below that floor the leftover dust is worth taking. Orders
 * sitting in the terminal's own room are never dealt.
 */
export function pickBestEnergyOrder(input: {
  roomName: string;
  terminalEnergy: number;
  remainingSpend: number;
  minEffectivePrice: number;
  minDealAmount?: number;
  orders: readonly EnergyBuyOrderLike[];
  calcCost: (amount: number, destRoom: string) => number;
}): EnergyDealSelection | undefined {
  const budget = Math.min(input.terminalEnergy, input.remainingSpend);
  if (budget <= 0) {
    return undefined;
  }

  const minLot = input.minDealAmount ?? MIN_DEAL_LOT;
  // Allow smaller residual lots only when the operation's remaining spend (not a half-empty terminal) is nearly done.
  const effectiveMin = input.remainingSpend < minLot * 2 ? 1 : minLot;
  let best: EnergyDealSelection | undefined;

  for (const order of input.orders) {
    const destRoom = order.roomName;
    if (
      destRoom === undefined ||
      destRoom === input.roomName ||
      order.amount <= 0 ||
      order.price <= 0 ||
      order.amount < effectiveMin ||
      order.price < input.minEffectivePrice ||
      (best !== undefined && order.price < best.effectivePrice)
    ) {
      continue;
    }

    const amount = maxDealAmountForBudget(budget, order.amount, (size) =>
      input.calcCost(size, destRoom),
    );
    if (amount <= 0 || amount < effectiveMin) {
      continue;
    }

    const txCost = input.calcCost(amount, destRoom);
    const totalSpent = amount + txCost;
    if (totalSpent <= 0) {
      continue;
    }

    const effectivePrice = (order.price * amount) / totalSpent;
    if (effectivePrice < input.minEffectivePrice) {
      continue;
    }

    const better =
      best === undefined ||
      effectivePrice > best.effectivePrice ||
      (effectivePrice === best.effectivePrice && amount > best.amount);

    if (better) {
      best = {
        orderId: order.id,
        destRoom,
        price: order.price,
        amount,
        txCost,
        totalSpent,
        effectivePrice,
        credits: order.price * amount,
      };
    }
  }

  return best;
}

/** Combined storage + terminal energy held by a room, ignoring unowned storage. */
function roomEnergyTotal(room: Room): number {
  const storageEnergy = room.storage?.my ? room.storage.store[RESOURCE_ENERGY] : 0;
  return storageEnergy + (room.terminal?.store[RESOURCE_ENERGY] ?? 0);
}

/**
 * A liquidation target is met once the leftover spend is smaller than one lot:
 * deals below `MIN_DEAL_LOT` are never worth making, so chasing the last few
 * units of the target would only spend credits on dust.
 */
function sellTargetReached(progress: RoomSellProgress): boolean {
  // With up to ~1:1 energy txCost, <= 2 * MIN_DEAL_LOT spend cannot guarantee a 1000-unit lot.
  return progress.targetSpend - progress.spentEnergy <= MIN_DEAL_LOT * 2;
}

/**
 * Creates or refreshes the liquidation progress entry for one room.
 *
 * The first time a room is seen its `startTotal` is frozen and the spend target
 * derived from it: `sellRatio` of the initial energy, capped so the room keeps
 * at least `STORAGE_RESERVE`. From then on the entry only syncs the `completed`
 * flag, which is reached either by spending the target or by draining the room
 * down to its reserve floor.
 */
export function initOrSyncRoomSellProgress(
  op: OperationRecord,
  room: Room,
  defaultReserve?: number,
): RoomSellProgress | undefined {
  if (!room.terminal?.my) {
    return undefined;
  }

  const progressMap = (op.params.sellProgress ??= {});

  if (progressMap[room.name] === undefined) {
    const startTotal = roomEnergyTotal(room);
    const ratio = Math.min(1, Math.max(0, op.params.sellRatio ?? 0.8));
    const reserveFloor = defaultReserve ?? STORAGE_RESERVE;
    const rawTarget = Math.floor(startTotal * ratio);
    const maxSpendable = Math.max(0, startTotal - reserveFloor);
    const targetSpend = Math.min(rawTarget, maxSpendable);

    progressMap[room.name] = {
      startTotal,
      targetSpend,
      spentEnergy: 0,
      soldEnergy: 0,
      creditsEarned: 0,
      reserveEnergy: startTotal - targetSpend,
      completed: targetSpend <= 0,
    };
  }

  const progress = progressMap[room.name];
  if (sellTargetReached(progress) || roomEnergyTotal(room) <= progress.reserveEnergy) {
    progress.completed = true;
  }

  return progress;
}

/** Market calls are guarded: a missing market object must never crash the tick. */
function safeGetAllOrders(): EnergyBuyOrderLike[] {
  try {
    return Game.market.getAllOrders({ type: ORDER_BUY, resourceType: RESOURCE_ENERGY });
  } catch {
    return [];
  }
}

function safeTransactionCost(amount: number, roomName: string, destRoom: string): number {
  try {
    const cost = Game.market.calcTransactionCost(amount, roomName, destRoom);
    return Number.isFinite(cost) && cost > 0 ? cost : 0;
  } catch {
    return 0;
  }
}

function tryDeal(orderId: string, amount: number, roomName: string): boolean {
  try {
    return Game.market.deal(orderId, amount, roomName) === OK;
  } catch {
    return false;
  }
}

/**
 * Runs the `sell_energy` operations: liquidates a share of each targeted room's
 * energy through the market, one deal per room per tick.
 *
 * The order list is fetched lazily and at most once per tick, and only when some
 * room can actually act (cooldown cleared, terminal holding energy). Every deal
 * is recorded on the operation's per-room progress so the plan survives restarts,
 * and an operation is closed as soon as all of its tracked rooms are done.
 */
export function processSellEnergyOperations(
  operations: Record<string, OperationRecord>,
  rooms: readonly Room[],
  tick: number,
  busyTerminals: Set<string> = new Set<string>(),
): Set<string> {
  let orders: EnergyBuyOrderLike[] | undefined;
  const dealtRoomsThisTick = busyTerminals;

  const fetchOrders = (): EnergyBuyOrderLike[] => {
    if (orders === undefined) {
      orders = safeGetAllOrders().map((o) => ({ ...o }));
    }
    return orders;
  };

  for (const op of Object.values(operations)) {
    if (op.type !== "sell_energy" || op.status !== "active") {
      continue;
    }

    const targetRooms =
      op.room === "*"
        ? rooms.filter((room) => room.controller?.my && room.terminal?.my)
        : rooms.filter(
            (room) => room.name === op.room && room.controller?.my && room.terminal?.my,
          );

    let trackedRooms = 0;
    let completedRooms = 0;

    for (const room of targetRooms) {
      const terminal = room.terminal;
      if (!terminal?.my) {
        continue;
      }

      const progress = initOrSyncRoomSellProgress(op, room);
      if (progress === undefined) {
        continue;
      }

      trackedRooms += 1;
      if (progress.completed) {
        completedRooms += 1;
        continue;
      }

      if (
        dealtRoomsThisTick.has(room.name) ||
        terminal.cooldown !== 0 ||
        terminal.store[RESOURCE_ENERGY] <= 0
      ) {
        continue;
      }

      const aboveReserve = Math.max(0, roomEnergyTotal(room) - progress.reserveEnergy);
      const effectiveRemaining = Math.min(progress.targetSpend - progress.spentEnergy, aboveReserve);
      const minTerminalStage = op.params.minTerminalEnergy ?? MIN_TERMINAL_DEAL_ENERGY;
      if (effectiveRemaining <= 0 || terminal.store[RESOURCE_ENERGY] < Math.min(minTerminalStage, effectiveRemaining)) {
        continue;
      }

      const availableOrders = fetchOrders();
      if (availableOrders.length === 0) {
        continue;
      }

      const selection = pickBestEnergyOrder({
        roomName: room.name,
        terminalEnergy: terminal.store[RESOURCE_ENERGY],
        remainingSpend: effectiveRemaining,
        minEffectivePrice: op.params.minEffectivePrice ?? 0,
        orders: availableOrders,
        calcCost: (amount, destRoom) => safeTransactionCost(amount, room.name, destRoom),
      });

      if (selection === undefined || !tryDeal(selection.orderId, selection.amount, room.name)) {
        continue;
      }

      dealtRoomsThisTick.add(room.name);
      const matchedOrder = availableOrders.find((o) => o.id === selection.orderId);
      if (matchedOrder) {
        matchedOrder.amount = Math.max(0, matchedOrder.amount - selection.amount);
      }

      progress.spentEnergy += selection.totalSpent;
      progress.soldEnergy += selection.amount;
      progress.creditsEarned += selection.credits;
      if (sellTargetReached(progress) || roomEnergyTotal(room) - selection.totalSpent <= progress.reserveEnergy) {
        progress.completed = true;
        completedRooms += 1;
      }

      telemetry.log(
        "info",
        "economy",
        room.name,
        `sold ${selection.amount} energy @${selection.price} to ${selection.destRoom} ` +
          `txCost=${selection.txCost} spent=${progress.spentEnergy}/${progress.targetSpend} ` +
          `credits=${progress.creditsEarned.toFixed(0)}`,
      );
    }

    // A room-specific operation whose room is visible but has no terminal has
    // nothing left to liquidate; an operation whose room is simply not visible
    // stays open until the room appears.
    const strandedRoom =
      op.room !== "*" &&
      targetRooms.length === 0 &&
      rooms.some((room) => room.name === op.room && !room.terminal?.my);

    if ((trackedRooms > 0 && completedRooms === trackedRooms) || strandedRoom) {
      op.status = "completed";
      op.updatedAt = tick;
    }
  }
  return dealtRoomsThisTick;
}
