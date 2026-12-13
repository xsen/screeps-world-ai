/**
 * Tower doctrine: spend tower energy on the threats that actually matter.
 *
 * Priority order is deliberate. NPC invaders are permanent, heal-powered nuisances
 * that a burst kills cheaply; player hostiles are left to the active defenders unless
 * the room has no defender alive and the operator explicitly enabled the fallback;
 * injured allies are healed only once the towers hold enough energy for it to be
 * worth the cost; and when nothing needs shooting at, a road or container close
 * to collapsing gets one emergency repair shot before it breaks the haul route.
 */
import "../types/memory.ts";
import type { TickRoomIntel } from "../core/RoomIntel.ts";
import type { TowerPolicy } from "../types/defense.ts";
import { telemetry } from "../telemetry/TelemetryLogger.ts";

/** Minimum tower energy for a single attack/heal shot. */
const MIN_SHOT_ENERGY = 10;

/** Hit ratio below which a road or container is treated as about to break. */
const CRITICAL_REPAIR_RATIO = 0.25;

/** Minimum tower energy worth spending on an emergency road/container repair shot. */
const MIN_TOWER_REPAIR_ENERGY = 700;

/** Defaults applied when a room has no tower policy yet. */
const DEFAULT_POLICY: TowerPolicy = {
  focusInvaders: true,
  fallbackTowerDefense: false,
  minHealEnergy: 200,
};

/** Counts the body parts that can still deliver healing. */
function countActiveHealParts(
  body: readonly { type: BodyPartConstant; hits: number }[],
): number {
  let active = 0;
  for (const part of body) {
    if (part.type === "heal" && part.hits > 0) {
      active += 1;
    }
  }
  return active;
}

/**
 * Picks the single invader a tower burst should focus on.
 *
 * Healing parts come first because they are what keeps an invader alive under fire:
 * the more it still has, the more a burst has to spend on it. Fewer hits and a
 * shorter range are the tie-breakers, so the burst finishes the kill cheaply.
 */
export function selectInvaderTarget<
  T extends {
    id: string;
    hits: number;
    hitsMax: number;
    pos: { getRangeTo(pos: RoomPosition): number };
    body: readonly { type: BodyPartConstant; hits: number }[];
  },
>(invaders: readonly T[], anchorPos?: RoomPosition): T | undefined {
  let best: T | undefined;
  let bestHeal = -1;
  let bestHits = Number.POSITIVE_INFINITY;
  let bestRange = Number.POSITIVE_INFINITY;

  for (const invader of invaders) {
    const heal = countActiveHealParts(invader.body);
    const range = anchorPos ? invader.pos.getRangeTo(anchorPos) : 0;
    if (
      best === undefined ||
      heal > bestHeal ||
      (heal === bestHeal && invader.hits < bestHits) ||
      (heal === bestHeal && invader.hits === bestHits && range < bestRange)
    ) {
      best = invader;
      bestHeal = heal;
      bestHits = invader.hits;
      bestRange = range;
    }
  }

  return best;
}

/** Picks the weakest, then closest hostile: the cheapest one to remove outright. */
function selectWeakestTarget<T extends { hits: number; pos: { getRangeTo(pos: RoomPosition): number } }>(
  hostiles: readonly T[],
  anchorPos?: RoomPosition,
): T | undefined {
  let best: T | undefined;
  let bestHits = Number.POSITIVE_INFINITY;
  let bestRange = Number.POSITIVE_INFINITY;

  for (const hostile of hostiles) {
    const range = anchorPos ? hostile.pos.getRangeTo(anchorPos) : 0;
    if (
      best === undefined ||
      hostile.hits < bestHits ||
      (hostile.hits === bestHits && range < bestRange)
    ) {
      best = hostile;
      bestHits = hostile.hits;
      bestRange = range;
    }
  }

  return best;
}

/** Picks the most damaged friendly creep: the one losing hits the fastest. */
function selectMostInjuredAlly(allies: readonly Creep[]): Creep | undefined {
  let best: Creep | undefined;

  for (const ally of allies) {
    if (best === undefined || ally.hits < best.hits) {
      best = ally;
    }
  }

  return best;
}

