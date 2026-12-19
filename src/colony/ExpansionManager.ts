import { Priority } from "../constants/priorities.ts";
import { buildClaimerBody, buildCourierBody, buildPioneerBody, calcBodyCost } from "./BodyBuilder.ts";
import { estimateEnergyTxCost, maxDealAmountForBudget } from "../market/EnergyMarket.ts";
import { moveCreep } from "../movement/MoveHelper.ts";
import { roomIntel, type TickRoomIntel } from "../core/RoomIntel.ts";
import { acquireEnergy, nearestObject } from "../tasks/executors/EnergySourceHelper.ts";
import { telemetry } from "../telemetry/TelemetryLogger.ts";
import type { SpawnQueue } from "./SpawnManager.ts";
import type { OperationRecord } from "../types/operation.ts";

/** A colony must be mature enough to spare creeps and energy for an expansion. */
const MIN_DONOR_RCL = 6;
/** Below this a donor cannot even afford a claimer body, so it is not a donor. */
const MIN_DONOR_CAPACITY = 650;
/** Storage energy that makes a donor "funded": couriers can shuttle real loads. */
const FUNDED_STORAGE = 20_000;
/** Target storage level an expansion is still trying to reach. */
const TARGET_STORAGE_GOAL = 150_000;
/** Donor storage must stay above this to spare energy for the new room. */
const DONOR_STORAGE_RESERVE = 100_000;
/** Energy staged per terminal bridge, before transaction cost is clamped in. */
const BRIDGE_AMOUNT = 15_000;
/** Donor terminal must hold this much before a bridge is worth firing. */
const BRIDGE_TERMINAL_SOURCE = 25_000;
/** Target terminal must be able to receive this much without overflowing. */
const BRIDGE_TERMINAL_SPACE = 15_000;
/** Target RCL at which a colony is considered mature enough to keep expanding without pioneers. */
const CRITICAL_RAMPART_HITS = 5_000;
const DOWNGRADE_GUARD = 3_000;
/** A target colony is self-sufficient once it can afford a real body. */
const MIN_TARGET_CAPACITY = 800;
/** Default cumulative energy goal for a `supply_energy` operation. */
const DEFAULT_SUPPLY_TARGET_ENERGY = 100_000;

/** Roles this module knows how to spawn, travel and run. */
type ExpansionRole = "claimer" | "pioneer" | "courier";
const EXPANSION_ROLES: readonly ExpansionRole[] = ["claimer", "pioneer", "courier"];

/**
 * A colony room that could donate claimers, pioneers and energy to a new room.
 * Built from live room objects by `planExpansionOperations`, and exported so
 * callers (and tests) can drive donor selection directly.
 */
export interface DonorRoomCandidate {
  name: string;
  rcl: number;
  hasSpawn: boolean;
  storageEnergy: number;
  energyCapacity: number;
}

/** Whether a room is mature enough to donate creeps to an expansion. */
function isEligibleDonor(candidate: DonorRoomCandidate, targetRoom: string): boolean {
  return (
    candidate.name !== targetRoom &&
    candidate.hasSpawn &&
    candidate.rcl >= MIN_DONOR_RCL &&
    candidate.energyCapacity >= MIN_DONOR_CAPACITY
  );
}

/**
 * Picks the donor colony for an expansion.
 *
 * An explicit donor is honoured only when it is actually eligible, so a stale
 * `params.donorRoom` cannot starve the operation forever. Otherwise a funded
 * donor (storage at least `FUNDED_STORAGE`) is preferred, ranked by linear
 * distance with ties broken towards the richer storage, which keeps the choice
 * stable across ticks.
 */
export function pickDonorRoom(
  targetRoom: string,
  candidates: readonly DonorRoomCandidate[],
  explicitDonor?: string,
  calcDistance?: (a: string, b: string) => number,
): string | undefined {
  const distance =
    calcDistance ?? ((a: string, b: string) => Game.map.getRoomLinearDistance(a, b));

  if (explicitDonor !== undefined) {
    const explicit = candidates.find((candidate) => candidate.name === explicitDonor);
    if (explicit === undefined || !isEligibleDonor(explicit, targetRoom)) {
      return undefined;
    }
    return explicit.name;
  }

  const eligible = candidates.filter((candidate) => isEligibleDonor(candidate, targetRoom));
  if (eligible.length === 0) {
    return undefined;
  }

  const funded = eligible.filter((candidate) => candidate.storageEnergy >= FUNDED_STORAGE);
  const pool = funded.length > 0 ? funded : eligible;

  let best = pool[0];
  for (let i = 1; i < pool.length; i += 1) {
    const candidate = pool[i];
    const candidateDistance = distance(candidate.name, targetRoom);
    const bestDistance = distance(best.name, targetRoom);
    if (
      candidateDistance < bestDistance ||
      (candidateDistance === bestDistance && candidate.storageEnergy > best.storageEnergy)
    ) {
      best = candidate;
    }
  }
  return best.name;
}

