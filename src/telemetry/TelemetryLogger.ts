import { ACTIVE_SEGMENTS, MAX_SEGMENT_CHARS, SEGMENTS } from "../constants/segments.ts";
import type { BotSnapshot, BotStats, LogCategory, LogLevel } from "../types/telemetry.ts";

/**
 * Appends newline-delimited lines to a segment acting as a ring buffer.
 *
 * Segments are hard-capped at 100 KB by Screeps, so the buffer keeps its tail and
 * never stores a partial leading line: the slice is trimmed up to the first newline.
 */
export function appendRingBuffer(
  existing: string,
  newLines: string[],
  maxChars = MAX_SEGMENT_CHARS,
): string {
  const appended = newLines.filter((line) => line.length > 0).join("\n");
  const combined =
    existing.length === 0
      ? appended
      : appended.length === 0
        ? existing
        : `${existing}\n${appended}`;

  if (combined.length <= maxChars) {
    return combined;
  }

  const tail = combined.slice(combined.length - maxChars);
  const firstNewline = tail.indexOf("\n");
  return firstNewline === -1 ? tail : tail.slice(firstNewline + 1);
}

/**
 * Renders an error as a single pipe-delimited segment line.
 *
 * Line breaks become the literal `\n` and pipes become `/` so the CLI can split
 * the record into fields and later restore the stack offline.
 */
export function formatErrorLine(tick: number, room: string, context: string, err: unknown): string {
  const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
  const safeStack = stack.replace(/\r/g, "\\n").replace(/\n/g, "\\n").replace(/\|/g, "/");
  return `${tick}|${room}|${context}|${safeStack}`;
}

/** First line of an error's stack/message, kept short enough for the event log. */
function summarizeError(err: unknown): string {
  const stack = err instanceof Error ? (err.stack ?? err.message) : String(err);
  const firstLine = stack.split(/[\r\n]/)[0] ?? "";
  return firstLine.length > 160 ? `${firstLine.slice(0, 160)}...` : firstLine;
}

export class TelemetryLogger {
  private eventBuffer: string[] = [];
  private errorBuffer: string[] = [];
  private activatedAtTick: number | undefined;

  /** Requests the telemetry segments; their contents arrive on the next tick. */
  keepSegmentsActive(): void {
    RawMemory.setActiveSegments([...ACTIVE_SEGMENTS]);
    if (this.activatedAtTick === undefined && typeof Game !== "undefined") {
      this.activatedAtTick = Game.time;
    }
  }

  log(level: LogLevel, category: LogCategory, room: string, message: string): void {
    this.eventBuffer.push(
      `${Game.time}|${level}|${category}|${room}|${message.replace(/[\r\n]+/g, " ")}`,
    );
  }

  logError(room: string, context: string, err: unknown): void {
    this.errorBuffer.push(formatErrorLine(Game.time, room, context, err));
    this.log("error", "error", room, `${context}: ${summarizeError(err)}`);
  }

  flush(): void {
    // On the very first tick after a global reset, RawMemory.segments[id] may still be
    // undefined while Screeps loads existing segment contents for the next tick.
    const canAppendSafe = (segId: number): boolean =>
      RawMemory.segments[segId] !== undefined ||
      (this.activatedAtTick !== undefined && Game.time > this.activatedAtTick);

    if (this.eventBuffer.length > 0 && canAppendSafe(SEGMENTS.EVENTS)) {
      RawMemory.segments[SEGMENTS.EVENTS] = appendRingBuffer(
        RawMemory.segments[SEGMENTS.EVENTS] ?? "",
        this.eventBuffer,
      );
      this.eventBuffer = [];
    }

    if (this.errorBuffer.length > 0 && canAppendSafe(SEGMENTS.ERRORS)) {
      RawMemory.segments[SEGMENTS.ERRORS] = appendRingBuffer(
        RawMemory.segments[SEGMENTS.ERRORS] ?? "",
        this.errorBuffer,
      );
      this.errorBuffer = [];
    }
  }

  writeSnapshot(snapshot: BotSnapshot): void {
    let serialized = JSON.stringify(snapshot);
    if (serialized.length > MAX_SEGMENT_CHARS) {
      serialized = JSON.stringify({
        ...snapshot,
        operations: snapshot.operations.slice(0, 50),
      });
    }
    RawMemory.segments[SEGMENTS.STATE_SNAPSHOT] = serialized.slice(0, MAX_SEGMENT_CHARS);
  }

  writeStats(stats: BotStats): void {
    const serialized = JSON.stringify(stats);
    if (serialized.length <= MAX_SEGMENT_CHARS) {
      RawMemory.segments[SEGMENTS.STATS] = serialized;
    }
  }
}

export const telemetry = new TelemetryLogger();
