import "./types/memory.ts";
import { Kernel } from "./core/Kernel.ts";
import { cleanDeadCreepMemory } from "./core/MemoryManager.ts";
import { roomIntel, type TickRoomIntel } from "./core/RoomIntel.ts";
import {
  ensureMemoryDefaults,
  processInboxCommands,
  registerConsoleApi,
} from "./control/CommandProcessor.ts";
import { applyOperationsToColony, getOperationSummaries } from "./control/OperationManager.ts";
import { planColony } from "./colony/ColonyPlanner.ts";
import { syncRoomLayout } from "./colony/RoomLayoutPlanner.ts";
import { planExpansionOperations, runExpansionCreeps } from "./colony/ExpansionManager.ts";
import { processLinks } from "./colony/LinkController.ts";
import { SpawnQueue, processColonySpawns } from "./colony/SpawnManager.ts";
import { scanRoomPerimeter } from "./defense/PerimeterAnalyzer.ts";
import { TowerController } from "./defense/TowerController.ts";
import { processSellEnergyOperations } from "./market/EnergyMarket.ts";
import { cleanDeadMoveProgress } from "./movement/MoveHelper.ts";
import { TaskQueue } from "./tasks/TaskQueue.ts";
import { collectBotStats } from "./telemetry/StatsCollector.ts";
import { telemetry } from "./telemetry/TelemetryLogger.ts";
import type { BotSnapshot, DefenseSnapshot, RoomSnapshot } from "./types/telemetry.ts";

/** How often an owned room with a layout plan is re-synced (ticks). */
const LAYOUT_SYNC_INTERVAL = 20;
/** Rebuilds prune aggressively, so they are re-synced far more often. */
const REBUILD_SYNC_INTERVAL = 5;

const kernel = new Kernel(typeof Game !== "undefined" ? Game.time : 0);
const taskQueue = new TaskQueue();
const spawnQueue = new SpawnQueue();

function buildDefenseSnapshot(intel: TickRoomIntel): DefenseSnapshot | undefined {
  const defense = intel.room.memory.defense;
  if (!defense && intel.hostiles.length === 0) {
    return undefined;
  }

  const outerSet = new Set(defense?.outerRampartIds ?? []);
  let minOuterHits = Number.POSITIVE_INFINITY;
  let minInnerHits = Number.POSITIVE_INFINITY;
  for (const r of intel.ramparts) {
    if (outerSet.has(r.id)) {
      if (r.hits < minOuterHits) minOuterHits = r.hits;
    } else if (r.hits < minInnerHits) {
      minInnerHits = r.hits;
    }
  }
  for (const w of intel.walls) {
    if (w.hits < minInnerHits) minInnerHits = w.hits;
  }

  const activeDefenderCount =
    intel.creepsByRole["defender"]?.filter((c) => !c.spawning).length ?? 0;

  return {
    scannedAt: defense?.scannedAt ?? 0,
    intact: defense?.intact ?? false,
    borderTileCount: defense?.borderPacked.length ?? 0,
    outerRampartCount: defense?.outerRampartIds.length ?? 0,
    innerCap: defense?.innerCap ?? 1_000_000,
    minOuterHits: Number.isFinite(minOuterHits) ? minOuterHits : 0,
    minInnerHits: Number.isFinite(minInnerHits) ? minInnerHits : 0,
    hostileCount: intel.hostiles.length,
    playerHostileCount: intel.playerHostiles.length,
    invaderCount: intel.invaders.length,
    activeDefenderCount,
  };
}

