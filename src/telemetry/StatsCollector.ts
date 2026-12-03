import "../types/memory.ts";
import { roomIntel } from "../core/RoomIntel.ts";
import type { BotStats, RoomStats } from "../types/telemetry.ts";

/**
 * Computes min hits across the outer rampart IDs recorded in the room defense memory.
 *
 * Ids are resolved through `Game.getObjectById` as the task spec requires. Missing or
 * unscanned ramparts contribute nothing and are ignored.
 */
function minOuterRampartHits(room: Room): number {
  const defense = room.memory.defense;
  if (!defense || defense.outerRampartIds.length === 0) {
    return 0;
  }

  let minHits = Number.POSITIVE_INFINITY;
  for (const id of defense.outerRampartIds) {
    const rampart = Game.getObjectById<StructureRampart>(id);
    if (rampart && rampart.hits < minHits) {
      minHits = rampart.hits;
    }
  }

  return Number.isFinite(minHits) ? minHits : 0;
}

function collectRoomStats(room: Room): RoomStats {
  const intel = roomIntel.get(room);
  const staticCache = roomIntel.getStatic(room.name);
  const minerals: Record<string, number> = {};

  if (staticCache?.mineralId) {
    const mineral = Game.getObjectById(staticCache.mineralId);
    if (mineral) {
      minerals[mineral.mineralType] = mineral.mineralAmount;
    }
  }

  return {
    energyAvailable: room.energyAvailable,
    energyCapacityAvailable: room.energyCapacityAvailable,
    storageEnergy: room.storage?.my ? room.storage.store[RESOURCE_ENERGY] : 0,
    terminalEnergy: room.terminal?.my ? room.terminal.store[RESOURCE_ENERGY] : 0,
    controllerLevel: room.controller?.level ?? 0,
    controllerProgress: room.controller?.progress ?? 0,
    controllerProgressTotal: room.controller?.progressTotal ?? 0,
    creeps: intel.myCreeps.length,
    hostiles: intel.hostiles.length,
    minOuterRampartHits: minOuterRampartHits(room),
    minerals,
  };
}

/**
 * Builds the `BotStats` payload published to the stats segment using cached RoomIntel.
 */
export function collectBotStats(shardName: string, cpuUsed: number): BotStats {
  const rooms: Record<string, RoomStats> = {};
  for (const room of Object.values(Game.rooms)) {
    if (room.controller?.my) {
      rooms[room.name] = collectRoomStats(room);
    }
  }

  return {
    tick: Game.time,
    shard: shardName,
    gcl: {
      level: Game.gcl.level,
      progress: Game.gcl.progress,
      progressTotal: Game.gcl.progressTotal,
    },
    cpu: {
      used: cpuUsed,
      limit: Game.cpu.limit,
      bucket: Game.cpu.bucket,
    },
    rooms,
  };
}
