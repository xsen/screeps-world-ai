/**
 * Single-pass room scanner.
 *
 * Two cache levels, both living in the JS heap (they survive ticks but are wiped
 * on a script reload, which is exactly the lifetime of a rebuildable cache):
 *  - `StaticRoomCache` — ids that only change when the room's infrastructure
 *    changes, gathered once per room per script load.
 *  - `TickRoomIntel` — the per-tick snapshot, recomputed at most once per room
 *    per tick, from exactly six `room.find()` calls. Everything downstream
 *    (planners, executors, movement) reads these buckets instead of scanning
 *    the room again.
 */

/** NPC username whose creeps are treated as invaders rather than raiders. */
const INVADER_USERNAME = "Invader";
/** NPC username whose creeps are ignored by the defense doctrine entirely. */
const SOURCE_KEEPER_USERNAME = "Source Keeper";

/**
 * Splits hostile creeps into the two threat classes the bot reacts to differently.
 *
 * Pure and structurally typed so it can be unit-tested with plain objects:
 * `invaders` are NPC invaders, `playerHostiles` are everyone else except Source
 * Keepers, which are dropped from both buckets.
 */
export function classifyHostiles<T extends { owner?: { username?: string } }>(
  hostiles: readonly T[],
): { playerHostiles: T[]; invaders: T[] } {
  const playerHostiles: T[] = [];
  const invaders: T[] = [];

  for (const hostile of hostiles) {
    const username = hostile.owner?.username;
    if (username === INVADER_USERNAME) {
      invaders.push(hostile);
    } else if (username !== SOURCE_KEEPER_USERNAME) {
      playerHostiles.push(hostile);
    }
  }

  return { playerHostiles, invaders };
}

/** Ids and geometry of a room that rarely change; resolved once per script load. */
export interface StaticRoomCache {
  sourceIds: Id<Source>[];
  sourceWorkSpots: Record<string, number>;
  sourceSpawnDist: Record<string, number>;
  mineralId?: Id<Mineral>;
  controllerId?: Id<StructureController>;
  exits: RoomPosition[];
  /** Whether the room had a spawn when the cache was built (distances anchor on it). */
  hasSpawn?: boolean;
}

/**
 * Decides whether a room's static cache must be rebuilt.
 *
 * Pure and structurally typed so it can be unit-tested with plain objects: a
 * missing cache always needs building, and a cache built before the colony's
 * first spawn exists is stale because source distances and work spots were
 * anchored on `room.storage` or the room centre instead of the spawn.
 */
export function shouldInvalidateStaticCache(
  cached: { hasSpawn?: boolean } | undefined,
  structures: readonly { structureType: string }[],
): boolean {
  if (!cached) return true;
  return !cached.hasSpawn && structures.some((s) => s.structureType === STRUCTURE_SPAWN);
}

/** Everything a room needs to be reasoned about during one tick. */
export interface TickRoomIntel {
  room: Room;
  myCreeps: Creep[];
  creepsByRole: Record<string, Creep[]>;
  hostiles: Creep[];
  playerHostiles: Creep[];
  invaders: Creep[];
  injuredAllies: Creep[];
  structures: Structure[];
  spawns: StructureSpawn[];
  extensions: StructureExtension[];
  towers: StructureTower[];
  containers: StructureContainer[];
  links: StructureLink[];
  ramparts: StructureRampart[];
  walls: StructureWall[];
  constructionSites: ConstructionSite[];
  droppedEnergy: Resource<RESOURCE_ENERGY>[];
  tombstonesWithEnergy: Tombstone[];
  structureCount: number;
}

/** A cached snapshot plus the tick it was produced on. */
interface TickSnapshot {
  tick: number;
  intel: TickRoomIntel;
}

export class RoomIntelManager {
  private readonly staticCaches = new Map<string, StaticRoomCache>();
  private readonly snapshots = new Map<string, TickSnapshot>();

  /**
   * Returns the per-tick snapshot of a room, recomputing it only when the
   * cached entry belongs to an older tick.
   */
  get(room: Room): TickRoomIntel {
    const tick = Game.time;
    const cached = this.snapshots.get(room.name);
    if (cached && cached.tick === tick) {
      return cached.intel;
    }

    const intel = this.scan(room);
    this.snapshots.set(room.name, { tick, intel });
    return intel;
  }

  /**
   * Static ids for a room, or `undefined` when the room has never been scanned
   * during this script load. Callers use it to resolve sources and the controller
   * through `Game.getObjectById` instead of another `room.find()` call.
   */
  getStatic(roomName: string): StaticRoomCache | undefined {
    return this.staticCaches.get(roomName);
  }