function buildBotSnapshot(intels: readonly TickRoomIntel[]): BotSnapshot {
  const rooms: Record<string, RoomSnapshot> = {};

  for (const intel of intels) {
    const room = intel.room;
    const ctrl = room.controller;
    const counts = taskQueue.getRoomCounts(room.name);
    const creepsByRole: Record<string, number> = {};
    let idleCreeps = 0;

    for (const [role, list] of Object.entries(intel.creepsByRole)) {
      creepsByRole[role] = list.length;
    }
    for (const creep of intel.myCreeps) {
      if (!creep.spawning && !taskQueue.getTaskForCreep(creep.name)) {
        idleCreeps += 1;
      }
    }

    const anomalies: string[] = [];
    const defenseSnap = buildDefenseSnapshot(intel);
    if (defenseSnap && defenseSnap.scannedAt > 0 && !defenseSnap.intact) {
      anomalies.push("perimeter_breached");
    }
    if (intel.playerHostiles.length > 0 && (creepsByRole["defender"] ?? 0) === 0) {
      anomalies.push("no_active_defender");
    }
    if (intel.myCreeps.length === 0) {
      anomalies.push("zero_creeps");
    }

    rooms[room.name] = {
      rcl: ctrl?.level ?? 0,
      rclProgress: ctrl && ctrl.progressTotal > 0 ? ctrl.progress / ctrl.progressTotal : 0,
      energyAvailable: room.energyAvailable,
      energyCapacity: room.energyCapacityAvailable,
      storageEnergy: room.storage?.my ? room.storage.store[RESOURCE_ENERGY] : 0,
      creepCount: intel.myCreeps.length,
      creepsByRole,
      spawnQueueSize: spawnQueue.getForColony(room.name).length,
      availableTasks: counts.available,
      assignedTasks: counts.assigned,
      idleCreeps,
      defense: defenseSnap,
      anomalies,
    };
  }

  return {
    tick: Game.time,
    shard: Game.shard?.name ?? "shard3",
    heapResetTick: kernel.getHeapResetTick(),
    lastAckSeq: Memory.settings?.lastAckSeq ?? 0,
    cpu: {
      used: Game.cpu.getUsed(),
      limit: Game.cpu.limit,
      bucket: Game.cpu.bucket,
      avgUsed: kernel.getAvgCpu(),
    },
    gcl: {
      level: Game.gcl.level,
      progressRatio: Game.gcl.progressTotal > 0 ? Game.gcl.progress / Game.gcl.progressTotal : 0,
    },
    rooms,
    operations: getOperationSummaries(Memory.operations ?? {}),
  };
}

/**
 * Applies a stored layout plan to a room that is currently visible and owned.
 *
 * Returns a one-line summary so the console can echo it straight back to the
 * player, and only emits an event-log line when the sync actually changed the
 * room, keeping the steady state silent.
 */
function syncVisibleRoomLayout(roomName: string, tick: number): string {
  const room = Game.rooms[roomName];
  if (!room?.controller?.my) {
    return `room ${roomName} not owned/visible`;
  }
  if (!room.memory.plan) {
    return `room ${roomName} has no plan`;
  }

  const report = syncRoomLayout(room, room.memory.plan, tick);
  if (report.placed > 0 || report.prunedStructures > 0 || report.prunedSites > 0) {
    telemetry.log(
      "info",
      "economy",
      roomName,
      `layout sync placed=${report.placed} prunedStructures=${report.prunedStructures} ` +
        `prunedSites=${report.prunedSites} rebuildComplete=${report.rebuildCompleted}`,
    );
  }

  return (
    `synced ${roomName}: placed=${report.placed} ` +
    `prunedStructures=${report.prunedStructures} prunedSites=${report.prunedSites}`
  );
}

let latestIntels: TickRoomIntel[] = [];

kernel.register("snapshot", 1, 0, 0, () => {
  const interval = Math.max(1, Memory.settings?.snapshotInterval ?? 10);
  if (Game.time % interval !== 0) {
    return;
  }
  telemetry.writeSnapshot(buildBotSnapshot(latestIntels));
});

kernel.register("stats", 1, 0, 0, () => {
  const bucketReserve = Memory.settings?.bucketReserve ?? 500;
  if (Game.cpu.bucket < bucketReserve) {
    return;
  }
  const interval = Math.max(1, Memory.settings?.statsInterval ?? 10);
  const offset = interval > 1 ? 1 : 0;
  if (Game.time % interval !== offset) {
    return;
  }
  const shard = Game.shard?.name ?? "shard3";
  telemetry.writeStats(collectBotStats(shard, Game.cpu.getUsed()));
});

