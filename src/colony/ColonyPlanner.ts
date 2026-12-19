import {
  DEFAULT_INNER_CAP,
  DEFAULT_OUTER_TARGET_HITS,
  MIN_DROPPED_AMOUNT,
  STORAGE_RESERVE,
  TOWER_REFILL_THRESHOLD,
} from "../constants/economy.ts";
import { Priority } from "../constants/priorities.ts";
import { roomIntel } from "../core/RoomIntel.ts";
import type { TickRoomIntel } from "../core/RoomIntel.ts";
import type { ColonyOperationDirectives } from "../control/OperationManager.ts";
import { extractCapabilities } from "../tasks/CapabilityMatcher.ts";
import { executeTask } from "../tasks/executors/TaskExecutors.ts";
import type { TaskQueue } from "../tasks/TaskQueue.ts";
import type { CreepRoleTag, TaskDescriptor } from "../types/task.ts";
import {
  buildDefenderBody,
  buildEmergencyBody,
  buildHaulerBody,
  buildMinerBody,
  buildRcl8MaintainerBody,
  buildUpgraderBody,
  buildWallBuilderBody,
  buildWorkerBody,
  calcBodyCost,
} from "./BodyBuilder.ts";
import { classifyLinks } from "./LinkController.ts";
import { hasSpawnRefillCreep, type SpawnQueue } from "./SpawnManager.ts";
import { getRoomCostMatrix } from "../movement/CostMatrixCache.ts";

/** General repair threshold for structures other than roads and forts. */
const REPAIR_RATIO = 0.8;
/** Road repair threshold: roads decay continuously and tolerate slight wear. */
const ROAD_REPAIR_RATIO = 0.75;
/** Below this fraction of hitsMax a structure is collapsing and outranks everything else. */
const CRITICAL_REPAIR_RATIO = 0.35;
/** Maximum non-fort repair tasks queued simultaneously per room. */
const MAX_REPAIR_TASKS = 8;
/** Storage reserve kept for spawns/towers before upgrading/fortifying draws from storage. */
const STORAGE_UPGRADE_RESERVE = STORAGE_RESERVE;
/** Ticks before death to pre-spawn a hauler so spawn-filling never stalls. */
const HAULER_PRESPAWN_TICKS = 50;
/** Extra margin added to spawnTime + travelDist when pre-spawning source miners. */
const MINER_PRESPAWN_BUFFER = 15;
/** RCL 8 controller maintenance hysteresis thresholds. */
const RCL8_START_RATIO = 0.75;
const RCL8_STOP_RATIO = 0.99;

export interface SourceMiningInput {
  sourceId: string;
  workSpots: number;
  travelDist: number;
  assignedMiners: readonly { ticksToLive?: number; spawning?: boolean }[];
}

export interface SourceMiningPlanItem {
  sourceId: string;
  slots: number;
  needsSpawn: boolean;
  hasPreSpawnOverlap: boolean;
}

export interface HaulerPlanInput {
  unlinkedSourceDists: readonly number[];
  hasStorage: boolean;
  hasStorageLink: boolean;
  hasDroppedOrContainers: boolean;
  /** A `sell_energy` operation is running for this room. */
  hasActiveSellEnergy?: boolean;
  haulers: readonly { ticksToLive?: number; spawning?: boolean }[];
  energyCapacity: number;
}

export interface UpgradePlanInput {
  level: number;
  ticksToDowngrade: number;
  maxTimer: number;
  hasStorage: boolean;
  storageEnergy: number;
  wasMaintainingRcl8: boolean;
  sourceCount: number;
}

export interface UpgradePlanResult {
  desiredUpgraders: number;
  shouldQueueTask: boolean;
  maintainingRcl8: boolean;
  useRcl8MaintainerBody: boolean;
}

/**
 * Pure per-source mining slot and pre-spawn calculation.
 * Ensures 5 WORK/source (split across multiple slots below 600 capacity, capped
 * by walkable spots) and requests replacement right before the active miner dies.
 */
export function computeSourceMiningPlan(
  sources: readonly SourceMiningInput[],
  energyCapacity: number,
  minerBody: readonly BodyPartConstant[],
): SourceMiningPlanItem[] {
  const workPerMiner = Math.max(1, minerBody.filter((p) => p === "work").length);
  const spawnTime = minerBody.length * 3;
  const targetSlotsBase = energyCapacity >= 600 ? 1 : Math.ceil(5 / workPerMiner);

  return sources.map((source) => {
    const slots = Math.max(1, Math.min(source.workSpots, targetSlotsBase));
    const leadTime = spawnTime + source.travelDist + MINER_PRESPAWN_BUFFER;

    let coveredCount = 0;
    let dyingCount = 0;
    for (const miner of source.assignedMiners) {
      if (miner.spawning || miner.ticksToLive === undefined || miner.ticksToLive > leadTime) {
        coveredCount += 1;
      } else {
        dyingCount += 1;
      }
    }

    return {
      sourceId: source.sourceId,
      slots,
      needsSpawn: coveredCount < slots,
      hasPreSpawnOverlap: dyingCount > 0 && coveredCount < slots + dyingCount,
    };
  });
}

/**
 * Pure throughput-based hauler sizing (adopted from master HaulerRole + RCL 1-3 support).
 */
export function computeHaulerPlan(input: HaulerPlanInput): {
  desired: number;
  needsSpawn: boolean;
  body: BodyPartConstant[];
} {
  let desired = 0;

  if (input.hasStorage) {
    if (input.unlinkedSourceDists.length === 0) {
      desired = 1;
    } else {
      const totalRoundTrip = input.unlinkedSourceDists.reduce((sum, d) => sum + d * 2, 0);
      const avgRoundTrip = totalRoundTrip / input.unlinkedSourceDists.length;
      const requiredThroughput = input.unlinkedSourceDists.length * 10;
      const totalCarryParts = Math.ceil((requiredThroughput * avgRoundTrip) / 50);
      desired = Math.min(4, Math.max(1, Math.ceil(totalCarryParts / 16)));
    }
  } else if (input.hasDroppedOrContainers || input.unlinkedSourceDists.length > 0) {
    desired = Math.min(2, Math.max(1, input.unlinkedSourceDists.length));
  }

  // A sell operation needs a hauler pair: one keeps the terminal's staging
  // buffer full while deals are open, the other drains the storage backlog.
  if (input.hasStorage && input.hasActiveSellEnergy) {
    desired = Math.min(4, Math.max(2, desired));
  }

  const healthyCount = input.haulers.filter(
    (h) => h.spawning || h.ticksToLive === undefined || h.ticksToLive > HAULER_PRESPAWN_TICKS,
  ).length;

  return {
    desired,
    needsSpawn: healthyCount < desired,
    body: buildHaulerBody(input.energyCapacity, input.hasStorage),
  };
}

