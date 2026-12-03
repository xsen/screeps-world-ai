/**
 * Centralized RawMemory segment registry.
 * Screeps allows at most 10 active segments per tick (100 KB each).
 * Splitting buffers into separate segments keeps telemetry modular and bounded.
 */
export const SEGMENTS = {
  STATS: 0,
  STATE_SNAPSHOT: 1,
  EVENTS: 2,
  ERRORS: 3,
  COMMAND_INBOX: 4,
} as const;

export type SegmentName = keyof typeof SEGMENTS;
export type SegmentId = (typeof SEGMENTS)[SegmentName];

export const ACTIVE_SEGMENTS: readonly SegmentId[] = [
  SEGMENTS.STATS,
  SEGMENTS.STATE_SNAPSHOT,
  SEGMENTS.EVENTS,
  SEGMENTS.ERRORS,
  SEGMENTS.COMMAND_INBOX,
];

/** Keep below Screeps 100 KB per-segment hard limit to leave serialization headroom. */
export const MAX_SEGMENT_CHARS = 90_000;