const PIXEL_CHECK_INTERVAL = 50;
const PIXEL_CHECK_OFFSET = 7;
const PIXEL_MIN_BUCKET = typeof PIXEL_CPU_COST === "number" ? PIXEL_CPU_COST : 10_000;

kernel.register("pixel", PIXEL_CHECK_INTERVAL, PIXEL_CHECK_OFFSET, PIXEL_MIN_BUCKET, () => {
  if (typeof Game.cpu.generatePixel === "function" && Game.cpu.generatePixel() === OK) {
    telemetry.log("info", "kernel", "global", "generated pixel");
  }
});

export function loop(): void {
  telemetry.keepSegmentsActive();

  try {
    ensureMemoryDefaults();

    // Rooms whose plan was already synced because a command asked for it; the
    // periodic pass below must not duplicate that work in the same tick.
    const syncedPlanRooms = new Set<string>();

    registerConsoleApi({
      onDefenseScan: (roomName: string) => {
        const room = Game.rooms[roomName];
        if (!room) {
          return `room ${roomName} is not visible`;
        }
        const result = scanRoomPerimeter(room);
        return (
          `scanned ${roomName}: outer=${result.outerRampartIds.length} ` +
          `border=${result.borderPacked.length} intact=${result.intact}`
        );
      },
      onPlanSync: (roomName: string) => syncVisibleRoomLayout(roomName, Game.time),
      getStatus: () => buildBotSnapshot(latestIntels),
    });

    processInboxCommands(
      (roomName) => {
        const room = Game.rooms[roomName];
        if (room) {
          scanRoomPerimeter(room);
        } else {
          telemetry.log("warn", "defense", roomName, "cannot scan perimeter: room not visible");
        }
      },
      (roomName) => {
        syncedPlanRooms.add(roomName);
        syncVisibleRoomLayout(roomName, Game.time);
      },
    );

    cleanDeadCreepMemory();

    const aliveCreeps = new Set(Object.keys(Game.creeps));
    taskQueue.cleanup(aliveCreeps, Game.time);
    cleanDeadMoveProgress(aliveCreeps);

    const allRooms = Object.values(Game.rooms);
    const operationsMap = Memory.operations ?? {};
    const busyTerminals = processSellEnergyOperations(operationsMap, allRooms, Game.time);

    const operations = Object.values(operationsMap);
    const tickIntels: TickRoomIntel[] = [];
    const intelMap = new Map<string, TickRoomIntel>();

    for (const room of allRooms) {
      if (!room.controller?.my) {
        continue;
      }

      const intel = roomIntel.get(room);
      tickIntels.push(intel);
      intelMap.set(room.name, intel);

      const directives = applyOperationsToColony(
        operations,
        room.name,
        { hostilesCount: intel.hostiles.length, defense: room.memory.defense },
        taskQueue,
        Game.time,
      );

      planColony(intel, taskQueue, spawnQueue, Game.time, directives);

      // Periodic layout sync: rebuilds advance quickly, plain plans only need
      // a new site every so often.
      if (room.memory.plan && !syncedPlanRooms.has(room.name)) {
        const interval = room.memory.plan.rebuild ? REBUILD_SYNC_INTERVAL : LAYOUT_SYNC_INTERVAL;
        if (Game.time % interval === 0) {
          syncVisibleRoomLayout(room.name, Game.time);
        }
      }
    }

    planExpansionOperations(operationsMap, allRooms, spawnQueue, Game.time, intelMap, busyTerminals);

    for (const intel of tickIntels) {
      processColonySpawns(intel, spawnQueue);
      processLinks(intel);
      TowerController.run(intel);
    }

    runExpansionCreeps(Object.values(Game.creeps), operationsMap);

    latestIntels = tickIntels;
    kernel.runPeriodic(Game.time, Game.cpu.bucket);
  } catch (err) {
    telemetry.logError("global", "loop", err);
  } finally {
    kernel.recordCpu(Game.cpu.getUsed());
    telemetry.flush();
  }
}