/**
 * Pure controller upgrade & RCL 8 75%-99% hysteresis evaluator.
 */
export function evaluateUpgradePlan(input: UpgradePlanInput): UpgradePlanResult {
  if (input.level >= 8) {
    const maintaining = input.wasMaintainingRcl8
      ? input.ticksToDowngrade < input.maxTimer * RCL8_STOP_RATIO
      : input.ticksToDowngrade < input.maxTimer * RCL8_START_RATIO;

    return {
      desiredUpgraders: maintaining ? 1 : 0,
      shouldQueueTask: maintaining,
      maintainingRcl8: maintaining,
      useRcl8MaintainerBody: true,
    };
  }

  if (!input.hasStorage) {
    return {
      desiredUpgraders: Math.min(3, Math.max(2, input.sourceCount)),
      shouldQueueTask: true,
      maintainingRcl8: false,
      useRcl8MaintainerBody: false,
    };
  }

  if (input.ticksToDowngrade < input.maxTimer * 0.5) {
    return {
      desiredUpgraders: 1,
      shouldQueueTask: true,
      maintainingRcl8: false,
      useRcl8MaintainerBody: false,
    };
  }

  if (input.storageEnergy < STORAGE_UPGRADE_RESERVE) {
    return {
      desiredUpgraders: 0,
      shouldQueueTask: false,
      maintainingRcl8: false,
      useRcl8MaintainerBody: false,
    };
  }

  const desiredUpgraders =
    input.storageEnergy >= 400_000
      ? 5
      : input.storageEnergy >= 250_000
        ? 4
        : input.storageEnergy >= 150_000
          ? 3
          : input.storageEnergy >= 50_000
            ? 2
            : 1;

  return {
    desiredUpgraders,
    shouldQueueTask: true,
    maintainingRcl8: false,
    useRcl8MaintainerBody: false,
  };
}

/** Keeps a task's age across planning passes so starving tasks keep floating up. */
function upsertStable(queue: TaskQueue, task: TaskDescriptor, track?: Set<string>): void {
  track?.add(task.id);
  const existing = queue.get(task.id);
  queue.upsert(existing ? { ...task, createdAt: existing.createdAt } : task);
}

/** Energy currently available in spawns and extensions. */
function energyAvailable(intel: TickRoomIntel): number {
  let used = 0;
  for (const spawner of [...intel.spawns, ...intel.extensions]) {
    used += spawner.store.getUsedCapacity(RESOURCE_ENERGY);
  }
  return used;
}

/**
 * Picks non-fort structures that need repair, ordered so collapsing structures come
 * first, then roads (they decay to zero while containers are slowly topped up),
 * then containers, then everything else; within a tier the weakest ratio wins.
 */
export function selectDamagedStructures(
  structures: readonly Structure[],
  activeRepairTargetIds: ReadonlySet<string>,
): Structure[] {
  const candidates: Array<{ structure: Structure; tier: number; ratio: number }> = [];

  for (const s of structures) {
    if (s.structureType === STRUCTURE_WALL || s.structureType === STRUCTURE_RAMPART) {
      continue;
    }
    const baseThreshold = s.structureType === STRUCTURE_ROAD ? ROAD_REPAIR_RATIO : REPAIR_RATIO;
    const isActive = activeRepairTargetIds.has(s.id);
    if (isActive ? s.hits >= s.hitsMax : s.hits >= s.hitsMax * baseThreshold) {
      continue;
    }
    const ratio = s.hits / Math.max(1, s.hitsMax);
    const tier =
      s.hits < s.hitsMax * CRITICAL_REPAIR_RATIO
        ? 0
        : s.structureType === STRUCTURE_ROAD
          ? 1
          : s.structureType === STRUCTURE_CONTAINER
            ? 2
            : 3;
    candidates.push({ structure: s, tier, ratio });
  }

  candidates.sort((a, b) => a.tier - b.tier || a.ratio - b.ratio);
  return candidates.slice(0, MAX_REPAIR_TASKS).map((c) => c.structure);
}

/** Maps a miner's current or persisted taskId back to its assigned sourceId. */
function assignedSourceOfMiner(creep: Creep, queue: TaskQueue): string | undefined {
  const taskId = queue.getTaskForCreep(creep.name)?.id ?? creep.memory.taskId;
  if (!taskId) return undefined;
  const parts = taskId.split(":");
  if (parts.length >= 3 && parts[1] === "harvest") {
    return parts[2];
  }
  return undefined;
}

/** Total defender count requested for the room from hostiles, invaders, and ops. */
function desiredDefenderCount(intel: TickRoomIntel, directives?: ColonyOperationDirectives): number {
  const autoDefenders =
    intel.playerHostiles.length > 0
      ? Math.min(intel.playerHostiles.length, 3)
      : needsTowerlessInvaderDefense(intel)
        ? Math.min(intel.invaders.length, 2)
        : 0;
  return Math.max(autoDefenders, directives?.forceDefenderCount ?? 0);
}

/** Clamps explicit fort target caps to the RCL stage ceiling below RCL 7. */
function resolveStageCap(explicit: number | undefined, stagedCap: number, level: number): number {
  const target = explicit ?? stagedCap;
  return level >= 7 ? target : Math.min(target, stagedCap);
}

/** Freshly built ramparts below this hit count are stabilized ahead of normal repair. */
const CRITICAL_RAMPART_HITS = 5_000;