  /** Scans a room exactly once: six `find()` calls, then a single partition pass. */
  private scan(room: Room): TickRoomIntel {
    const myCreeps = room.find(FIND_MY_CREEPS);
    const hostiles = room.find(FIND_HOSTILE_CREEPS);
    const structures = room.find(FIND_STRUCTURES);

    if (shouldInvalidateStaticCache(this.staticCaches.get(room.name), structures)) {
      this.staticCaches.set(room.name, this.buildStaticCache(room, structures));
    }
    const constructionSites = room.find(FIND_CONSTRUCTION_SITES);
    const droppedResources = room.find(FIND_DROPPED_RESOURCES);
    const tombstones = room.find(FIND_TOMBSTONES);

    const spawns: StructureSpawn[] = [];
    const extensions: StructureExtension[] = [];
    const towers: StructureTower[] = [];
    const containers: StructureContainer[] = [];
    const links: StructureLink[] = [];
    const ramparts: StructureRampart[] = [];
    const walls: StructureWall[] = [];

    for (const structure of structures) {
      switch (structure.structureType) {
        case STRUCTURE_SPAWN:
          spawns.push(structure);
          break;
        case STRUCTURE_EXTENSION:
          extensions.push(structure);
          break;
        case STRUCTURE_TOWER:
          towers.push(structure);
          break;
        case STRUCTURE_CONTAINER:
          containers.push(structure);
          break;
        case STRUCTURE_LINK:
          links.push(structure);
          break;
        case STRUCTURE_RAMPART:
          ramparts.push(structure);
          break;
        case STRUCTURE_WALL:
          walls.push(structure);
          break;
      }
    }

    // FIND_MY_CREEPS excludes creeps currently spawning; include them so planners
    // count in-progress spawns and do not queue duplicates across ticks.
    if (typeof Game !== "undefined" && Game.creeps) {
      const seenNames = new Set(myCreeps.map((creep) => creep.name));
      for (const spawn of spawns) {
        if (!spawn.my) continue;
        const spawningName = spawn.spawning?.name;
        if (!spawningName || seenNames.has(spawningName)) {
          continue;
        }
        const spawningCreep = Game.creeps[spawningName];
        if (spawningCreep) {
          myCreeps.push(spawningCreep);
          seenNames.add(spawningName);
        }
      }
    }

    const creepsByRole: Record<string, Creep[]> = {};
    const injuredAllies: Creep[] = [];
    for (const creep of myCreeps) {
      const { role } = creep.memory;
      if (role) {
        const bucket = creepsByRole[role];
        if (bucket) {
          bucket.push(creep);
        } else {
          creepsByRole[role] = [creep];
        }
      }
      if (creep.hits < creep.hitsMax) {
        injuredAllies.push(creep);
      }
    }

    const { playerHostiles, invaders } = classifyHostiles(hostiles);

    return {
      room,
      myCreeps,
      creepsByRole,
      hostiles,
      playerHostiles,
      invaders,
      injuredAllies,
      structures,
      spawns,
      extensions,
      towers,
      containers,
      links,
      ramparts,
      walls,
      constructionSites,
      droppedEnergy: droppedResources.filter(
        (resource) => resource.resourceType === RESOURCE_ENERGY,
      ) as Resource<RESOURCE_ENERGY>[],
      tombstonesWithEnergy: tombstones.filter(
        (tombstone) => tombstone.store[RESOURCE_ENERGY] > 0,
      ),
      structureCount: structures.length,
    };
  }

  /** Gathers static ids and source distances/spots; rebuilt when a first spawn lands. */
  private buildStaticCache(room: Room, structures: readonly Structure[]): StaticRoomCache {
    const minerals = room.find(FIND_MINERALS);
    const sources = room.find(FIND_SOURCES);
    const terrain = room.getTerrain();
    const spawn = structures.find((s) => s.structureType === STRUCTURE_SPAWN);
    const anchorPos =
      spawn?.pos ?? room.storage?.pos ?? new RoomPosition(25, 25, room.name);

    const sourceWorkSpots: Record<string, number> = {};
    const sourceSpawnDist: Record<string, number> = {};

    for (const source of sources) {
      let spots = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = source.pos.x + dx;
          const ny = source.pos.y + dy;
          if (nx <= 0 || nx >= 49 || ny <= 0 || ny >= 49) continue;
          if (terrain.get(nx, ny) !== TERRAIN_MASK_WALL) {
            spots += 1;
          }
        }
      }
      sourceWorkSpots[source.id] = Math.max(1, spots);

      const search = PathFinder.search(
        anchorPos,
        { pos: source.pos, range: 1 },
        { maxRooms: 1 },
      );
      sourceSpawnDist[source.id] =
        !search.incomplete && search.path.length > 0
          ? search.path.length
          : anchorPos.getRangeTo(source.pos);
    }

    return {
      sourceIds: sources.map((source) => source.id),
      sourceWorkSpots,
      sourceSpawnDist,
      mineralId: minerals[0]?.id,
      controllerId: room.controller?.id,
      exits: room.find(FIND_EXIT),
      hasSpawn: spawn !== undefined,
    };
  }
}

/** Process-wide room scanner shared by every subsystem. */
export const roomIntel = new RoomIntelManager();
