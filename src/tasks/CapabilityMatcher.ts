import type { BodyPartName, CapabilityRequirement } from "../types/task.ts";

/**
 * Zero template listing every part the capability system reasons about.
 *
 * `extractCapabilities` clones it so a caller always receives a complete record
 * and a missing part reads as `0` rather than `undefined`.
 */
const EMPTY_CAPABILITIES: Readonly<Record<BodyPartName, number>> = {
  move: 0,
  work: 0,
  carry: 0,
  attack: 0,
  ranged_attack: 0,
  tough: 0,
  heal: 0,
  claim: 0,
};

/**
 * Counts the live body parts of a creep.
 *
 * A part only counts while it still has hits left, so a creep that has been
 * chewed up by attackers progressively loses the tasks it can no longer perform.
 */
export function extractCapabilities(
  body: readonly { type: BodyPartConstant; hits?: number }[],
): Record<BodyPartName, number> {
  const counts: Record<BodyPartName, number> = { ...EMPTY_CAPABILITIES };

  for (const part of body) {
    if (part.hits !== undefined && part.hits <= 0) {
      continue;
    }
    if (Object.hasOwn(counts, part.type)) {
      counts[part.type] += 1;
    }
  }

  return counts;
}

/**
 * True when a creep satisfies a task's part requirements.
 *
 * Requirements are lower bounds and unknown parts count as zero, so an empty
 * requirement is satisfied by every creep.
 */
export function meetsCapabilities(
  have: Partial<Record<BodyPartName, number>>,
  req: CapabilityRequirement,
): boolean {
  for (const part of Object.keys(req) as BodyPartName[]) {
    const needed = req[part] ?? 0;
    if ((have[part] ?? 0) < needed) {
      return false;
    }
  }

  return true;
}