/** Builds a fort repair descriptor, escalating fresh <5k ramparts so workers stabilize them at once. */
function buildFortTask(
  id: string,
  roomName: string,
  basePriority: number,
  target: { id: string; hits: number },
  targetHits: number,
  tick: number,
): TaskDescriptor {
  const critical = target.hits < CRITICAL_RAMPART_HITS;
  return {
    id,
    type: "repair_fort",
    scope: "colony",
    room: roomName,
    priority: critical ? Priority.REPAIR + 5 : basePriority,
    requiredCap: { work: 1, carry: 1 },
    preferredRole: critical ? undefined : "wallbuilder",
    targetId: target.id,
    meta: { targetHits: critical ? Math.min(targetHits, CRITICAL_RAMPART_HITS) : targetHits },
    createdAt: tick,
  };
}

/** Keeps repairing the current fort until it hits `targetHits` (or `hitsMax`), preventing target ping-pong. */
export function pickStableFortTarget<T extends { id: string; hits: number; hitsMax?: number }>(
  existingId: string | undefined,
  candidates: readonly T[],
  targetHits: number,
): T | undefined {
  let weakest: T | undefined;
  let existing: T | undefined;

  for (const fort of candidates) {
    const cap = fort.hitsMax !== undefined ? Math.min(targetHits, fort.hitsMax) : targetHits;
    if (fort.hits >= cap) {
      continue;
    }
    if (existingId && fort.id === existingId) {
      existing = fort;
    }
    if (!weakest || fort.hits < weakest.hits) {
      weakest = fort;
    }
  }

  return existing ?? weakest;
}

/**
 * Staged fort hit caps by RCL: early colonies fortify cheaply instead of
 * burning wallbuilder time on high-RCL targets, and outer walls only get a
 * higher cap once storage can feed construction.
 */
export function stagedFortCaps(
  level: number,
  hasStorage: boolean,
): { innerCap: number; outerTarget: number } {
  if (level <= 1) return { innerCap: 0, outerTarget: 0 };
  if (level === 2) return { innerCap: 30_000, outerTarget: 30_000 };
  if (level === 3) return { innerCap: 100_000, outerTarget: 100_000 };
  if (level === 4 || level === 5) {
    return { innerCap: 250_000, outerTarget: hasStorage ? 500_000 : 250_000 };
  }
  if (level === 6) return { innerCap: 500_000, outerTarget: 1_000_000 };
  return { innerCap: DEFAULT_INNER_CAP, outerTarget: DEFAULT_OUTER_TARGET_HITS };
}

/** True when NPC invaders are attacking a room that has no towers yet. */
export function needsTowerlessInvaderDefense(intel: TickRoomIntel): boolean {
  return intel.towers.length === 0 && intel.invaders.length > 0;
}

/**
 * Queues all colony tasks from cached `RoomIntel` without issuing extra `room.find()` calls.
 * Returns whether any wall/rampart still needs fortification.
 */
