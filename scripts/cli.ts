/**
 * Agent & human control-plane CLI.
 *
 * Talks to the Screeps HTTP console API to read and write RawMemory segments, and
 * decodes bundled `line:col` stack frames offline using the local Vite sourcemap,
 * which keeps the in-game CPU cost of error reporting at zero.
 */
// RoomLayoutPlanner is game-facing code, so the scripts tsconfig needs the Screeps
// ambient types once this CLI pulls the planner into its program.
/// <reference types="screeps" />

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import axios from "axios";
import { WebSocket } from "ws";
import { SourceMapConsumer } from "source-map";
import { config as loadEnv } from "dotenv";

import { SEGMENTS } from "../src/constants/segments.ts";
import { parseRoomPlannerJson, summarizeRoomPlan } from "../src/colony/RoomLayoutPlanner.ts";
import type { PlanStructureType, RawPlannerJson, RoomPlan } from "../src/types/plan.ts";
import type {
  BotSnapshot,
  BotStats,
  ErrorRecord,
  LogCategory,
  LogEvent,
  LogLevel,
} from "../src/types/telemetry.ts";
import type { CommandAction, CommandBatch, CommandEnvelope } from "../src/types/command.ts";
import type { OperationParams, OperationStatus, OperationType } from "../src/types/operation.ts";
import type { TaskDescriptor } from "../src/types/task.ts";

const DEFAULT_SHARD = "shard3";
const CONSOLE_TIMEOUT_MS = 5_000;
const MAX_PENDING_COMMANDS = 64;
const SOURCE_MAP_PATH = path.resolve(import.meta.dirname, "../dist/main.umd.cjs.map");

const LOG_LEVELS = new Set<string>(["debug", "info", "warn", "error"]);
const LOG_CATEGORIES = new Set<string>([
  "kernel",
  "spawn",
  "task",
  "economy",
  "defense",
  "op",
  "command",
  "error",
]);

/* ---------------------------------------------------------------------------
 * Pure segment parsers (unit-tested without any network access)
 * --------------------------------------------------------------------------- */

/** Parses the `tick|level|category|room|message` ring buffer of the events segment. */
export function parseEventLines(raw: string): LogEvent[] {
  const events: LogEvent[] = [];

  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }

    const fields = line.split("|");
    if (fields.length < 5) {
      continue;
    }

    const tick = Number(fields[0]);
    if (!Number.isInteger(tick) || !LOG_LEVELS.has(fields[1]) || !LOG_CATEGORIES.has(fields[2])) {
      continue;
    }

    events.push({
      tick,
      level: fields[1] as LogLevel,
      category: fields[2] as LogCategory,
      room: fields[3],
      message: fields.slice(4).join("|"),
    });
  }

  return events;
}

/** Parses the `tick|room|context|stack` error segment, restoring escaped newlines. */
export function parseErrorLines(raw: string): ErrorRecord[] {
  const records: ErrorRecord[] = [];

  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }

    const fields = line.split("|");
    if (fields.length < 4) {
      continue;
    }

    const tick = Number(fields[0]);
    if (!Number.isInteger(tick)) {
      continue;
    }

    const stack = fields
      .slice(3)
      .join("|")
      .replace(/\\n/g, "\n");

    records.push({
      tick,
      room: fields[1],
      context: fields[2],
      message: stack.split("\n")[0] ?? "",
      stack,
    });
  }

  return records;
}

/**
 * Rewrites every `file:line:column` frame of one or more stacks into original
 * `source:line:column (name)` positions, parsing the source map only once.
 */