/** Live state of the target room plus the donor's bank, read by the caller. */
export interface ExpansionNeedInput {
  op: OperationRecord;
  targetVisible: boolean;
  targetOwned: boolean;
  targetRcl: number;
  targetSpawnsCount: number;
  targetEnergyCapacity: number;
  targetHasStorage: boolean;
  targetStorageEnergy: number;
  /** True when the target has at least one container with free capacity. */
  targetHasContainerSpace?: boolean;
  donorStorageEnergy: number;
}

/** How many creeps of each expansion role the operation wants right now. */
export interface ExpansionNeeds {
  completed: boolean;
  desiredClaimers: number;
  desiredPioneers: number;
  desiredCouriers: number;
}

/**
 * Turns operation params and room state into the staffing the expansion lacks.
 *
 * Claiming precedes settling, settling precedes building, so a neutral room only
 * asks for a claimer plus its pioneer crew, and couriers only appear once the
 * target has a storage worth filling and the donor has one worth draining.
 */
export function computeExpansionNeeds(input: ExpansionNeedInput): ExpansionNeeds {
  const targetRclGoal = input.op.params.targetRcl ?? 8;

  if (input.targetOwned && input.targetRcl >= targetRclGoal) {
    return { completed: true, desiredClaimers: 0, desiredPioneers: 0, desiredCouriers: 0 };
  }

  const desiredClaimers = !input.targetOwned ? 1 : 0;

  const needsPioneers =
    !input.targetVisible ||
    !input.targetOwned ||
    input.targetSpawnsCount === 0 ||
    input.targetEnergyCapacity < MIN_TARGET_CAPACITY;
  const desiredPioneers = needsPioneers ? (input.op.params.pioneerCount ?? 2) : 0;

  const hasReceiver = input.targetHasStorage
    ? input.targetStorageEnergy < TARGET_STORAGE_GOAL
    : Boolean(input.targetHasContainerSpace);
  const minDonor = input.op.params.minDonorStorage ?? DONOR_STORAGE_RESERVE;
  const needsCouriers =
    input.targetOwned &&
    hasReceiver &&
    input.donorStorageEnergy > minDonor;
  const defaultCouriers =
    input.targetHasStorage && input.donorStorageEnergy >= minDonor + 150_000 ? 2 : 1;
  const desiredCouriers = needsCouriers ? (input.op.params.courierCount ?? defaultCouriers) : 0;

  return { completed: false, desiredClaimers, desiredPioneers, desiredCouriers };
}

/**
 * How much energy a `supply_energy` operation still wants and how many couriers
 * it should have out right now.
 *
 * A storage target is judged by its live stock; a room without storage is
 * judged by the cumulative `deliveredEnergy` counter, since containers drain
 * back into the room's economy and cannot be measured directly.
 */
export interface SupplyNeedInput {
  op: OperationRecord;
  targetVisible: boolean;
  targetOwned: boolean;
  targetHasStorage: boolean;
  targetStorageEnergy: number;
  targetHasContainerSpace: boolean;
  donorStorageEnergy: number;
}

/** Staffing decision for a `supply_energy` operation on this tick. */
export interface SupplyNeeds {
  completed: boolean;
  desiredCouriers: number;
}

/** Pure evaluator for `supply_energy`: done when the goal is reached, couriers otherwise. */
export function computeSupplyNeeds(input: SupplyNeedInput): SupplyNeeds {
  const goal = input.op.params.targetEnergy ?? DEFAULT_SUPPLY_TARGET_ENERGY;
  const minDonor = input.op.params.minDonorStorage ?? DONOR_STORAGE_RESERVE;
  const delivered = input.op.params.deliveredEnergy ?? 0;

  const completed = input.targetHasStorage
    ? input.targetStorageEnergy >= goal
    : delivered >= goal;
  if (completed) {
    return { completed: true, desiredCouriers: 0 };
  }

  const hasReceiver = input.targetHasStorage || input.targetHasContainerSpace;
  const needsCouriers = input.targetOwned && hasReceiver && input.donorStorageEnergy > minDonor;

  return { completed: false, desiredCouriers: needsCouriers ? (input.op.params.courierCount ?? 1) : 0 };
}