function queueTasks(
  intel: TickRoomIntel,
  queue: TaskQueue,
  tick: number,
  miningPlan: readonly SourceMiningPlanItem[],
  upgradePlan: UpgradePlanResult,
  damagedStructures: readonly Structure[],
  sources: readonly Source[],
  storageLink?: StructureLink,
  directives?: ColonyOperationDirectives,
): boolean {
  const roomName = intel.room.name;
  const validColonyIds = new Set<string>();
  const validManualIds = new Set<string>();

  for (const item of miningPlan) {
    const totalSlots = item.hasPreSpawnOverlap ? item.slots + 1 : item.slots;
    for (let slot = 0; slot < totalSlots; slot += 1) {
      upsertStable(
        queue,
        {
          id: `${roomName}:harvest:${item.sourceId}:${slot}`,
          type: "harvest",
          scope: "colony",
          room: roomName,
          priority: Priority.HARVEST,
          requiredCap: { work: 1, carry: 1 },
          preferredRole: "miner",
          strictRole: true,
          targetId: item.sourceId,
          createdAt: tick,
        },
        validColonyIds,
      );
    }
  }

  const hasHaulers = (intel.creepsByRole["hauler"]?.length ?? 0) > 0;
  const storage = intel.room.storage;
  const storageHasSpace = !storage?.my || storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
  let bankDeficit = 0;
  for (const spawner of [...intel.spawns, ...intel.extensions]) {
    bankDeficit += spawner.store.getFreeCapacity(RESOURCE_ENERGY);
  }
  const hasPickupSink =
    (storage?.my && storageHasSpace) ||
    bankDeficit > 0 ||
    intel.towers.some((tower) => tower.store.getFreeCapacity(RESOURCE_ENERGY) > 0);

  if (
    hasPickupSink &&
    intel.droppedEnergy.some((resource) => resource.amount >= MIN_DROPPED_AMOUNT)
  ) {
    upsertStable(
      queue,
      {
        id: `${roomName}:pickup`,
        type: "pickup",
        scope: "colony",
        room: roomName,
        priority: Priority.HAUL_STORAGE + 2,
        requiredCap: { carry: 1 },
        preferredRole: "hauler",
        strictRole: hasHaulers,
        createdAt: tick,
      },
      validColonyIds,
    );
  }

  const controllerPos = intel.room.controller?.pos;
  for (const container of intel.containers) {
    if (storage?.my && !storageHasSpace) {
      continue;
    }
    if (
      controllerPos &&
      container.pos.inRangeTo(controllerPos, 2) &&
      !sources.some((source) => container.pos.inRangeTo(source.pos, 2))
    ) {
      continue;
    }
    const minHaul = storage?.my ? 150 : 50;
    if (container.store[RESOURCE_ENERGY] < minHaul) {
      continue;
    }

    upsertStable(
      queue,
      {
        id: `${roomName}:haul:${container.id}`,
        type: "haul",
        scope: "colony",
        room: roomName,
        priority: storage?.my ? Priority.HAUL_STORAGE : Priority.REPAIR,
        requiredCap: { carry: 1 },
        preferredRole: "hauler",
        strictRole: hasHaulers,
        targetId: container.id,
        createdAt: tick,
      },
      validColonyIds,
    );
  }

  if (
    storageLink &&
    storage?.my &&
    storageHasSpace &&
    storageLink.store[RESOURCE_ENERGY] > 0
  ) {
    upsertStable(
      queue,
      {
        id: `${roomName}:haul:${storageLink.id}`,
        type: "haul",
        scope: "colony",
        room: roomName,
        priority: Priority.HAUL_STORAGE,
        requiredCap: { carry: 1 },
        preferredRole: "hauler",
        strictRole: hasHaulers,
        targetId: storageLink.id,
        secondaryTargetId: storage.id,
        createdAt: tick,
      },
      validColonyIds,
    );
  }

  // Sell operation: stage energy in the terminal so EnergyMarket can deal it.
  // The haul is storage → terminal, and `minSourceEnergy` keeps the room's
  // sell reserve in place so the operation never drains the room below it.
  const sellDirective = directives?.sellEnergy;
  const terminal = intel.room.terminal;
  if (sellDirective && terminal?.my && storage?.my) {
    // Only energy above the operation's reserve may leave the storage, and the
    // terminal never needs more than its own target buffer (capped by the
    // reserve, since that is all the room is allowed to part with).
    const reserveEnergy = sellDirective.reserveEnergy;
    const storageEnergy = storage.store[RESOURCE_ENERGY] ?? 0;
    const terminalEnergy = terminal.store[RESOURCE_ENERGY] ?? 0;
    const terminalFree = terminal.store.getFreeCapacity(RESOURCE_ENERGY);
    // Never stage more than the terminal target buffer, and never more than the
    // spend that is still outstanding for this room.
    const targetBuffer = Math.min(sellDirective.terminalTargetEnergy, sellDirective.remainingSpend);
    const storageExcess = storageEnergy - reserveEnergy;
    const terminalHasRoom = terminalFree > 0 && terminalEnergy < targetBuffer;

    if (storageExcess > 0 && terminalHasRoom) {
      // A small remaining tail is worth finishing: lift it above build work so
      // the deal can close instead of leaving the storage parked at BUILD priority.
      const terminalPriority =
        sellDirective.remainingSpend <= 30_000 ? Priority.HAUL_STORAGE + 1 : Priority.BUILD;

      upsertStable(
        queue,
        {
          id: `${roomName}:haul:terminal:${terminal.id}:0`,
          type: "haul",
          scope: "colony",
          room: roomName,
          priority: terminalPriority,
          requiredCap: { carry: 1 },
          preferredRole: "hauler",
          strictRole: hasHaulers,
          targetId: storage.id,
          secondaryTargetId: terminal.id,
          opId: sellDirective.opId,
          meta: { minSourceEnergy: reserveEnergy },
          createdAt: tick,
        },
        validColonyIds,
      );

      // A second hauler only pays for itself while a large backlog remains.
      if (storageExcess > 50_000 && terminalFree > 20_000) {
        upsertStable(
          queue,
          {
            id: `${roomName}:haul:terminal:${terminal.id}:1`,
            type: "haul",
            scope: "colony",
            room: roomName,
            priority: terminalPriority - 1,
            requiredCap: { carry: 1 },
            preferredRole: "hauler",
            strictRole: hasHaulers,
            targetId: storage.id,
            secondaryTargetId: terminal.id,
            opId: sellDirective.opId,
            meta: { minSourceEnergy: reserveEnergy },
            createdAt: tick,
          },
          validColonyIds,
        );
      }
    }
  } else if (
    directives?.drainTerminal &&
    terminal?.my &&
    storage?.my &&
    storageHasSpace &&
    terminal.store[RESOURCE_ENERGY] > 0
  ) {
    upsertStable(
      queue,
      {
        id: `${roomName}:haul:drain:${terminal.id}`,
        type: "haul",
        scope: "colony",
        room: roomName,
        priority: Priority.HAUL_STORAGE,
        requiredCap: { carry: 1 },
        preferredRole: "hauler",
        strictRole: hasHaulers,
        targetId: terminal.id,
        secondaryTargetId: storage.id,
        createdAt: tick,
      },
      validColonyIds,
    );
  }

  if (bankDeficit > 0) {
    upsertStable(
      queue,
      {
        id: `${roomName}:fill_spawn`,
        type: "fill_spawn",
        scope: "colony",
        room: roomName,
        priority: Priority.HAUL_SPAWN,
        requiredCap: { carry: 1 },
        preferredRole: "hauler",
        createdAt: tick,
      },
      validColonyIds,
    );
    if (bankDeficit > 500) {
      upsertStable(
        queue,
        {
          id: `${roomName}:fill_spawn:1`,
          type: "fill_spawn",
          scope: "colony",
          room: roomName,
          priority: Priority.HAUL_SPAWN - 2,
          requiredCap: { carry: 1 },
          preferredRole: "hauler",
          createdAt: tick,
        },
        validColonyIds,
      );
    }
  }

  const needsTowerFill = intel.towers.some(
    (tower) => tower.store.getFreeCapacity(RESOURCE_ENERGY) >= TOWER_REFILL_THRESHOLD,
  );
  if (needsTowerFill) {
    upsertStable(
      queue,
      {
        id: `${roomName}:fill_tower`,
        type: "fill_tower",
        scope: "colony",
        room: roomName,
        priority: Priority.HAUL_SPAWN - 5,
        requiredCap: { carry: 1 },
        preferredRole: "hauler",
        createdAt: tick,
      },
      validColonyIds,
    );
  }

  for (const site of intel.constructionSites) {
    if (!site.my) continue;
    upsertStable(
      queue,
      {
        id: `${roomName}:build:${site.id}`,
        type: "build",
        scope: "colony",
        room: roomName,
        priority: Priority.BUILD,
        requiredCap: { work: 1, carry: 1 },
        targetId: site.id,
        createdAt: tick,
      },
      validColonyIds,
    );
  }

  for (const structure of damagedStructures) {
    upsertStable(
      queue,
      {
        id: `${roomName}:repair:${structure.id}`,
        type: "repair",
        scope: "colony",
        room: roomName,
        priority: Priority.REPAIR,
        requiredCap: { work: 1, carry: 1 },
        targetId: structure.id,
        createdAt: tick,
      },
      validColonyIds,
    );
  }

  const defense = intel.room.memory.defense;
  const level = intel.room.controller?.level ?? 8;
  const hasStorage = Boolean(intel.room.storage?.my);
  const staged = stagedFortCaps(level, hasStorage);
  const innerCap = directives?.overrideInnerCap ?? resolveStageCap(defense?.innerCap, staged.innerCap, level);
  const outerTarget =
    directives?.overrideOuterTargetHits ?? resolveStageCap(defense?.outerTargetHits, staged.outerTarget, level);
  const existingOuterId = queue.get(`${roomName}:fort:outer`)?.targetId;
  const existingInnerId = queue.get(`${roomName}:fort:inner`)?.targetId;
  let needsFortRepair = false;

  // RCL 1 rooms have zero fort caps: never queue fort repairs there.
  if (innerCap > 0 || outerTarget > 0) {
    if (defense && defense.outerRampartIds.length > 0) {
      const outerSet = new Set(defense.outerRampartIds);
      const outerCandidates: StructureRampart[] = [];
      const innerCandidates: Structure[] = [...intel.walls];

      for (const rampart of intel.ramparts) {
        if (outerSet.has(rampart.id)) {
          outerCandidates.push(rampart);
        } else {
          innerCandidates.push(rampart);
        }
      }

      const chosenOuter = pickStableFortTarget(existingOuterId, outerCandidates, outerTarget);
      const chosenInner = pickStableFortTarget(existingInnerId, innerCandidates, innerCap);
      needsFortRepair = Boolean(chosenOuter || chosenInner);

      if (chosenOuter) {
        upsertStable(
          queue,
          buildFortTask(
            `${roomName}:fort:outer`,
            roomName,
            Priority.FORTIFY_OUTER,
            chosenOuter,
            outerTarget,
            tick,
          ),
          validColonyIds,
        );
      }

      if (chosenInner) {
        upsertStable(
          queue,
          buildFortTask(
            `${roomName}:fort:inner`,
            roomName,
            Priority.FORTIFY_INNER,
            chosenInner,
            innerCap,
            tick,
          ),
          validColonyIds,
        );
      }
    } else {
      const chosen = pickStableFortTarget(
        existingInnerId,
        [...intel.walls, ...intel.ramparts],
        innerCap,
      );
      needsFortRepair = Boolean(chosen);
      if (chosen) {
        upsertStable(
          queue,
          buildFortTask(
            `${roomName}:fort:inner`,
            roomName,
            Priority.FORTIFY_INNER,
            chosen,
            innerCap,
            tick,
          ),
          validColonyIds,
        );
      }
    }
  }

  if (intel.room.controller && upgradePlan.shouldQueueTask) {
    const slots = Math.max(1, upgradePlan.desiredUpgraders);
    for (let slot = 0; slot < slots; slot += 1) {
      upsertStable(
        queue,
        {
          id: `${roomName}:upgrade:${slot}`,
          type: "upgrade",
          scope: "colony",
          room: roomName,
          priority: Priority.UPGRADE,
          requiredCap: { work: 1, carry: 1 },
          preferredRole: "upgrader",
          createdAt: tick,
        },
        validColonyIds,
      );
    }
  }

  const defenderSlots = desiredDefenderCount(intel, directives);
  for (let slot = 0; slot < defenderSlots; slot += 1) {
    upsertStable(
      queue,
      {
        id: `${roomName}:defend:${slot}`,
        type: "defend_room",
        scope: "colony",
        room: roomName,
        priority: Priority.DEFENSE,
        requiredCap: { attack: 1 },
        preferredRole: "defender",
        createdAt: tick,
      },
      validColonyIds,
    );
  }

  for (const manual of Object.values(Memory.manualTasks ?? {})) {
    if (manual.room === roomName) {
      upsertStable(queue, manual, validManualIds);
    }
  }

  queue.pruneRoomScopeTasks(roomName, "colony", validColonyIds);
  queue.pruneRoomScopeTasks(roomName, "manual", validManualIds);
  return needsFortRepair;
}

