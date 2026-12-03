import { roomIntel } from "../core/RoomIntel.ts";
import type { TickRoomIntel } from "../core/RoomIntel.ts";

/** Half of a link's capacity: above this a link is worth draining. */
const MIN_DONOR_AMOUNT = 400;
/** Free space a sink must have before a donor is pointed at it. */
const MIN_SINK_CAPACITY = 200;
/** A source link sits within this range of its source. */
const SOURCE_LINK_RANGE = 2;
/** A storage link sits within this range of the storage. */
const STORAGE_LINK_RANGE = 2;
/** A controller link sits within this range of the controller. */
const CONTROLLER_LINK_RANGE = 4;

/** Anything whose position can be measured: `StructureLink`, `Source`, ... */
type Positional = { pos: RoomPosition };

/**
 * Splits the room's links into the three roles the economy uses.
 *
 * Pure and structurally typed so it can be unit-tested without the Screeps
 * runtime: a source link is recognised by proximity (a link standing on a
 * source is the miner's sink), the storage and controller links are the closest
 * remaining link to their anchor. Sinks are never also donors, so energy only
 * ever flows towards the base.
 */
export function classifyLinks<Link extends Positional>(
  links: readonly Link[],
  sources: readonly Positional[],
  storagePos?: RoomPosition,
  controllerPos?: RoomPosition,
): { sourceLinks: Link[]; storageLink?: Link; controllerLink?: Link } {
  const sourceLinks = links.filter((link) =>
    sources.some((source) => link.pos.getRangeTo(source.pos) <= SOURCE_LINK_RANGE),
  );
  const isSourceLink = new Set(sourceLinks);

  const storageLink = closestLinkInRange(
    links.filter((link) => !isSourceLink.has(link)),
    storagePos,
    STORAGE_LINK_RANGE,
  );

  const controllerLink = closestLinkInRange(
    links.filter((link) => !isSourceLink.has(link) && link !== storageLink),
    controllerPos,
    CONTROLLER_LINK_RANGE,
  );

  return { sourceLinks, storageLink, controllerLink };
}

/** Closest of `candidates` to `anchor`, or `undefined` when none is in range. */
function closestLinkInRange<Link extends Positional>(
  candidates: readonly Link[],
  anchor: RoomPosition | undefined,
  range: number,
): Link | undefined {
  if (anchor === undefined) {
    return undefined;
  }

  let best: Link | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const distance = candidate.pos.getRangeTo(anchor);
    if (distance <= range && distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }

  return best;
}

/** Free energy space in a link. */
function freeCapacity(link: StructureLink): number {
  return link.store.getFreeCapacity(RESOURCE_ENERGY);
}

/**
 * Pushes energy through the colony's link network.
 *
 * Links are the cheapest possible hauler — zero creep, zero pathfinding — so
 * every source link drains as soon as it holds half a link of energy and its
 * cooldown has cleared. The controller link is preferred while the controller
 * still needs upgrading, because that is where energy is scarcest; otherwise
 * the source link feeds storage. Returns the number of transfers issued this
 * tick.
 */
export function processLinks(intel: TickRoomIntel): number {
  const links = intel.links;
  if (links.length === 0) {
    return 0;
  }

  const staticCache = roomIntel.getStatic(intel.room.name);
  const sources = (staticCache?.sourceIds ?? [])
    .map((id) => Game.getObjectById(id))
    .filter((source): source is Source => source !== null);

  const controller = intel.room.controller ?? undefined;
  const { sourceLinks, storageLink, controllerLink } = classifyLinks(
    links,
    sources,
    intel.room.storage?.pos,
    controller?.pos,
  );

  // At RCL 8 the controller only needs energy while a maintainer is running;
  // otherwise the storage link is the better sink.
  const controllerNeedsEnergy =
    controller === undefined || controller.level < 8 || intel.room.memory.maintainingRcl8 === true;

  let controllerLinkFree = controllerLink ? freeCapacity(controllerLink) : 0;
  let storageLinkFree = storageLink ? freeCapacity(storageLink) : 0;
  let transfers = 0;

  for (const donor of sourceLinks) {
    const amount = donor.store[RESOURCE_ENERGY];
    if (amount < MIN_DONOR_AMOUNT || donor.cooldown !== 0) {
      continue;
    }

    if (controllerLink !== undefined && controllerNeedsEnergy && controllerLinkFree >= MIN_SINK_CAPACITY) {
      if (donor.transferEnergy(controllerLink) === OK) {
        controllerLinkFree = Math.max(0, controllerLinkFree - amount);
        transfers += 1;
      }
      continue;
    }

    if (storageLink !== undefined && storageLinkFree >= MIN_SINK_CAPACITY) {
      if (donor.transferEnergy(storageLink) === OK) {
        storageLinkFree = Math.max(0, storageLinkFree - amount);
        transfers += 1;
      }
    }
  }

  return transfers;
}