/**
 * Picks the road or container closest to collapsing: the lowest `hits / hitsMax`
 * ratio among structures already below `CRITICAL_REPAIR_RATIO` of their hits.
 * Walls and ramparts decay slowly and are handled by wallbuilders, so they are
 * ignored here. Structure types are compared as literal strings so the helper
 * stays testable without Screeps globals.
 */
export function selectCriticalRepairTarget<
  T extends { hits: number; hitsMax: number; structureType: string },
>(structures: readonly T[]): T | undefined {
  let best: T | undefined;
  let bestRatio = Number.POSITIVE_INFINITY;

  for (const structure of structures) {
    if (structure.structureType !== "road" && structure.structureType !== "container") {
      continue;
    }
    if (structure.hits >= structure.hitsMax * CRITICAL_REPAIR_RATIO) {
      continue;
    }
    const ratio = structure.hits / Math.max(1, structure.hitsMax);
    if (ratio < bestRatio) {
      best = structure;
      bestRatio = ratio;
    }
  }

  return best;
}

export class TowerController {
  /**
   * Focus-fires every tower that holds enough energy at one target and returns how
   * many shots were actually accepted. A shared target is the point: one creep
   * losing all its hits stops the whole raid.
   */
  static fireBurstAt(towers: readonly StructureTower[], target: Creep): number {
    let shots = 0;

    for (const tower of towers) {
      if (tower.store[RESOURCE_ENERGY] < MIN_SHOT_ENERGY) {
        continue;
      }
      if (tower.attack(target) === OK) {
        shots += 1;
      }
    }

    return shots;
  }

  /** Runs the tower policy for one room, using the shared tick snapshot. */
  static run(intel: TickRoomIntel): void {
    const stored = intel.room.memory.towerPolicy;
    const policy: TowerPolicy = {
      focusInvaders: stored?.focusInvaders ?? DEFAULT_POLICY.focusInvaders,
      fallbackTowerDefense:
        stored?.fallbackTowerDefense ?? DEFAULT_POLICY.fallbackTowerDefense,
      minHealEnergy: stored?.minHealEnergy ?? DEFAULT_POLICY.minHealEnergy,
    };
    const anchorPos = intel.towers[0]?.pos;

    if (policy.focusInvaders && intel.invaders.length > 0) {
      const target = selectInvaderTarget(intel.invaders, anchorPos);
      if (target) {
        TowerController.fireBurstAt(intel.towers, target);
      }
      return;
    }

    if (intel.playerHostiles.length > 0) {
      // Silent by design: towers drain energy fast, and a live defender is the
      // cheaper answer. The fallback only runs when that defender is gone.
      if (!policy.fallbackTowerDefense) {
        return;
      }
      if (intel.creepsByRole["defender"]?.some((c) => !c.spawning)) {
        return;
      }

      const target = selectWeakestTarget(intel.playerHostiles, anchorPos);
      if (target) {
        const shots = TowerController.fireBurstAt(intel.towers, target);
        if (Game.time % 10 === 0) {
          telemetry.log(
            "warn",
            "defense",
            intel.room.name,
            `tower fallback: no defender alive, burst=${shots} on hostile ${target.id}`,
          );
        }
      }
      return;
    }

    if (intel.injuredAllies.length > 0) {
      const target = selectMostInjuredAlly(intel.injuredAllies);
      if (!target) {
        return;
      }
      for (const tower of intel.towers) {
        if (tower.store[RESOURCE_ENERGY] >= policy.minHealEnergy) {
          tower.heal(target);
        }
      }
      return;
    }

    // Emergency repair: a road or container under a quarter of its hits is about
    // to break the haul route, so it outranks routine wall maintenance. Only the
    // first funded tower fires so one tick spends at most a single repair shot.
    const critical = selectCriticalRepairTarget(intel.structures);
    if (critical) {
      for (const tower of intel.towers) {
        if (tower.store[RESOURCE_ENERGY] >= MIN_TOWER_REPAIR_ENERGY && tower.repair(critical) === OK) {
          break;
        }
      }
    }
  }
}