const PARK_DIRS: ReadonlyArray<{ dx: number; dy: number; dir: DirectionConstant }> = [
  { dx: 0, dy: -1, dir: 1 as DirectionConstant },
  { dx: 1, dy: -1, dir: 2 as DirectionConstant },
  { dx: 1, dy: 0, dir: 3 as DirectionConstant },
  { dx: 1, dy: 1, dir: 4 as DirectionConstant },
  { dx: 0, dy: 1, dir: 5 as DirectionConstant },
  { dx: -1, dy: 1, dir: 6 as DirectionConstant },
  { dx: -1, dy: 0, dir: 7 as DirectionConstant },
  { dx: -1, dy: -1, dir: 8 as DirectionConstant },
];

/**
 * Picks an adjacent tile that lowers corridor blocking penalty (spawn-adjacent > road/container > open plain).
 */
export function pickIdleParkStep(
  pos: { x: number; y: number },
  isPassable: (x: number, y: number) => boolean,
  tilePenalty: (x: number, y: number) => number,
): { dir: DirectionConstant; x: number; y: number } | undefined {
  const currentPenalty = tilePenalty(pos.x, pos.y);
  if (currentPenalty <= 0) {
    return undefined;
  }

  let bestDir: DirectionConstant | undefined;
  let bestX = pos.x;
  let bestY = pos.y;
  let bestPenalty = currentPenalty;

  for (const offset of PARK_DIRS) {
    const nx = pos.x + offset.dx;
    const ny = pos.y + offset.dy;
    if (nx < 1 || nx > 48 || ny < 1 || ny > 48 || !isPassable(nx, ny)) {
      continue;
    }
    const penalty = tilePenalty(nx, ny);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestDir = offset.dir;
      bestX = nx;
      bestY = ny;
    }
  }

  return bestDir !== undefined ? { dir: bestDir, x: bestX, y: bestY } : undefined;
}