/** True when the room has at least one container with free energy capacity. */
function hasContainerFreeSpace(room: Room | undefined, intel?: TickRoomIntel): boolean {
  const containers =
    intel?.containers ??
    (room?.find(FIND_STRUCTURES).filter(
      (structure): structure is StructureContainer => structure.structureType === STRUCTURE_CONTAINER,
    ) ??
    []);
  return containers.some((container) => (container.store.getFreeCapacity(RESOURCE_ENERGY) ?? 0) > 0);
}

/**
 * Next room to step towards, advancing past waypoints the creep already reached.
 *
 * `atDestination` is the caller's signal to stop travelling and start working,
 * and `nextWaypointIdx` is written back to `creep.memory.waypointIdx` so portal
 * detours do not have to be recomputed every tick.
 */
export function resolveNextHopRoom(
  currentRoom: string,
  targetRoom: string,
  waypoints?: readonly string[],
  waypointIdx?: number,
): { nextRoom: string; nextWaypointIdx: number; atDestination: boolean } {
  let idx = waypointIdx ?? 0;
  if (waypoints !== undefined) {
    while (idx < waypoints.length && currentRoom === waypoints[idx]) {
      idx += 1;
    }
  }

  if (waypoints !== undefined && idx < waypoints.length) {
    return { nextRoom: waypoints[idx], nextWaypointIdx: idx, atDestination: false };
  }
  return { nextRoom: targetRoom, nextWaypointIdx: idx, atDestination: currentRoom === targetRoom };
}

/**
 * Role of an expansion creep read off its name, e.g. `pioneer_E2S37_1234`.
 *
 * Only needed as a fallback: memory can be wiped by a global reset while the
 * creep is still walking between rooms.
 */
export function inferRoleFromName(name: string): ExpansionRole | undefined {
  for (const role of EXPANSION_ROLES) {
    if (name.startsWith(`${role}_`)) {
      return role;
    }
  }
  return undefined;
}

/** Reads a room as a donor candidate: maturity, spawn presence and banks. */
function donorCandidate(
  room: Room,
  spawns?: readonly StructureSpawn[],
): DonorRoomCandidate {
  const spawnList =
    spawns ??
    (room
      .find(FIND_STRUCTURES)
      .filter((structure): structure is StructureSpawn => structure.structureType === STRUCTURE_SPAWN));
  return {
    name: room.name,
    rcl: room.controller?.level ?? 0,
    hasSpawn: spawnList.some((structure) => structure.my),
    storageEnergy: room.storage?.my ? (room.storage.store[RESOURCE_ENERGY] ?? 0) : 0,
    energyCapacity: room.energyCapacityAvailable,
  };
}

/** Own spawn count of a room, or `0` when the room is not visible. */
function ownSpawnCount(room: Room | undefined, spawns?: readonly StructureSpawn[]): number {
  if (room === undefined) {
    return 0;
  }
  if (spawns !== undefined) {
    return spawns.filter((s) => s.my).length;
  }
  return room.find(FIND_STRUCTURES).filter((s) => s.structureType === STRUCTURE_SPAWN && s.my).length;
}

/**
 * Queues the creeps every active `expand_room` operation is short of.
 *
 * Requests are keyed by operation and role, so a request that cannot be paid for
 * is replaced cleanly next tick instead of piling up. Creeps already walking or
 * still spawning count towards the desired number, which keeps the operation at
 * its intended crew size instead of growing it every tick.
 */
function clearExpansionRequests(spawnQueue: SpawnQueue, op: OperationRecord): void {
  for (const role of EXPANSION_ROLES) {
    spawnQueue.remove(`${op.room}:expand:${op.id}:${role}`);
  }
}

function enqueueExpeditionCreep(
  spawnQueue: SpawnQueue,
  op: OperationRecord,
  donorRoom: string,
  capacity: number,
  role: ExpansionRole,
  desired: number,
  currentCount: number,
): void {
  const reqId = `${op.room}:expand:${op.id}:${role}`;
  const body =
    role === "claimer"
      ? buildClaimerBody(capacity)
      : role === "pioneer"
        ? buildPioneerBody(capacity)
        : buildCourierBody(capacity);

  if (currentCount >= desired || body.length === 0 || calcBodyCost(body) > capacity) {
    spawnQueue.remove(reqId);
    return;
  }

  spawnQueue.enqueue({
    id: reqId,
    colony: donorRoom,
    role,
    priority: role === "courier" ? Priority.REMOTE : Priority.BUILD - 5,
    body,
    memory: {
      targetRoom: op.room,
      donorRoom,
      waypoints: op.params.waypoints,
      waypointIdx: 0,
      expandOpId: op.id,
    },
  });
}

