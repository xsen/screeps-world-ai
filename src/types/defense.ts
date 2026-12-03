export interface TowerPolicy {
  /** Focus-fire NPC Invaders (healers first). */
  focusInvaders: boolean;
  /**
   * Emergency fallback when no active defender is alive and player hostiles
   * are present. Disabled by default to prevent tower energy drain.
   */
  fallbackTowerDefense: boolean;
  /** Minimum tower energy required before healing injured friendly creeps. */
  minHealEnergy: number;
}

export interface RoomDefenseMemory {
  /** Outside tiles 8-adjacent to outermost ramparts, packed as x * 50 + y. */
  borderPacked: number[];
  /** IDs of outermost ramparts adjacent to border tiles. */
  outerRampartIds: string[];
  /** Max repair cap for inner walls/ramparts (default 1_000_000). */
  innerCap: number;
  /** Target repair hits for outer ramparts (default 10_000_000). */
  outerTargetHits: number;
  /** True if BFS from exits did not reach spawn/storage/controller. */
  intact: boolean;
  scannedAt: number;
}

export interface PerimeterScanResult {
  borderPacked: number[];
  outerRampartIds: string[];
  innerFortIds: string[];
  intact: boolean;
}