/** Moves an idle creep 1 step off roads, containers, or spawn exits to prevent traffic jams. */
function nudgeIdleCreepIfBlocking(
  creep: Creep,
  intel: TickRoomIntel,
  sources: readonly Source[],
  occupiedCoords: Set<number>,
  containerCoords: Set<number>,
  costMatrix: CostMatrix | undefined,
  terrain: RoomTerrain,
): void {
  if (creep.fatigue > 0) {
    return;
  }

  const controllerPos = intel.room.controller?.pos;
  const tilePenalty = (x: number, y: number): number => {
    let penalty = 0;
    if (intel.spawns.some((s) => Math.max(Math.abs(s.pos.x - x), Math.abs(s.pos.y - y)) <= 1)) {
      penalty += 4;
    }
    if (containerCoords.has(x * 50 + y) || costMatrix?.get(x, y) === 1) {
      penalty += 2;
    }
    if (
      sources.some((s) => Math.max(Math.abs(s.pos.x - x), Math.abs(s.pos.y - y)) <= 1) ||
      (controllerPos && Math.max(Math.abs(controllerPos.x - x), Math.abs(controllerPos.y - y)) <= 1)
    ) {
      penalty += 1;
    }
    return penalty;
  };

  const step = pickIdleParkStep(
    creep.pos,
    (x, y) =>
      terrain.get(x, y) !== TERRAIN_MASK_WALL &&
      !occupiedCoords.has(x * 50 + y) &&
      (costMatrix?.get(x, y) ?? 0) < 255,
    tilePenalty,
  );

  if (step && creep.move(step.dir) === OK) {
    occupiedCoords.add(step.x * 50 + step.y);
  }
}

/** Task a freshly spawned creep should start on. */
function initialTaskFor(
  queue: TaskQueue,
  roomName: string,
  role: CreepRoleTag,
  targetSourceId?: string,
): string | undefined {
  if (role === "miner" && targetSourceId) {
    for (let slot = 0; slot < 6; slot += 1) {
      const candidateId = `${roomName}:harvest:${targetSourceId}:${slot}`;
      if (queue.get(candidateId) && !queue.getAssignedCreep(candidateId)) {
        return candidateId;
      }
    }
    const fallbackId = `${roomName}:harvest:${targetSourceId}:0`;
    return queue.get(fallbackId) ? fallbackId : undefined;
  }

  if (role === "defender") {
    for (let slot = 0; slot < 3; slot += 1) {
      const candidateId = `${roomName}:defend:${slot}`;
      if (queue.get(candidateId) && !queue.getAssignedCreep(candidateId)) {
        return candidateId;
      }
    }
    const fallbackId = `${roomName}:defend:0`;
    return queue.get(fallbackId) ? fallbackId : undefined;
  }

  const id =
    role === "upgrader"
      ? `${roomName}:upgrade:0`
      : role === "wallbuilder"
        ? queue.get(`${roomName}:fort:outer`)
          ? `${roomName}:fort:outer`
          : `${roomName}:fort:inner`
        : `${roomName}:fill_spawn`;

  return queue.get(id) ? id : undefined;
}

/** Spawn priority for a role. */
function spawnPriority(role: CreepRoleTag): number {
  switch (role) {
    case "defender":
      return Priority.DEFENSE;
    case "miner":
      return Priority.HARVEST;
    case "hauler":
      return Priority.HAUL_SPAWN;
    case "worker":
      return Priority.BUILD;
    case "wallbuilder":
      return Priority.FORTIFY_OUTER;
    case "upgrader":
      return Priority.UPGRADE;
    default:
      return Priority.SURVIVAL;
  }
}