export function planExpansionOperations(
  operations: Record<string, OperationRecord>,
  allRooms: readonly Room[],
  spawnQueue: SpawnQueue,
  tick: number,
  intels?: ReadonlyMap<string, TickRoomIntel>,
  busyTerminals?: Set<string>,
): void {
  const ownedRooms = allRooms.filter((room) => room.controller?.my);
  const candidates = ownedRooms.map((room) => donorCandidate(room, intels?.get(room.name)?.spawns));

  for (const op of Object.values(operations)) {
    if (op.type !== "expand_room" && op.type !== "supply_energy") {
      continue;
    }
    if (op.status !== "active") {
      clearExpansionRequests(spawnQueue, op);
      continue;
    }

    const target = Game.rooms[op.room];

    if (op.type === "supply_energy") {
      const supplyDonorRoom = pickDonorRoom(op.room, candidates, op.params.donorRoom);
      const supplyDonor = ownedRooms.find((room) => room.name === supplyDonorRoom);
      const needs = computeSupplyNeeds({
        op,
        targetVisible: target !== undefined,
        targetOwned: Boolean(target?.controller?.my),
        targetHasStorage: Boolean(target?.storage?.my),
        targetStorageEnergy: target?.storage?.my ? (target.storage.store[RESOURCE_ENERGY] ?? 0) : 0,
        targetHasContainerSpace: hasContainerFreeSpace(target, target ? intels?.get(target.name) : undefined),
        donorStorageEnergy: supplyDonor?.storage?.my ? (supplyDonor.storage.store[RESOURCE_ENERGY] ?? 0) : 0,
      });

      if (needs.completed) {
        op.status = "completed";
        op.updatedAt = tick;
        clearExpansionRequests(spawnQueue, op);
        telemetry.log(
          "info",
          "op",
          op.room,
          `supply_energy done delivered=${op.params.deliveredEnergy ?? 0}/${op.params.targetEnergy ?? DEFAULT_SUPPLY_TARGET_ENERGY}`,
        );
        continue;
      }

      if (supplyDonorRoom !== undefined) {
        const supplyCapacity = supplyDonor?.energyCapacityAvailable ?? 0;
        const supplyCrew = countExpansionCrew(op);
        enqueueExpeditionCreep(
          spawnQueue,
          op,
          supplyDonorRoom,
          supplyCapacity,
          "courier",
          needs.desiredCouriers,
          supplyCrew.courier,
        );
      } else {
        clearExpansionRequests(spawnQueue, op);
      }

      bridgeTerminals(supplyDonor, target, op, busyTerminals);
      continue;
    }

    const donorRoom = pickDonorRoom(op.room, candidates, op.params.donorRoom);
    const donor = ownedRooms.find((room) => room.name === donorRoom);

    const needs = computeExpansionNeeds({
      op,
      targetVisible: target !== undefined,
      targetOwned: Boolean(target?.controller?.my),
      targetRcl: target?.controller?.level ?? 0,
      targetSpawnsCount: ownSpawnCount(target, target ? intels?.get(target.name)?.spawns : undefined),
      targetEnergyCapacity: target?.energyCapacityAvailable ?? 0,
      targetHasStorage: Boolean(target?.storage?.my),
      targetStorageEnergy: target?.storage?.my ? (target.storage.store[RESOURCE_ENERGY] ?? 0) : 0,
      targetHasContainerSpace: hasContainerFreeSpace(target, target ? intels?.get(target.name) : undefined),
      donorStorageEnergy: donor?.storage?.my ? (donor.storage.store[RESOURCE_ENERGY] ?? 0) : 0,
    });

    if (needs.completed) {
      op.status = "completed";
      op.updatedAt = tick;
      clearExpansionRequests(spawnQueue, op);
      telemetry.log(
        "info",
        "op",
        op.room,
        `expand_room done at rcl=${needsRcl(target)} goal=${op.params.targetRcl ?? 8}`,
      );
      continue;
    }

    if (donorRoom === undefined) {
      clearExpansionRequests(spawnQueue, op);
      continue;
    }

    const capacity = donor?.energyCapacityAvailable ?? 0;
    const crew = countExpansionCrew(op);
    const desiredByRole: Record<ExpansionRole, number> = {
      claimer: needs.desiredClaimers,
      pioneer: needs.desiredPioneers,
      courier: needs.desiredCouriers,
    };

    for (const role of EXPANSION_ROLES) {
      enqueueExpeditionCreep(spawnQueue, op, donorRoom, capacity, role, desiredByRole[role], crew[role]);
    }

    bridgeTerminals(donor, target, op, busyTerminals);
  }
}