export function mapStacksWithSourceMap(stacks: readonly string[], mapJson: string): Promise<string[]> {
  return SourceMapConsumer.with(JSON.parse(mapJson), null, (consumer) => {
    return stacks.map((stack) =>
      stack.replace(/([^\s(]+):(\d+):(\d+)/g, (match, file, line, column) => {
        const position = consumer.originalPositionFor({
          line: Number(line),
          column: Number(column),
        });
        if (position.source === null || position.line === null) {
          return match;
        }

        const name = position.name ? ` (${position.name})` : "";
        return `${file}:${line}:${column} -> ${position.source}:${position.line}:${position.column}${name}`;
      }),
    );
  });
}

export async function mapStackWithSourceMap(stack: string, mapJson: string): Promise<string> {
  const [mapped] = await mapStacksWithSourceMap([stack], mapJson);
  return mapped ?? stack;
}

/* ---------------------------------------------------------------------------
 * Room plan payloads (pure: unit-tested, no network access required)
 * --------------------------------------------------------------------------- */

/** Tuning knobs a `plan` subcommand can pass through to the persisted plan. */
export interface PlanCliOptions {
  room?: string;
  rebuild?: boolean;
  buildDefense?: boolean;
  minDefenseRcl?: number;
}

/** Everything `plan apply` needs: validated plan, its summary, and the command to push. */
export interface PlanApplyPayload {
  room: string;
  plan: RoomPlan;
  summary: { total: number; byType: Partial<Record<PlanStructureType, number>> };
  action: Extract<CommandAction, { kind: "plan.set" }>;
}

/**
 * Turns a `screeps-room-planner` JSON export into a `plan.set` command payload.
 *
 * Pure: it never touches the file system or the network, so Vitest can cover
 * validation, room resolution, and flag forwarding. Unknown top-level keys such as
 * `roomFeatures` are dropped because only `buildings` is packed into the plan.
 */
export function buildPlanApplyPayload(rawJson: string, opts: PlanCliOptions = {}): PlanApplyPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`planner file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("planner JSON must be a JSON object");
  }

  const raw = parsed as RawPlannerJson;
  const rawName = typeof raw.name === "string" ? raw.name.trim() : "";
  const room = opts.room !== undefined && opts.room.trim().length > 0 ? opts.room.trim() : rawName;
  if (room.length === 0) {
    throw new Error("planner JSON has no 'name'; pass --room <name> to choose the target room");
  }

  const plan = parseRoomPlannerJson(raw, {
    rebuild: opts.rebuild,
    buildDefense: opts.buildDefense,
    minDefenseRcl: opts.minDefenseRcl,
  });

  return {
    room,
    plan,
    summary: summarizeRoomPlan(plan),
    action: { kind: "plan.set", room, plan },
  };
}

/**
 * Maps the `plan` subcommand flags onto persisted plan options.
 *
 * Negated flags are explicit option keys (`--no-rebuild`, `--no-defense`) rather
 * than parsed prefixes, and a flag plus its negation is rejected instead of
 * silently resolving to whichever was read last.
 */
export function resolvePlanFlags(values: Record<string, unknown>): PlanCliOptions {
  const opts: PlanCliOptions = {};

  if (hasFlag(values, "rebuild") && hasFlag(values, "no-rebuild")) {
    throw new Error("conflicting flags: use only one of --rebuild / --no-rebuild");
  }
  if (hasFlag(values, "rebuild")) opts.rebuild = true;
  if (hasFlag(values, "no-rebuild")) opts.rebuild = false;

  if (hasFlag(values, "defense") && hasFlag(values, "no-defense")) {
    throw new Error("conflicting flags: use only one of --defense / --no-defense");
  }
  if (hasFlag(values, "defense")) opts.buildDefense = true;
  if (hasFlag(values, "no-defense")) opts.buildDefense = false;

  const minDefenseRclText =
    typeof values["min-defense-rcl"] === "number" ? String(values["min-defense-rcl"]) : flagValue(values, "min-defense-rcl");
  if (minDefenseRclText !== undefined) {
    if (!/^\d+$/.test(minDefenseRclText.trim())) {
      throw new Error(`--min-defense-rcl must be an integer between 0 and 8 (got '${minDefenseRclText}')`);
    }
    const minDefenseRcl = Number(minDefenseRclText);
    if (minDefenseRcl > 8) {
      throw new Error(`--min-defense-rcl must be between 0 and 8 (got '${minDefenseRclText}')`);
    }
    opts.minDefenseRcl = minDefenseRcl;
  }

  return opts;
}

/** Reads a planner export from disk, failing with a CLI-friendly message. */
function readPlanFile(file: string | undefined): string {
  if (!file) {
    throw new Error("usage: plan check|apply <file> [--room <name>] [--rebuild] [--no-defense] [--min-defense-rcl <n>]");
  }
  if (!fs.existsSync(file)) {
    throw new Error(`planner file not found: ${file}`);
  }
  return fs.readFileSync(file, "utf-8");
}

/** Combines the `--room` override with the parsed plan tuning flags. */
function planOptions(values: Record<string, unknown>): PlanCliOptions {
  const room = flagValue(values, "room");
  return { ...(room !== undefined ? { room } : {}), ...resolvePlanFlags(values) };
}

/** One-line plan summary shared by `plan check` and `plan apply`. */
function formatPlanSummary(payload: PlanApplyPayload): string {
  const types = Object.entries(payload.summary.byType)
    .map(([type, count]) => `${type}=${count}`)
    .join(" ");
  return (
    `plan ok room=${payload.room} total=${payload.summary.total} ` +
    `rebuild=${payload.plan.rebuild === true} types=${types.length > 0 ? types : "none"}`
  );
}

/* ---------------------------------------------------------------------------
 * Segment transport
 * --------------------------------------------------------------------------- */

interface ApiTarget {
  baseUrl: string;
  token: string;
  shard: string;
}

/** Queues a JS expression in the server-side console for the target shard. */
async function consoleEvaluate(target: ApiTarget, expression: string): Promise<unknown> {
  const response = await axios.post(
    `${target.baseUrl}/api/user/console`,
    { expression, shard: target.shard },
    {
      headers: { "X-Token": target.token },
      timeout: 15_000,
    },
  );

  const payload = response.data as { error?: string; ok?: number } | undefined;
  if (payload?.error) {
    throw new Error(`console rejected expression: ${payload.error}`);
  }
  return payload;
}

async function readSegment(target: ApiTarget, segmentId: number): Promise<string> {
  const response = await axios.get(`${target.baseUrl}/api/user/memory-segment`, {
    params: { segment: segmentId, shard: target.shard },
    headers: { "X-Token": target.token },
    timeout: 15_000,
  });
  const payload = response.data as { data?: string } | undefined;
  return typeof payload?.data === "string" ? payload.data : "";
}

async function writeSegment(target: ApiTarget, segmentId: number, data: string): Promise<void> {
  await axios.post(
    `${target.baseUrl}/api/user/memory-segment`,
    { segment: segmentId, shard: target.shard, data },
    { headers: { "X-Token": target.token }, timeout: 15_000 },
  );
}

/** Reads and parses the command inbox segment. */
async function readCommandBatch(target: ApiTarget): Promise<CommandBatch> {
  const raw = await readSegment(target, SEGMENTS.COMMAND_INBOX);
  if (raw.length === 0) {
    return { commands: [] };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") {
      return { commands: [] };
    }

    const inbox = parsed as { commands?: unknown };
    if (!Array.isArray(inbox.commands)) {
      return { commands: [] };
    }

    return { commands: inbox.commands as CommandEnvelope[] };
  } catch {
    return { commands: [] };
  }
}

/** Reads `lastAckSeq` from the state snapshot so already-applied commands can be dropped. */
async function readLastAckSeq(target: ApiTarget): Promise<number> {
  const snapshot = await readSnapshot(target);
  return typeof snapshot?.lastAckSeq === "number" ? snapshot.lastAckSeq : 0;
}

async function readSnapshot(target: ApiTarget): Promise<BotSnapshot | null> {
  const raw = await readSegment(target, SEGMENTS.STATE_SNAPSHOT);
  if (raw.length === 0) {
    return null;
  }

  try {
    return JSON.parse(raw) as BotSnapshot;
  } catch {
    return null;
  }
}

/** Appends one command to the inbox, keeping only the still-pending ones. */
async function pushCommand(target: ApiTarget, action: CommandAction): Promise<void> {
  const batch = await readCommandBatch(target);
  const lastAckSeq = await readLastAckSeq(target);
  const highestSeq = batch.commands.reduce((max, command) => Math.max(max, command.seq), 0);

  const pending = batch.commands
    .filter((command) => command.seq > lastAckSeq)
    .sort((first, second) => first.seq - second.seq)
    .slice(-MAX_PENDING_COMMANDS);

  const issuedAt = Date.now();
  const seq = Math.max(issuedAt, highestSeq + 1);
  pending.push({ seq, issuedAt, source: "cli", action });

  await writeSegment(target, SEGMENTS.COMMAND_INBOX, JSON.stringify({ commands: pending }));
  console.log(`queued command seq=${seq} action=${action.kind}`);
}

/* ---------------------------------------------------------------------------
 * Rendering helpers
 * --------------------------------------------------------------------------- */

function formatEvent(event: LogEvent): string {
  return [
    String(event.tick).padStart(8),
    event.level.toUpperCase().padEnd(5),
    event.category.padEnd(8),
    event.room.padEnd(7),
    event.message,
  ].join(" ");
}

function printEvents(events: LogEvent[], limit: number, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(events.slice(-limit), null, 2));
    return;
  }

  if (events.length === 0) {
    console.log("no events");
    return;
  }

  for (const event of events.slice(-limit)) {
    console.log(formatEvent(event));
  }
}

async function printErrors(records: ErrorRecord[], limit: number, asJson: boolean): Promise<void> {
  if (records.length === 0) {
    console.log(asJson ? "[]" : "no errors");
    return;
  }

  const slice = records.slice(-limit);
  const mapJson = fs.existsSync(SOURCE_MAP_PATH) ? fs.readFileSync(SOURCE_MAP_PATH, "utf-8") : "";
  const mappedStacks =
    mapJson === ""
      ? slice.map((r) => r.stack)
      : await mapStacksWithSourceMap(
          slice.map((r) => r.stack),
          mapJson,
        );

  const mapped: ErrorRecord[] = slice.map((record, idx) => {
    const stack = mappedStacks[idx] ?? record.stack;
    return { ...record, stack, message: stack.split("\n")[0] ?? "" };
  });

  if (asJson) {
    console.log(JSON.stringify(mapped, null, 2));
    return;
  }

  for (const record of mapped) {
    console.log(`[${record.tick}] ${record.room} ${record.context}`);
    for (const stackLine of record.stack.split("\n")) {
      console.log(`  ${stackLine}`);
    }
  }
}

function printSnapshot(snapshot: BotSnapshot, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }

  console.log(`tick=${snapshot.tick} shard=${snapshot.shard} lastAckSeq=${snapshot.lastAckSeq}`);
  console.log(
    `cpu used=${snapshot.cpu.used} limit=${snapshot.cpu.limit} bucket=${snapshot.cpu.bucket} avg=${snapshot.cpu.avgUsed}`,
  );
  console.log(`gcl level=${snapshot.gcl.level} progress=${Math.round(snapshot.gcl.progressRatio * 100)}%`);
  for (const [roomName, room] of Object.entries(snapshot.rooms)) {
    console.log(
      `room ${roomName} rcl=${room.rcl} energy=${room.energyAvailable}/${room.energyCapacity} ` +
        `creeps=${room.creepCount} storage=${room.storageEnergy} anomalies=${room.anomalies.length}`,
    );
  }
  for (const operation of snapshot.operations) {
    const suffix = operation.note ? ` (${operation.note})` : "";
    console.log(`op ${operation.id} ${operation.type} ${operation.room} ${operation.status}${suffix}`);
  }
}

function printStats(stats: BotStats, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(stats, null, 2));
    return;
  }

  console.log(`tick=${stats.tick} shard=${stats.shard}`);
  console.log(`cpu used=${stats.cpu.used} limit=${stats.cpu.limit} bucket=${stats.cpu.bucket}`);
  console.log(`gcl level=${stats.gcl.level} progress=${stats.gcl.progress}/${stats.gcl.progressTotal}`);
  for (const [roomName, room] of Object.entries(stats.rooms)) {
    console.log(
      `room ${roomName} energy=${room.energyAvailable}/${room.energyCapacityAvailable} ` +
        `creeps=${room.creeps} hostiles=${room.hostiles} minOuterHits=${room.minOuterRampartHits}`,
    );
  }
}

/* ---------------------------------------------------------------------------
 * Subcommands
 * --------------------------------------------------------------------------- */

async function commandStatus(target: ApiTarget, asJson: boolean): Promise<void> {
  const snapshot = await readSnapshot(target);
  if (snapshot) {
    printSnapshot(snapshot, asJson);
    return;
  }

  const raw = await readSegment(target, SEGMENTS.STATS);
  if (raw.length === 0) {
    console.log("no snapshot or stats published yet");
    return;
  }

  printStats(JSON.parse(raw) as BotStats, asJson);
}

async function commandLogs(
  target: ApiTarget,
  options: { errors: boolean; json: boolean; room?: string; category?: string; ticks?: number; limit: number },
): Promise<void> {
  if (options.errors) {
    const records = parseErrorLines(await readSegment(target, SEGMENTS.ERRORS)).filter(
      (record) => !options.room || record.room === options.room,
    );
    await printErrors(records, options.limit, options.json);
    return;
  }

  let events = parseEventLines(await readSegment(target, SEGMENTS.EVENTS));
  if (options.room) {
    events = events.filter((event) => event.room === options.room);
  }
  if (options.category) {
    events = events.filter((event) => event.category === options.category);
  }
  const { ticks } = options;
  if (ticks !== undefined) {
    const newest = events.reduce((max, event) => Math.max(max, event.tick), 0);
    events = events.filter((event) => event.tick > newest - ticks);
  }

  printEvents(events, options.limit, options.json);
}

async function commandOp(
  target: ApiTarget,
  verb: string,
  positionals: string[],
  paramsJson?: string,
): Promise<void> {
  if (verb === "list") {
    const snapshot = await readSnapshot(target);
    const batch = await readCommandBatch(target);
    for (const operation of snapshot?.operations ?? []) {
      const suffix = operation.note ? ` (${operation.note})` : "";
      console.log(`op ${operation.id} ${operation.type} ${operation.room} ${operation.status}${suffix}`);
    }
    for (const command of batch.commands) {
      if (command.action.kind.startsWith("op.")) {
        console.log(`pending seq=${command.seq} ${command.action.kind}`);
      }
    }
    return;
  }

  if (verb === "add") {
    const [type, room] = positionals;
    if (!type || !room) {
      throw new Error("usage: op add <type> <room> [note] [--params '<json>']");
    }
    const note = positionals.slice(2).join(" ");
    const params = paramsJson ? (JSON.parse(paramsJson) as OperationParams) : undefined;
    await pushCommand(target, {
      kind: "op.add",
      type: type as OperationType,
      room,
      createdBy: "player",
      params,
      note: note.length > 0 ? note : undefined,
    });
    return;
  }

  const statusByVerb: Record<string, OperationStatus> = {
    pause: "paused",
    resume: "active",
    cancel: "cancelled",
  };
  const status = statusByVerb[verb];
  const [id] = positionals;
  if (!status || !id) {
    throw new Error("usage: op list | add | pause <id> | resume <id> | cancel <id>");
  }

  await pushCommand(target, { kind: "op.status", id, status });
}

async function commandTask(target: ApiTarget, verb: string, positionals: string[]): Promise<void> {
  if (verb === "list") {
    const batch = await readCommandBatch(target);
    for (const command of batch.commands) {
      if (command.action.kind.startsWith("task.")) {
        console.log(`pending seq=${command.seq} ${command.action.kind}`);
      }
    }
    return;
  }

  if (verb === "add") {
    const [payload] = positionals;
    if (!payload) {
      throw new Error('usage: task add \'{"type":"repair","room":"X0W0","id":"t1"}\'');
    }
    const task = JSON.parse(payload) as Omit<TaskDescriptor, "createdAt">;
    await pushCommand(target, { kind: "task.add", task });
    return;
  }

  const [id] = positionals;
  if (!id) {
    throw new Error("usage: task cancel <id>");
  }
  await pushCommand(target, { kind: "task.cancel", id });
}

async function commandDefense(
  target: ApiTarget,
  verb: string,
  positionals: string[],
  viaConsole: boolean,
): Promise<void> {
  const [room] = positionals;
  if (!room) {
    throw new Error("usage: defense scan <room> | defense config <room> [innerCap] [outerTargetHits]");
  }

  if (verb === "scan") {
    if (viaConsole) {
      await consoleEvaluate(target, `global.bot.defense.scan(${JSON.stringify(room)})`);
      console.log(`console scan requested for ${room}`);
      return;
    }
    await pushCommand(target, { kind: "defense.scan", room });
    return;
  }

  if (verb === "config") {
    const [innerCap, outerTargetHits] = positionals.slice(1);
    const tuning: { innerCap?: number; outerTargetHits?: number } = {};
    if (innerCap !== undefined) {
      const parsed = Number(innerCap);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`invalid innerCap: ${innerCap}`);
      }
      tuning.innerCap = parsed;
    }
    if (outerTargetHits !== undefined) {
      const parsed = Number(outerTargetHits);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`invalid outerTargetHits: ${outerTargetHits}`);
      }
      tuning.outerTargetHits = parsed;
    }

    const action = { kind: "defense.config", room, ...tuning } satisfies CommandAction;

    if (viaConsole) {
      await consoleEvaluate(target, `global.bot.defense.config(${JSON.stringify(room)}, ${JSON.stringify(tuning)})`);
      console.log(`console defense config applied for ${room}`);
      return;
    }

    await pushCommand(target, action);
    return;
  }

  throw new Error("usage: defense scan <room> | defense config <room> [innerCap] [outerTargetHits]");
}

async function fetchUserId(target: ApiTarget): Promise<string> {
  const response = await axios.get(`${target.baseUrl}/api/auth/me`, {
    headers: { "X-Token": target.token },
    timeout: 15_000,
  });
  const payload = response.data as { _id?: string } | undefined;
  if (!payload?._id) {
    throw new Error("failed to fetch Screeps user id from /api/auth/me");
  }
  return payload._id;
}

async function commandExec(target: ApiTarget, expression: string): Promise<void> {
  const userId = await fetchUserId(target);
  const consoleChannel = `user:${userId}/console`;
  const socketUrl = `${target.baseUrl.replace(/^http/, "ws")}/socket/websocket`;
  const printed: string[] = [];
  const results: unknown[] = [];

  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(socketUrl);
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => finish(), CONSOLE_TIMEOUT_MS);

    socket.on("open", () => {
      socket.send(`auth ${target.token}`);
    });

    socket.on("message", (payload) => {
      const text = String(payload);
      if (text.startsWith("auth ")) {
        if (text.startsWith("auth ok")) {
          socket.send(`subscribe ${consoleChannel}`);
          void consoleEvaluate(target, expression).catch((err) => {
            finish(err instanceof Error ? err : new Error(String(err)));
          });
        } else {
          finish(new Error(`WebSocket auth failed: ${text}`));
        }
        return;
      }

      try {
        const parsed: unknown = JSON.parse(text);
        if (!Array.isArray(parsed) || parsed[0] !== consoleChannel) {
          return;
        }
        const data = parsed[1] as {
          shard?: string;
          messages?: { log?: string[]; results?: unknown[] };
          error?: string;
        } | undefined;
        if (data?.shard && data.shard !== target.shard) return;
        if (data?.error) printed.push(`ERROR: ${data.error}`);
        if (data?.messages) {
          printed.push(...(data.messages.log ?? []));
          results.push(...(data.messages.results ?? []));
        }
      } catch {
        // Ignore non-JSON frames (such as server time/protocol messages).
      }
    });

    socket.on("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });
  });

  for (const line of printed) {
    console.log(line);
  }
  for (const streamed of results) {
    console.log(`result: ${JSON.stringify(streamed)}`);
  }
}

async function commandWatch(
  target: ApiTarget,
  options: { errors: boolean; interval: number },
): Promise<void> {
  const seen = new Set<string>();
  console.log(`watching ${options.errors ? "errors" : "events"} every ${options.interval} ms (Ctrl+C to stop)`);

  for (;;) {
    const raw = await readSegment(target, options.errors ? SEGMENTS.ERRORS : SEGMENTS.EVENTS);
    if (options.errors) {
      for (const record of parseErrorLines(raw)) {
        const key = `${record.tick}|${record.room}|${record.context}`;
        if (!seen.has(key)) {
          seen.add(key);
          console.log(`[${record.tick}] ${record.room} ${record.context}: ${record.message}`);
        }
      }
    } else {
      for (const event of parseEventLines(raw)) {
        const key = `${event.tick}|${event.category}|${event.room}|${event.message}`;
        if (!seen.has(key)) {
          seen.add(key);
          console.log(formatEvent(event));
        }
      }
    }

    if (seen.size > 10_000) {
      seen.clear();
    }

    await sleep(options.interval);
  }
}

/* ---------------------------------------------------------------------------
 * Argument handling & entry point
 * --------------------------------------------------------------------------- */

const USAGE = `screeps-world-ai CLI

Usage: npm run cli -- <command> [flags]

Commands
  plan check <file> [--room R] [--rebuild|--no-rebuild] [--defense|--no-defense] [--min-defense-rcl N]   offline
  plan apply <file> [--room R] [--rebuild|--no-rebuild] [--defense|--no-defense] [--min-defense-rcl N]
  plan config <room> [--rebuild|--no-rebuild] [--defense|--no-defense] [--min-defense-rcl N]
  plan clear <room>
  status [--json]
  logs [--errors] [--room R] [--cat C] [--ticks N] [--limit N] [--json]
  op list | op add <type> <room> [note] [--params '<json>'] | op pause|resume|cancel <id>
  task list | task add '<json task>' | task cancel <id>
  defense scan <room> | defense config <room> [innerCap] [outerTargetHits] [--console]
  exec "<js expression>"
  watch [--errors] [--interval MS]

Flags
  --room <name>    room override for plan check/apply (default: planner JSON 'name')
  --rebuild        prune structures and sites absent from the plan
  --no-defense     never place constructedWall / rampart sites from the plan
  --min-defense-rcl N  lowest RCL that unlocks wall/rampart placement (0..8)
  --ptr            target the PTR branch
  --shard <name>   shard to query (default: shard3)
  --json           machine-readable output
  --help           this summary
`;

function flagValue(values: Record<string, unknown>, name: string): string | undefined {
  const value = values[name];
  return typeof value === "string" ? value : undefined;
}

function hasFlag(values: Record<string, unknown>, name: string): boolean {
  return values[name] === true;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

async function main(): Promise<void> {
  loadEnv();

  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    strict: false,
    options: {
      ptr: { type: "boolean" },
      json: { type: "boolean" },
      shard: { type: "string" },
      errors: { type: "boolean" },
      console: { type: "boolean" },
      help: { type: "boolean" },
      room: { type: "string" },
      cat: { type: "string" },
      ticks: { type: "string" },
      limit: { type: "string" },
      interval: { type: "string" },
      params: { type: "string" },
      rebuild: { type: "boolean" },
      "no-rebuild": { type: "boolean" },
      defense: { type: "boolean" },
      "no-defense": { type: "boolean" },
      "min-defense-rcl": { type: "string" },
    },
  });

  const values = parsed.values as Record<string, unknown>;
  const [command, ...rest] = parsed.positionals;

  if (hasFlag(values, "help") || !command) {
    console.log(USAGE);
    return;
  }

  // `plan check` validates a planner export entirely offline, so it runs before
  // the token requirement: a layout can be verified without any credentials.
  if (command === "plan" && (rest[0] ?? "") === "check") {
    const payload = buildPlanApplyPayload(readPlanFile(rest[1]), planOptions(values));
    console.log(formatPlanSummary(payload));
    return;
  }

  const token = process.env.SCREEPS_TOKEN;
  if (!token) {
    throw new Error("SCREEPS_TOKEN is not set (copy .env.example to .env)");
  }

  const target: ApiTarget = {
    baseUrl: hasFlag(values, "ptr") ? "https://screeps.com/ptr" : "https://screeps.com",
    token,
    shard: flagValue(values, "shard") ?? process.env.SCREEPS_SHARD ?? DEFAULT_SHARD,
  };

  switch (command) {
    case "status": {
      await commandStatus(target, hasFlag(values, "json"));
      return;
    }

    case "logs": {
      await commandLogs(target, {
        errors: hasFlag(values, "errors"),
        json: hasFlag(values, "json"),
        room: flagValue(values, "room"),
        category: flagValue(values, "cat"),
        ticks: flagValue(values, "ticks") === undefined ? undefined : positiveInt(flagValue(values, "ticks"), 0),
        limit: positiveInt(flagValue(values, "limit"), 40),
      });
      return;
    }

    case "op": {
      await commandOp(target, rest[0] ?? "list", rest.slice(1), flagValue(values, "params"));
      return;
    }

    case "task": {
      await commandTask(target, rest[0] ?? "list", rest.slice(1));
      return;
    }

    case "defense": {
      await commandDefense(target, rest[0] ?? "", rest.slice(1), hasFlag(values, "console"));
      return;
    }

    case "plan": {
      const verb = rest[0] ?? "";
      const opts = resolvePlanFlags(values);

      if (verb === "apply") {
        const payload = buildPlanApplyPayload(readPlanFile(rest[1]), planOptions(values));
        console.log(formatPlanSummary(payload));
        await pushCommand(target, payload.action);
        return;
      }

      if (verb === "config") {
        const [room] = rest.slice(1);
        if (!room) {
          throw new Error(
            "usage: plan config <room> [--rebuild|--no-rebuild] [--defense|--no-defense] [--min-defense-rcl <n>]",
          );
        }
        if (Object.keys(opts).length === 0) {
          throw new Error(
            "plan config needs at least one of --rebuild/--no-rebuild, --defense/--no-defense, --min-defense-rcl <n>",
          );
        }
        const tuning: Pick<PlanCliOptions, "rebuild" | "buildDefense" | "minDefenseRcl"> = opts;
        await pushCommand(target, { kind: "plan.config", room, ...tuning } satisfies CommandAction);
        return;
      }

      if (verb === "clear") {
        const [room] = rest.slice(1);
        if (!room) {
          throw new Error("usage: plan clear <room>");
        }
        await pushCommand(target, { kind: "plan.clear", room } satisfies CommandAction);
        return;
      }

      throw new Error(
        "usage: plan check|apply <file> | plan config <room> [flags] | plan clear <room>",
      );
    }

    case "exec": {
      const expression = rest.join(" ");
      if (expression.length === 0) {
        throw new Error('usage: exec "<js expression>"');
      }
      await commandExec(target, expression);
      return;
    }

    case "watch": {
      await commandWatch(target, {
        errors: hasFlag(values, "errors"),
        interval: positiveInt(flagValue(values, "interval"), 3_000),
      });
      return;
    }

    default: {
      console.log(USAGE);
      throw new Error(`unknown command: ${command}`);
    }
  }
}

/** Only runs the CLI when this module is the process entry point, so tests can import it. */
function isProcessEntry(): boolean {
  if (process.env.VITEST) {
    return false;
  }

  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(entry).href;
}

if (isProcessEntry()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