/** Queues missing/pre-spawned creeps cleanly from the economic plan. */
function queueSpawns(
  intel: TickRoomIntel,
  queue: TaskQueue,
  spawnQueue: SpawnQueue,
  miningPlan: readonly SourceMiningPlanItem[],
  haulerPlan: { desired: number; needsSpawn: boolean; body: BodyPartConstant[] },
  upgradePlan: UpgradePlanResult,
  damagedCount: number,
  needsFortRepair: boolean,
  directives?: ColonyOperationDirectives,
): void {
  const roomName = intel.room.name;
  const available = energyAvailable(intel);
  const capacity = Math.max(available, intel.room.energyCapacityAvailable);
  const minerBody = buildMinerBody(capacity);

  for (const item of miningPlan) {
    const reqId = `${roomName}:spawn:miner:${item.sourceId}`;
    if (!item.needsSpawn || minerBody.length === 0 || calcBodyCost(minerBody) > capacity) {
      spawnQueue.remove(reqId);
      continue;
    }

    spawnQueue.enqueue({
      id: reqId,
      colony: roomName,
      role: "miner",
      priority: Priority.HARVEST,
      body: minerBody,
      initialTaskId: initialTaskFor(queue, roomName, "miner", item.sourceId),
    });
  }

  const haulerReqId = `${roomName}:spawn:hauler`;
  if (
    haulerPlan.needsSpawn &&
    haulerPlan.body.length > 0 &&
    calcBodyCost(haulerPlan.body) <= capacity
  ) {
    spawnQueue.enqueue({
      id: haulerReqId,
      colony: roomName,
      role: "hauler",
      priority: Priority.HAUL_SPAWN,
      body: haulerPlan.body,
      initialTaskId: initialTaskFor(queue, roomName, "hauler"),
    });
  } else {
    spawnQueue.remove(haulerReqId);
  }

  const mySites = intel.constructionSites.filter((s) => s.my);
  const totalBuildProgress = mySites.reduce((sum, s) => sum + (s.progressTotal - s.progress), 0);
  const storageEnergy = intel.room.storage?.my ? intel.room.storage.store[RESOURCE_ENERGY] : 0;
  const hasStorage = Boolean(intel.room.storage?.my);
  // Mass repair work (many damaged targets) deserves a full-body crew, as long as
  // the storage can feed them without starving spawns and towers.
  const repairWorkers =
    damagedCount >= MAX_REPAIR_TASKS && (!hasStorage || storageEnergy >= STORAGE_UPGRADE_RESERVE)
      ? 2
      : 1;
  const desiredWorkers =
    mySites.length > 0
      ? totalBuildProgress > 20_000
        ? hasStorage && storageEnergy < STORAGE_UPGRADE_RESERVE
          ? 1
          : hasStorage
            ? 2
            : 3
        : !hasStorage && totalBuildProgress > 3_000
          ? 2
          : 1
      : damagedCount > 0
        ? repairWorkers
        : 0;

  const desiredWallBuilders =
    needsFortRepair && (!hasStorage || storageEnergy >= STORAGE_UPGRADE_RESERVE) ? 1 : 0;

  const nonMiningRoles: Array<{
    role: CreepRoleTag;
    desired: number;
    body: BodyPartConstant[];
  }> = [
    {
      role: "worker",
      desired: desiredWorkers,
      body: buildWorkerBody(
        totalBuildProgress <= 20_000 && damagedCount < 5 && capacity > 500
          ? Math.max(300, Math.floor(capacity * 0.6))
          : capacity,
      ),
    },
    {
      role: "upgrader",
      desired: upgradePlan.desiredUpgraders,
      body: upgradePlan.useRcl8MaintainerBody
        ? buildRcl8MaintainerBody(capacity)
        : buildUpgraderBody(capacity),
    },
    {
      role: "wallbuilder",
      desired: desiredWallBuilders,
      body: buildWallBuilderBody(capacity),
    },
    {
      role: "defender",
      desired: desiredDefenderCount(intel, directives),
      body: buildDefenderBody(capacity),
    },
  ];

  for (const entry of nonMiningRoles) {
    const reqId = `${roomName}:spawn:${entry.role}`;
    const have = intel.creepsByRole[entry.role]?.length ?? 0;
    if (entry.desired - have <= 0 || entry.body.length === 0 || calcBodyCost(entry.body) > capacity) {
      spawnQueue.remove(reqId);
      continue;
    }

    spawnQueue.enqueue({
      id: reqId,
      colony: roomName,
      role: entry.role,
      priority: spawnPriority(entry.role),
      body: entry.body,
      initialTaskId: initialTaskFor(queue, roomName, entry.role),
    });
  }

  // Emergency recovery: when no miner or no refill-capable carrier is alive, queue a cheap
  // body affordable with current available energy so the colony never deadlocks.
  const canCarry = hasSpawnRefillCreep(intel.myCreeps);
  const hasMiner = (intel.creepsByRole["miner"]?.length ?? 0) > 0;
  const emergencyId = `${roomName}:spawn:emergency`;
  const firstSource = miningPlan[0]?.sourceId;

  if (!hasMiner && available >= 200) {
    spawnQueue.enqueue({
      id: emergencyId,
      colony: roomName,
      role: "miner",
      priority: Priority.EMERGENCY,
      body: buildMinerBody(available),
      initialTaskId: initialTaskFor(queue, roomName, "miner", firstSource),
    });
  } else if (!canCarry && haulerPlan.desired > 0 && available >= 100) {
    const body =
      available >= 150
        ? buildHaulerBody(available, Boolean(intel.room.storage?.my))
        : buildEmergencyBody(available);
    if (body.length > 0) {
      spawnQueue.enqueue({
        id: emergencyId,
        colony: roomName,
        role: "hauler",
        priority: Priority.EMERGENCY,
        body,
        initialTaskId: initialTaskFor(queue, roomName, "hauler"),
      });
    }
  } else {
    spawnQueue.remove(emergencyId);
  }
}

/**
 * Runs one planning pass for a colony using cached `RoomIntel` and `StaticRoomCache`.
 */