/** RCL of a room, or `0` when it is not visible. */
function needsRcl(room: Room | undefined): number {
  return room?.controller?.level ?? 0;
}

/**
 * Counts creeps already committed to an operation, including ones still spawning,
 * so the crew size is measured against the whole expedition rather than only the
 * creeps that have already landed.
 */
function countExpansionCrew(op: OperationRecord): Record<ExpansionRole, number> {
  const counts: Record<ExpansionRole, number> = { claimer: 0, pioneer: 0, courier: 0 };

  for (const creep of Object.values(Game.creeps ?? {})) {
    // Only count creeps still committed to `op.room`; released creeps clear `targetRoom`.
    if (creep.memory.targetRoom !== op.room) {
      continue;
    }
    if (creep.memory.expandOpId !== undefined && creep.memory.expandOpId !== op.id) {
      continue;
    }
    const role = creep.memory.role ?? inferRoleFromName(creep.name);
    if (role === "claimer" || role === "pioneer" || role === "courier") {
      counts[role] += 1;
    }
  }

  return counts;
}

/** Clears mission binding so the creep can transition cleanly to local colony duties. */
function releaseExpeditionCreep(creep: Creep): void {
  creep.memory.targetRoom = undefined;
  creep.memory.donorRoom = undefined;
  creep.memory.waypoints = undefined;
  creep.memory.waypointIdx = undefined;
  creep.memory.expandOpId = undefined;
}

/**
 * Moves energy donor→target through their terminals instead of couriers when both
 * rooms are wired for it, which beats a two-room courier shuttle by a wide margin.
 *
 * The amount is clamped by the real transaction cost, so the donor terminal is
 * never asked to send more than it holds.
 */
function bridgeTerminals(
  donor: Room | undefined,
  target: Room | undefined,
  op: OperationRecord,
  busyTerminals?: Set<string>,
): void {
  if (donor === undefined) {
    return;
  }
  const donorTerminal = donor.terminal;
  if (
    donorTerminal === undefined ||
    !donorTerminal.my ||
    donorTerminal.cooldown !== 0 ||
    busyTerminals?.has(donor.name)
  ) {
    return;
  }
  const targetTerminal = target?.terminal;
  if (targetTerminal === undefined || !targetTerminal.my) {
    return;
  }
  const targetStorage = target?.storage;
  if (targetStorage === undefined || !targetStorage.my) {
    return;
  }
  const ceiling =
    op.type === "supply_energy"
      ? (op.params.targetEnergy ?? DEFAULT_SUPPLY_TARGET_ENERGY)
      : TARGET_STORAGE_GOAL;
  const minDonor = op.params.minDonorStorage ?? DONOR_STORAGE_RESERVE;
  if ((targetStorage.store[RESOURCE_ENERGY] ?? 0) >= ceiling) {
    return;
  }
  if ((donor.storage?.store[RESOURCE_ENERGY] ?? 0) <= minDonor) {
    return;
  }
  const staged = donorTerminal.store[RESOURCE_ENERGY] ?? 0;
  if (staged < BRIDGE_TERMINAL_SOURCE) {
    return;
  }
  if (targetTerminal.store.getFreeCapacity(RESOURCE_ENERGY) < BRIDGE_TERMINAL_SPACE) {
    return;
  }

  const distance = Game.map.getRoomLinearDistance(donorTerminal.room.name, targetTerminal.room.name);
  const txCost = (amount: number): number =>
    Game.market?.calcTransactionCost?.(amount, donorTerminal.room.name, targetTerminal.room.name) ??
    estimateEnergyTxCost(amount, distance);

  const amount = maxDealAmountForBudget(staged, BRIDGE_AMOUNT, txCost);
  if (amount <= 0) {
    return;
  }

  if (donorTerminal.send(RESOURCE_ENERGY, amount, targetTerminal.room.name) === OK) {
    busyTerminals?.add(donor.name);
    if (op.type === "supply_energy") {
      op.params.deliveredEnergy = (op.params.deliveredEnergy ?? 0) + amount;
      op.updatedAt = Game.time;
    }
    telemetry.log("info", "op", op.room, `terminal bridge ${amount} from ${donorTerminal.room.name}`);
  }
}

