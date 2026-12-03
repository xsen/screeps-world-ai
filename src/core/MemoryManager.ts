/**
 * Removes `Memory.creeps` entries whose creep no longer exists.
 *
 * Creep memory is keyed by name, so an entry survives long after its creep died
 * unless it is pruned; left alone it grows without bound. Returns the number of
 * entries removed so the kernel can log how much garbage the GC collected.
 */
export function cleanDeadCreepMemory(): number {
  let deleted = 0;

  for (const name of Object.keys(Memory.creeps ?? {})) {
    if (!Game.creeps[name]) {
      delete Memory.creeps[name];
      deleted += 1;
    }
  }

  return deleted;
}