export function planColony(
  intel: TickRoomIntel,
  queue: TaskQueue,
  spawnQueue: SpawnQueue,
  tick: number,
  directives?: ColonyOperationDirectives,
): void {
  const roomName = intel.room.name;
  const staticCache = roomIntel.getStatic(roomName);
  const sourceIds = staticCache?.sourceIds ?? [];
  const sources = sourceIds
    .map((id) => Game.getObjectById(id))
    .filter((s): s is Source => s !== null);

  const storage = intel.room.storage;
  const controller = intel.room.controller;
  const { sourceLinks, storageLink } = classifyLinks(
    intel.links,
    sources,
    storage?.pos,
    controller?.pos,
  );
  const sourceLinkSet = new Set(sourceLinks);

  const minersBySource = new Map<string, Creep[]>();
  const sourceIdSet = new Set<string>(sourceIds);
  for (const id of sourceIds) minersBySource.set(id, []);
  const unassignedMiners: Creep[] = [];

  for (const miner of intel.creepsByRole["miner"] ?? []) {
    const fromTask = assignedSourceOfMiner(miner, queue);
    const legacyTarget = (miner.memory as { targetId?: string }).targetId;
    const assigned =
      fromTask && sourceIdSet.has(fromTask)
        ? fromTask
        : legacyTarget && sourceIdSet.has(legacyTarget)
          ? legacyTarget
          : undefined;
    if (assigned) {
      minersBySource.get(assigned)?.push(miner);
    } else {
      unassignedMiners.push(miner);
    }
  }

  // Spread unassigned miners evenly across sources instead of piling onto sourceIds[0].
  for (const miner of unassignedMiners) {
    let leastSource: string | undefined;
    let leastCount = Number.POSITIVE_INFINITY;
    for (const id of sourceIds) {
      const count = minersBySource.get(id)?.length ?? 0;
      if (count < leastCount) {
        leastCount = count;
        leastSource = id;
      }
    }
    if (leastSource) {
      minersBySource.get(leastSource)?.push(miner);
    }
  }

  const capacity = Math.max(energyAvailable(intel), intel.room.energyCapacityAvailable);
  const minerBody = buildMinerBody(capacity);
  const miningInputs: SourceMiningInput[] = sourceIds.map((id) => ({
    sourceId: id,
    workSpots: staticCache?.sourceWorkSpots[id] ?? 1,
    travelDist: staticCache?.sourceSpawnDist[id] ?? 20,
    assignedMiners: minersBySource.get(id) ?? [],
  }));
  const miningPlan = computeSourceMiningPlan(miningInputs, capacity, minerBody);

  const unlinkedSourceDists: number[] = [];
  for (const src of sources) {
    const hasLink = intel.links.some(
      (l) => sourceLinkSet.has(l) && l.pos.getRangeTo(src.pos) <= 2,
    );
    if (!hasLink) {
      unlinkedSourceDists.push(staticCache?.sourceSpawnDist[src.id] ?? 20);
    }
  }

  // Only count a sell as active while meaningful spend remains outstanding, so
  // the hauler crew is not inflated on an empty room but a small tail still
  // keeps a second hauler around to close the deal.
  const sellDirective = directives?.sellEnergy;
  const hasActiveSellEnergy =
    sellDirective !== undefined &&
    sellDirective.remainingSpend > 2_000 &&
    Boolean(storage?.my) &&
    Boolean(intel.room.terminal?.my) &&
    (storage?.store[RESOURCE_ENERGY] ?? 0) > sellDirective.reserveEnergy;

  const haulerPlan = computeHaulerPlan({
    unlinkedSourceDists,
    hasStorage: Boolean(storage?.my),
    hasStorageLink: Boolean(storageLink),
    hasDroppedOrContainers:
      intel.droppedEnergy.some((resource) => resource.amount >= MIN_DROPPED_AMOUNT) ||
      intel.containers.length > 0,
    hasActiveSellEnergy,
    haulers: intel.creepsByRole["hauler"] ?? [],
    energyCapacity: capacity,
  });

  const level = controller?.level ?? 0;
  const maxTimer = CONTROLLER_DOWNGRADE[level] ?? 200_000;
  const upgradePlan = evaluateUpgradePlan({
    level,
    ticksToDowngrade: controller?.ticksToDowngrade ?? maxTimer,
    maxTimer,
    hasStorage: Boolean(storage?.my),
    storageEnergy: storage?.my ? storage.store[RESOURCE_ENERGY] : 0,
    wasMaintainingRcl8: intel.room.memory.maintainingRcl8 === true,
    sourceCount: sourceIds.length,
  });
  intel.room.memory.maintainingRcl8 = upgradePlan.maintainingRcl8;

  const activeRepairTargetIds = new Set<string>();
  for (const t of queue.getAll()) {
    if (t.room === roomName && t.type === "repair" && t.targetId && queue.getAssignedCreep(t.id)) {
      activeRepairTargetIds.add(t.targetId);
    }
  }
  const damagedStructures = selectDamagedStructures(intel.structures, activeRepairTargetIds);

  const needsFortRepair = queueTasks(
    intel,
    queue,
    tick,
    miningPlan,
    upgradePlan,
    damagedStructures,
    sources,
    storageLink,
    directives,
  );

  // Only reserve dedicated per-source harvest slots for spawning miners;
  // reserving singleton tasks (fill_spawn, defend, etc.) would block live creeps.
  for (const creep of intel.myCreeps) {
    if (creep.spawning && creep.memory.taskId) {
      const reserved = queue.get(creep.memory.taskId);
      if (reserved && reserved.type === "harvest" && !queue.getAssignedCreep(reserved.id)) {
        queue.assign(reserved.id, creep.name, tick);
      }
    }
  }

  queueSpawns(
    intel,
    queue,
    spawnQueue,
    miningPlan,
    haulerPlan,
    upgradePlan,
    damagedStructures.length,
    needsFortRepair,
    directives,
  );

  let idleContext:
    | {
        occupiedCoords: Set<number>;
        containerCoords: Set<number>;
        costMatrix: CostMatrix | undefined;
        terrain: RoomTerrain;
      }
    | undefined;

  for (const creep of intel.myCreeps) {
    if (creep.spawning || creep.memory.targetRoom !== undefined) {
      continue;
    }

    const profile = {
      role: creep.memory.role,
      room: creep.pos.roomName,
      caps: extractCapabilities(creep.body),
    };

    let task = queue.getTaskForCreep(creep.name);

    // After a global reset, re-link the creep to its persisted task descriptor if still valid.
    if (!task && creep.memory.taskId) {
      const persisted = queue.get(creep.memory.taskId);
      if (persisted && !queue.getAssignedCreep(persisted.id)) {
        queue.assign(persisted.id, creep.name, creep.memory.taskAssignedAt ?? tick);
        task = persisted;
      }
    }

    if (!task) {
      const candidate = queue.findBestTask(profile, tick);
      if (!candidate) {
        creep.memory.taskId = undefined;
        if (!idleContext) {
          const occupiedCoords = new Set<number>();
          for (const ally of intel.myCreeps) occupiedCoords.add(ally.pos.x * 50 + ally.pos.y);
          for (const foe of intel.hostiles) occupiedCoords.add(foe.pos.x * 50 + foe.pos.y);
          const containerCoords = new Set<number>();
          for (const container of intel.containers) {
            containerCoords.add(container.pos.x * 50 + container.pos.y);
          }
          idleContext = {
            occupiedCoords,
            containerCoords,
            costMatrix: getRoomCostMatrix(roomName, intel.structureCount),
            terrain: Game.map.getRoomTerrain(roomName),
          };
        }
        nudgeIdleCreepIfBlocking(
          creep,
          intel,
          sources,
          idleContext.occupiedCoords,
          idleContext.containerCoords,
          idleContext.costMatrix,
          idleContext.terrain,
        );
        continue;
      }

      queue.assign(candidate.id, creep.name, tick);
      creep.memory.taskId = candidate.id;
      creep.memory.taskAssignedAt = tick;
      task = candidate;
    }

    const result = executeTask(creep, task, intel);
    if (result === "executing") {
      continue;
    }

    if (result === "completed") {
      queue.remove(task.id);
      if (task.scope === "manual" && Memory.manualTasks) {
        delete Memory.manualTasks[task.id];
      }
    } else {
      queue.unassign(task.id);
    }
    creep.memory.taskId = undefined;
    creep.memory.working = creep.store[RESOURCE_ENERGY] > 0;
  }
}