/**
 * Runs every creep committed to an expansion: travel, then work in the target
 * room.
 *
 * A creep whose operation was paused, cancelled or completed is released
 * immediately, handing it back to its local colony task queue on the next tick.
 */
export function runExpansionCreeps(
  allCreeps: readonly Creep[],
  operations: Record<string, OperationRecord>,
): void {
  for (const creep of allCreeps) {
    if (creep.spawning || creep.memory.targetRoom === undefined) {
      continue;
    }

    const role = creep.memory.role ?? inferRoleFromName(creep.name);
    if (role !== "claimer" && role !== "pioneer" && role !== "courier") {
      continue;
    }

    const op = creep.memory.expandOpId === undefined ? undefined : operations[creep.memory.expandOpId];
    if (op === undefined || op.status !== "active") {
      releaseExpeditionCreep(creep);
      continue;
    }

    const targetRoom = creep.memory.targetRoom;

    if (role === "courier") {
      runCourier(creep, op);
      continue;
    }

    if (creep.pos.roomName !== targetRoom) {
      travelTowards(creep, targetRoom);
      continue;
    }

    const room = Game.rooms[targetRoom];
    if (room === undefined) {
      travelTowards(creep, targetRoom);
      continue;
    }

    if (role === "claimer") {
      runClaimer(creep, room);
    } else {
      runPioneer(creep, room);
    }
  }
}

/** Walks one step along the waypoint chain towards `destRoom` (forward or reversed). */
function travelTowards(creep: Creep, destRoom: string, reverseWaypoints = false): void {
  const rawWaypoints = creep.memory.waypoints;
  const waypoints =
    reverseWaypoints && rawWaypoints !== undefined ? [...rawWaypoints].reverse() : rawWaypoints;
  const hop = resolveNextHopRoom(
    creep.pos.roomName,
    destRoom,
    waypoints,
    creep.memory.waypointIdx,
  );
  creep.memory.waypointIdx = hop.nextWaypointIdx;
  if (hop.atDestination) {
    return;
  }
  moveCreep(creep, new RoomPosition(25, 25, hop.nextRoom), { range: 20 });
}

/**
 * Claims the target controller (or attacks rival reservation), then releases
 * the claimer once the room belongs to us.
 */
function runClaimer(creep: Creep, room: Room): void {
  const controller = room.controller;
  if (controller === null || controller === undefined) {
    return;
  }
  if (controller.my) {
    releaseExpeditionCreep(creep);
    return;
  }

  if (!creep.pos.isNearTo(controller)) {
    moveCreep(creep, controller, { range: 1 });
    return;
  }

  const ownedByOther = controller.owner !== undefined && controller.owner !== null && !controller.my;
  const reservedByOther =
    controller.reservation !== undefined &&
    controller.reservation !== null &&
    controller.reservation.username !== creep.owner.username;

  if (ownedByOther || reservedByOther) {
    creep.attackController(controller);
  } else {
    creep.claimController(controller);
  }
}

/**
 * Settles the target room: waits for the claim, then refills itself and works
 * the most valuable thing the room is missing.
 */
function runPioneer(creep: Creep, room: Room): void {
  const controller = room.controller;
  if (controller === null || controller === undefined) {
    return;
  }

  if (!controller.my) {
    // Wait near the controller until the claimer captures it (avoid wandering to distant sources).
    if (!creep.pos.inRangeTo(controller, 3)) {
      moveCreep(creep, controller, { range: 3 });
    }
    return;
  }

  const intel = roomIntel.get(room);
  const used = creep.store[RESOURCE_ENERGY];
  if (used === 0) {
    creep.memory.working = false;
  } else if (creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) {
    creep.memory.working = true;
  } else if (creep.memory.working === undefined) {
    creep.memory.working = used > 0;
  }

  if (!creep.memory.working) {
    const acquired = acquireEnergy(creep, intel, { storageReserve: 0, allowHarvestFallback: true });
    if (!acquired && used > 0) {
      creep.memory.working = true;
    } else {
      return;
    }
  }

  performPioneerWork(creep, intel);
}

/**
 * Pioneer work, in the order a bootstrapping colony needs it: spawns first
 * (nothing else can be produced without them, and there are no haulers yet),
 * then an emergency upgrade, then construction, then repairs, then upgrade.
 */
function performPioneerWork(creep: Creep, intel: TickRoomIntel): void {
  const room = intel.room;

  if (intel.spawns.length > 0 && (intel.creepsByRole["hauler"]?.length ?? 0) === 0) {
    const hungry = [...intel.spawns, ...intel.extensions].find(
      (spawner) => spawner.store.getFreeCapacity(RESOURCE_ENERGY) > 0,
    );
    if (hungry !== undefined) {
      serviceTarget(creep, hungry, (target) => creep.transfer(target, RESOURCE_ENERGY), 1);
      return;
    }
  }

  const controller = room.controller;
  if (controller !== null && controller !== undefined && (controller.ticksToDowngrade ?? 99_999) < DOWNGRADE_GUARD) {
    serviceTarget(creep, controller, (target) => creep.upgradeController(target), 3);
    return;
  }

  const site = selectPioneerConstructionSite(
    intel.constructionSites.filter((s) => s.my),
    room.controller?.level ?? 0,
  );
  if (site !== undefined) {
    serviceTarget(creep, site, (target) => creep.build(target), 3);
    return;
  }

  const emergencyRampart = nearestObject(
    creep.pos,
    intel.ramparts.filter((r) => r.hits < CRITICAL_RAMPART_HITS),
  );
  if (emergencyRampart !== undefined) {
    serviceTarget(creep, emergencyRampart, (target) => creep.repair(target), 3);
    return;
  }

  const damaged = intel.structures.find(
    (structure) =>
      structure.structureType !== STRUCTURE_WALL &&
      structure.structureType !== STRUCTURE_RAMPART &&
      structure.hits < structure.hitsMax * 0.5,
  );
  if (damaged !== undefined) {
    serviceTarget(creep, damaged, (target) => creep.repair(target), 3);
    return;
  }

  if (controller !== null && controller !== undefined) {
    serviceTarget(creep, controller, (target) => creep.upgradeController(target), 3);
  }
}

/**
 * Chooses the construction site a pioneer should build at `rcl`.
 *
 * Road sites are filtered out below RCL 4: in a young room the crew is better
 * spent on the spawn, extensions and the defensive ring, and a half-paved road
 * just burns energy while the economy starves. `pickConstructionSite` then applies
 * the usual priority order to what is left.
 */
export function selectPioneerConstructionSite(
  sites: readonly ConstructionSite[],
  rcl: number,
): ConstructionSite | undefined {
  const candidates = sites.filter(
    (site) => site.my !== false && (rcl >= 4 || site.structureType !== STRUCTURE_ROAD),
  );
  return pickConstructionSite(candidates);
}

/**
 * Builds the site the room needs most: a spawn before anything, then the
 * containers that let haulers work, then extensions, towers and storage.
 */
function pickConstructionSite(sites: readonly ConstructionSite[]): ConstructionSite | undefined {
  let best: ConstructionSite | undefined;
  for (const site of sites) {
    if (best === undefined) {
      best = site;
      continue;
    }
    const rank = siteRank(site);
    const bestRank = siteRank(best);
    if (rank < bestRank || (rank === bestRank && site.progress > best.progress)) {
      best = site;
    }
  }
  return best;
}

/** Build priority of a construction site by structure type. */
function siteRank(site: ConstructionSite): number {
  switch (site.structureType) {
    case STRUCTURE_SPAWN:
      return 0;
    case STRUCTURE_CONTAINER:
      return 1;
    case STRUCTURE_EXTENSION:
      return 2;
    case STRUCTURE_TOWER:
      return 3;
    case STRUCTURE_STORAGE:
      return 4;
    default:
      return 5;
  }
}

/**
 * Walks to a target and performs the action once in range.
 */
function serviceTarget<T extends RoomObject>(
  creep: Creep,
  target: T,
  act: (target: T) => number,
  range: number,
): void {
  if (!creep.pos.inRangeTo(target, range)) {
    moveCreep(creep, target, { range });
    return;
  }
  act(target);
}

/**
 * Shuttles energy donor→target one room at a time.
 *
 * The donor's storage is only drained while it stays above its own working
 * reserve, so the expansion cannot starve the colony that funds it.
 */
function runCourier(creep: Creep, op: OperationRecord): void {
  const targetRoom = creep.memory.targetRoom;
  const donorRoom = creep.memory.donorRoom;
  if (targetRoom === undefined) {
    return;
  }

  const used = creep.store[RESOURCE_ENERGY];
  if (used === 0) {
    if (creep.memory.working !== false) {
      creep.memory.working = false;
      creep.memory.waypointIdx = 0;
    }
  } else if (creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) {
    if (creep.memory.working !== true) {
      creep.memory.working = true;
      creep.memory.waypointIdx = 0;
    }
  } else if (creep.memory.working === undefined) {
    creep.memory.working = false;
  }

  if (!creep.memory.working) {
    if (donorRoom === undefined) {
      return;
    }
    if (creep.pos.roomName !== donorRoom) {
      travelTowards(creep, donorRoom, true);
      return;
    }

    const room = Game.rooms[donorRoom];
    if (room === undefined) {
      return;
    }

    const donorReserve = op.params.minDonorStorage ?? DONOR_STORAGE_RESERVE;
    const storage = room.storage;
    const storageEnergy = storage?.my ? (storage.store[RESOURCE_ENERGY] ?? 0) : 0;
    if (storage !== null && storage !== undefined && storage.my && storageEnergy > donorReserve) {
      const withdrawAmount = Math.min(creep.store.getFreeCapacity(RESOURCE_ENERGY), storageEnergy - donorReserve);
      drawFrom(creep, storage, withdrawAmount);
      return;
    }
    const terminal = room.terminal;
    if (terminal !== null && terminal !== undefined && terminal.my && (terminal.store[RESOURCE_ENERGY] ?? 0) > 10_000) {
      drawFrom(creep, terminal);
      return;
    }
    // Never drain donor containers when storage is at/below its reserve; ship partial load or wait.
    if (used > 0) {
      creep.memory.working = true;
      creep.memory.waypointIdx = 0;
    }
    return;
  }

  if (creep.pos.roomName !== targetRoom) {
    travelTowards(creep, targetRoom, false);
    return;
  }

  const room = Game.rooms[targetRoom];
  if (room === undefined) {
    return;
  }

  const storage = room.storage;
  if (storage !== null && storage !== undefined && storage.my && storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
    depositTo(creep, storage, op);
    return;
  }
  const terminal = room.terminal;
  if (terminal !== null && terminal !== undefined && terminal.my && terminal.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
    depositTo(creep, terminal, op);
    return;
  }

  const intel = roomIntel.get(room);
  // Anchor on the controller (or spawn, or the creep itself) so couriers fill the
  // base-side container first instead of a far mineral corner.
  const container = nearestObject(
    room.controller?.pos ?? intel.spawns[0]?.pos ?? creep.pos,
    intel.containers.filter((c) => c.store.getFreeCapacity(RESOURCE_ENERGY) > 0),
  );
  if (container !== undefined) {
    depositTo(creep, container, op);
    return;
  }

  const spawner = [...intel.spawns, ...intel.extensions, ...intel.towers].find(
    (s) => s.store.getFreeCapacity(RESOURCE_ENERGY) > 0,
  );
  if (spawner !== undefined) {
    depositTo(creep, spawner, op);
  }
}

/** Withdraws energy from a store, walking to it when out of reach. */
function drawFrom(creep: Creep, target: Structure, amount?: number): void {
  if (creep.pos.isNearTo(target)) {
    creep.withdraw(target, RESOURCE_ENERGY, amount);
  } else {
    moveCreep(creep, target, { range: 1 });
  }
}

/**
 * Transfers carried energy into a store, walking to it when out of reach.
 * Returns the amount actually transferred, feeding the `supply_energy` progress
 * counter when this creep is couriering for a supply operation.
 */
function depositTo(creep: Creep, target: Structure, op?: OperationRecord): number {
  if (!creep.pos.isNearTo(target)) {
    moveCreep(creep, target, { range: 1 });
    return 0;
  }
  const transferred = Math.min(
    creep.store[RESOURCE_ENERGY],
    (target as Structure & { store: Store<RESOURCE_ENERGY, boolean> }).store.getFreeCapacity(RESOURCE_ENERGY) ?? 0,
  );
  if (creep.transfer(target, RESOURCE_ENERGY) === OK) {
    if (transferred > 0 && op !== undefined && op.type === "supply_energy") {
      op.params.deliveredEnergy = (op.params.deliveredEnergy ?? 0) + transferred;
      op.updatedAt = Game.time;
    }
    return transferred;
  }
  return 0;
}
