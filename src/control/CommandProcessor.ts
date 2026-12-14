import { Priority } from "../constants/priorities.ts";
import { SEGMENTS } from "../constants/segments.ts";
import { parseRoomPlannerJson, summarizeRoomPlan } from "../colony/RoomLayoutPlanner.ts";
import { telemetry } from "../telemetry/TelemetryLogger.ts";
import type { RoomDefenseMemory, TowerPolicy } from "../types/defense.ts";
import type { BotSettingsMemory } from "../types/memory.ts";
import type { CommandAction, CommandBatch, CommandEnvelope } from "../types/command.ts";
import type { PlanStructureType, RawPlannerJson, RoomPlan } from "../types/plan.ts";
import type {
  OperationParams,
  OperationRecord,
  OperationSummary,
  OperationStatus,
  OperationType,
} from "../types/operation.ts";
import type { TaskDescriptor, TaskType } from "../types/task.ts";

/** Defaults applied when a room has no defense memory yet. */
const DEFAULT_INNER_CAP = 1_000_000;
const DEFAULT_OUTER_TARGET_HITS = 10_000_000;

/** Defaults applied when a bot settings object is missing or partial. */
const DEFAULT_SETTINGS: Required<BotSettingsMemory> = {
  bucketReserve: 500,
  snapshotInterval: 10,
  statsInterval: 10,
  lastAckSeq: 0,
};

/**
 * Mutable view over the parts of `Memory` the command plane writes to.
 *
 * Kept as a plain structure so the command logic can be unit-tested without a
 * Screeps `Game`/`Memory` runtime.
 */
export interface CommandState {
  settings: BotSettingsMemory;
  operations: Record<string, OperationRecord>;
  manualTasks: Record<string, TaskDescriptor>;
  rooms: Record<string, RoomMemory>;
}

/**
 * Everything a batch produced: rooms to rescan, rooms to re-sync a layout for,
 * acknowledged sequence numbers and log lines.
 */
export interface CommandEffects {
  scanRooms: string[];
  planRooms: string[];
  ackedSeqs: number[];
  logs: string[];
}

/** Task input accepted by the console API: `id`/`createdAt` are generated, the rest is optional. */
export type ConsoleTaskInput = { id?: string; type: TaskType; room: string } &
  Partial<Omit<TaskDescriptor, "createdAt" | "id" | "type" | "room">>;

/** Defense tuning options accepted by the console API. */
export interface DefenseConfigOptions {
  innerCap?: number;
  outerTargetHits?: number;
  fallbackTowerDefense?: boolean;
  focusInvaders?: boolean;
}

/** Layout tuning options accepted by the console API. */
export interface PlanConfigOptions {
  rebuild?: boolean;
  buildDefense?: boolean;
  minDefenseRcl?: number;
}

/** `bot.plan.status()` result for a room that has a stored layout plan. */
export interface PlanConsoleStatus {
  room: string;
  total: number;
  byType: Partial<Record<PlanStructureType, number>>;
  rebuild: boolean;
  buildDefense: boolean;
  minDefenseRcl: number;
  updatedAt: number;
}

/** `bot.plan.status()` result for a room without a stored layout plan. */
export interface PlanConsoleStatusMissing {
  room: string;
  hasPlan: false;
}

/** Optional hooks the kernel can inject so the console mirrors live behaviour. */
export interface ConsoleHandlers {
  onDefenseScan?: (room: string) => string;
  onPlanSync?: (room: string) => string;
  getStatus?: () => unknown;
}

/** Shape of the object published as `global.bot` in the Screeps console. */
export interface ConsoleApi {
  help(): string;
  status(): unknown;
  op: {
    list(): OperationSummary[];
    add(type: OperationType, room: string, params?: OperationParams, note?: string): string;
    pause(id: string): string;
    resume(id: string): string;
    cancel(id: string): string;
    update(id: string, params: Partial<OperationParams>): string;
  };
  task: {
    list(): TaskDescriptor[];
    add(task: ConsoleTaskInput): string;
    cancel(id: string): string;
  };
  defense: {
    scan(room: string): string;
    config(room: string, opts?: DefenseConfigOptions): string;
  };
  plan: {
    status(room: string): PlanConsoleStatus | PlanConsoleStatusMissing;
    set(room: string, raw: RawPlannerJson, opts?: PlanConfigOptions): string;
    config(room: string, opts?: PlanConfigOptions): string;
    clear(room: string): string;
  };
  config: {
    set(key: "bucketReserve" | "snapshotInterval" | "statsInterval", value: number): string;
  };
}

declare global {
  var bot: ConsoleApi | undefined;
}

function ensureRoomMemory(state: CommandState, room: string): RoomMemory {
  let roomMemory = state.rooms[room];
  if (!roomMemory) {
    roomMemory = {};
    state.rooms[room] = roomMemory;
  }
  return roomMemory;
}

/** Removes a manual task; returns `false` when the id was never queued. */
function cancelTask(state: CommandState, id: string): boolean {
  if (!Object.hasOwn(state.manualTasks, id)) {
    return false;
  }

  delete state.manualTasks[id];
  return true;
}

/**
 * Applies a single command action to the in-memory control-plane state.
 *
 * Pure with respect to `Game`: it only mutates the `CommandState` it is given and
 * reports one log line plus an optional room to rescan.
 */
export function applyCommandAction(
  action: CommandAction,
  state: CommandState,
  currentTick: number,
): { scanRoom?: string; planRoom?: string; clearPlanRoom?: string; log: string } {
  switch (action.kind) {
    case "op.add": {
      const id = action.id ?? `op-${action.type}-${action.room}-${currentTick}`;
      state.operations[id] = {
        id,
        type: action.type,
        room: action.room,
        status: "active",
        createdAt: currentTick,
        updatedAt: currentTick,
        createdBy: action.createdBy ?? "agent",
        note: action.note,
        params: action.params ?? {},
      };
      return { log: `op.add ${id} type=${action.type} room=${action.room}` };
    }

    case "op.status": {
      const record = state.operations[action.id];
      if (!record) {
        return { log: `op.status ${action.id} rejected: unknown operation` };
      }
      record.status = action.status;
      record.updatedAt = currentTick;
      return { log: `op.status ${action.id} -> ${action.status}` };
    }

    case "op.update": {
      const record = state.operations[action.id];
      if (!record) {
        return { log: `op.update ${action.id} rejected: unknown operation` };
      }
      record.params = { ...record.params, ...action.params };
      record.updatedAt = currentTick;
      return { log: `op.update ${action.id} params merged` };
    }

    case "task.add": {
      const id = action.task.id || `manual-${action.task.type}-${action.task.room}-${currentTick}`;
      state.manualTasks[id] = {
        ...action.task,
        id,
        scope: action.task.scope ?? "manual",
        priority: action.task.priority ?? Priority.MANUAL,
        requiredCap: action.task.requiredCap ?? {},
        createdAt: currentTick,
      };
      return {
        log: `task.add ${id} type=${action.task.type} room=${action.task.room}`,
      };
    }

    case "task.cancel": {
      const removed = cancelTask(state, action.id);
      return { log: `task.cancel ${action.id} ${removed ? "ok" : "rejected: unknown task"}` };
    }

    case "defense.scan": {
      return { scanRoom: action.room, log: `defense.scan ${action.room} queued` };
    }

    case "defense.config": {
      const roomMemory = ensureRoomMemory(state, action.room);
      const defense: RoomDefenseMemory = roomMemory.defense ?? {
        borderPacked: [],
        outerRampartIds: [],
        innerCap: DEFAULT_INNER_CAP,
        outerTargetHits: DEFAULT_OUTER_TARGET_HITS,
        intact: false,
        scannedAt: 0,
      };
      if (action.innerCap !== undefined) {
        defense.innerCap = action.innerCap;
      }
      if (action.outerTargetHits !== undefined) {
        defense.outerTargetHits = action.outerTargetHits;
      }
      roomMemory.defense = defense;

      const towerPolicy: TowerPolicy = roomMemory.towerPolicy ?? {
        focusInvaders: true,
        fallbackTowerDefense: false,
        minHealEnergy: 200,
      };
      if (action.focusInvaders !== undefined) {
        towerPolicy.focusInvaders = action.focusInvaders;
      }
      if (action.fallbackTowerDefense !== undefined) {
        towerPolicy.fallbackTowerDefense = action.fallbackTowerDefense;
      }
      roomMemory.towerPolicy = towerPolicy;

      return {
        log:
          `defense.config ${action.room} innerCap=${defense.innerCap} ` +
          `outerTargetHits=${defense.outerTargetHits} focusInvaders=${towerPolicy.focusInvaders} ` +
          `fallbackTowerDefense=${towerPolicy.fallbackTowerDefense}`,
      };
    }

    case "config.set": {
      state.settings[action.key] = action.value;
      return { log: `config.set ${action.key}=${action.value}` };
    }

    case "plan.set": {
      if (
        !action.plan ||
        typeof action.plan !== "object" ||
        !action.plan.buildings ||
        typeof action.plan.buildings !== "object" ||
        Array.isArray(action.plan.buildings)
      ) {
        return { log: `plan.set ${action.room} rejected: malformed plan` };
      }
      const roomMemory = ensureRoomMemory(state, action.room);
      roomMemory.plan = { ...action.plan, updatedAt: currentTick };
      const summary = summarizeRoomPlan(roomMemory.plan);
      return {
        planRoom: action.room,
        log:
          `plan.set ${action.room} total=${summary.total} ` +
          `rebuild=${Boolean(roomMemory.plan.rebuild)}`,
      };
    }

    case "plan.config": {
      const plan = state.rooms[action.room]?.plan;
      if (!plan) {
        return { log: `plan.config ${action.room} rejected: no plan` };
      }
      if (action.minDefenseRcl !== undefined) {
        if (!Number.isInteger(action.minDefenseRcl) || action.minDefenseRcl < 0 || action.minDefenseRcl > 8) {
          return { log: `plan.config ${action.room} rejected: invalid minDefenseRcl` };
        }
        plan.minDefenseRcl = action.minDefenseRcl;
      }
      if (action.rebuild !== undefined) {
        plan.rebuild = action.rebuild;
      }
      if (action.buildDefense !== undefined) {
        plan.buildDefense = action.buildDefense;
      }
      plan.updatedAt = currentTick;
      return {
        planRoom: action.room,
        log:
          `plan.config ${action.room} rebuild=${Boolean(plan.rebuild)} ` +
          `buildDefense=${plan.buildDefense !== false} minDefenseRcl=${plan.minDefenseRcl ?? 4}`,
      };
    }

    case "plan.clear": {
      if (state.rooms[action.room]?.plan) {
        delete state.rooms[action.room].plan;
        return { clearPlanRoom: action.room, log: `plan.clear ${action.room} ok` };
      }
      return { clearPlanRoom: action.room, log: `plan.clear ${action.room} noop: no plan` };
    }
  }
}

/**
 * Applies every not-yet-acknowledged command from the inbox batch.
 *
 * Commands older than `lastAckSeq` are dropped, the remainder is replayed in
 * ascending `seq` order and `lastAckSeq` advances as each one lands, so a
 * duplicated sequence number inside the same batch is applied only once.
 */
export function processCommandBatch(
  batch: CommandBatch,
  state: CommandState,
  currentTick: number,
): CommandEffects {
  const effects: CommandEffects = { scanRooms: [], planRooms: [], ackedSeqs: [], logs: [] };
  const planRoomSet = new Set<string>();

  const pending = batch.commands
    .filter((command) => command.seq > state.settings.lastAckSeq)
    .sort((first, second) => first.seq - second.seq);

  for (const command of pending) {
    if (command.seq <= state.settings.lastAckSeq) {
      continue;
    }

    const result = applyCommandAction(command.action, state, currentTick);
    effects.logs.push(result.log);
    effects.ackedSeqs.push(command.seq);
    if (result.scanRoom) {
      effects.scanRooms.push(result.scanRoom);
    }
    if (result.clearPlanRoom) {
      planRoomSet.delete(result.clearPlanRoom);
    }
    if (result.planRoom) {
      planRoomSet.add(result.planRoom);
    }
    state.settings.lastAckSeq = command.seq;
  }

  effects.planRooms.push(...planRoomSet);
  return effects;
}

/** Creates the control-plane slices of `Memory` on first run and returns a live view of them. */
export function ensureMemoryDefaults(): CommandState {
  const existing = (Memory.settings ?? {}) as Partial<BotSettingsMemory>;
  const settings: BotSettingsMemory = {
    bucketReserve: existing.bucketReserve ?? DEFAULT_SETTINGS.bucketReserve,
    snapshotInterval: existing.snapshotInterval ?? DEFAULT_SETTINGS.snapshotInterval,
    statsInterval: existing.statsInterval ?? DEFAULT_SETTINGS.statsInterval,
    lastAckSeq: existing.lastAckSeq ?? DEFAULT_SETTINGS.lastAckSeq,
  };
  Memory.settings = settings;

  const operations: Record<string, OperationRecord> = Memory.operations ?? {};
  Memory.operations = operations;

  const manualTasks: Record<string, TaskDescriptor> = Memory.manualTasks ?? {};
  Memory.manualTasks = manualTasks;

  if (!Memory.rooms) {
    Memory.rooms = {};
  }
  if (!Memory.creeps) {
    Memory.creeps = {};
  }

  return { settings, operations, manualTasks, rooms: Memory.rooms };
}

/** Parses the raw command inbox segment; returns `null` when it is empty or malformed. */
export function parseCommandInbox(raw: string | undefined): CommandBatch | null {
  if (!raw) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") {
      return null;
    }

    const inbox = parsed as { commands?: unknown };
    if (!Array.isArray(inbox.commands)) {
      return null;
    }

    const validCommands = inbox.commands.filter(
      (cmd): cmd is CommandEnvelope =>
        cmd !== null &&
        typeof cmd === "object" &&
        typeof (cmd as { seq?: unknown }).seq === "number" &&
        Number.isFinite((cmd as { seq: number }).seq) &&
        typeof (cmd as { action?: { kind?: unknown } }).action?.kind === "string",
    );

    return { commands: validCommands };
  } catch (err) {
    telemetry.logError("global", "command.inbox.parse", err);
    return null;
  }
}

/**
 * Consumes the CLI/agent command inbox for this tick.
 *
 * Every acknowledged command is echoed to the event log, rooms requested for a
 * perimeter scan are handed to the injected `onDefenseScan` hook, and rooms whose
 * layout plan changed are handed to the injected `onPlanSync` hook.
 */
export function processInboxCommands(
  onDefenseScan?: (room: string) => void,
  onPlanSync?: (room: string) => void,
): void {
  const batch = parseCommandInbox(RawMemory.segments[SEGMENTS.COMMAND_INBOX]);
  if (!batch) {
    return;
  }

  const state = ensureMemoryDefaults();
  const effects = processCommandBatch(batch, state, Game.time);
  if (effects.ackedSeqs.length === 0) {
    return;
  }

  for (const log of effects.logs) {
    telemetry.log("info", "command", "global", log);
  }

  for (const room of effects.scanRooms) {
    if (onDefenseScan) {
      onDefenseScan(room);
    }
    telemetry.log("info", "defense", room, "perimeter scan requested from command inbox");
  }

  for (const room of effects.planRooms) {
    if (onPlanSync) {
      onPlanSync(room);
    }
    telemetry.log("info", "economy", room, "layout sync requested from command inbox");
  }

  telemetry.log(
    "info",
    "command",
    "global",
    `acknowledged ${effects.ackedSeqs.length} command(s), lastAckSeq=${state.settings.lastAckSeq}`,
  );
}

const CONSOLE_HELP = `global.bot API
  bot.help()                                  -> this summary
  bot.status()                              -> colony / operation / task summary
  bot.op.list()                             -> active operations
  bot.op.add(type, room, params?, note?)     -> create an operation
  bot.op.pause(id) / bot.op.resume(id) / bot.op.cancel(id)
  bot.op.update(id, params)                 -> merge operation parameters
  bot.task.list()                           -> manual tasks
  bot.task.add({ type, room, ... })         -> queue a manual task
  bot.task.cancel(id)                       -> drop a manual task
  bot.defense.scan(room)                    -> rescan perimeter now
  bot.defense.config(room, opts)            -> tune innerCap / outerTargetHits / tower policy
  bot.plan.status(room)                     -> tile counts + rebuild / defense flags
  bot.plan.set(room, plannerJson, opts)     -> import a planner layout for a room
  bot.plan.config(room, opts)               -> tune rebuild / buildDefense / minDefenseRcl
  bot.plan.clear(room)                      -> drop the stored layout plan
  bot.config.set(key, value)                -> tune bucketReserve / snapshotInterval / statsInterval`;

function listOperations(): OperationSummary[] {
  const state = ensureMemoryDefaults();
  return Object.values(state.operations).map((record) => ({
    id: record.id,
    type: record.type,
    room: record.room,
    status: record.status,
    createdAt: record.createdAt,
    note: record.note,
  }));
}

function setOperationStatus(id: string, status: OperationStatus): string {
  const state = ensureMemoryDefaults();
  const result = applyCommandAction({ kind: "op.status", id, status }, state, Game.time);
  telemetry.log("info", "op", state.operations[id]?.room ?? "global", result.log);
  return result.log;
}

function addOperation(
  type: OperationType,
  room: string,
  params?: OperationParams,
  note?: string,
): string {
  const state = ensureMemoryDefaults();
  const result = applyCommandAction({ kind: "op.add", type, room, createdBy: "player", params, note }, state, Game.time);
  telemetry.log("info", "op", room, result.log);
  return result.log;
}

function listManualTasks(): TaskDescriptor[] {
  return Object.values(ensureMemoryDefaults().manualTasks);
}

function addManualTask(task: ConsoleTaskInput): string {
  const state = ensureMemoryDefaults();
  const id = task.id ?? `task-${task.type}-${task.room}-${Game.time}`;
  const descriptor: TaskDescriptor = {
    ...task,
    id,
    type: task.type,
    room: task.room,
    scope: task.scope ?? "manual",
    priority: task.priority ?? Priority.MANUAL,
    requiredCap: task.requiredCap ?? {},
    createdAt: Game.time,
  };
  state.manualTasks[id] = descriptor;
  telemetry.log("info", "task", task.room, `task.add ${id} type=${task.type}`);
  return `added task ${id}`;
}

function cancelManualTask(id: string): string {
  const state = ensureMemoryDefaults();
  const removed = cancelTask(state, id);
  const log = `task.cancel ${id} ${removed ? "ok" : "rejected: unknown task"}`;
  telemetry.log("info", "task", "global", log);
  return log;
}

function scanDefense(room: string, handlers: ConsoleHandlers): string {
  const state = ensureMemoryDefaults();
  const result = applyCommandAction({ kind: "defense.scan", room }, state, Game.time);
  const detail = handlers.onDefenseScan?.(room) ?? "scan queued for next tick";
  telemetry.log("info", "defense", room, result.log);
  return `${result.log}: ${detail}`;
}

function configureDefense(
  room: string,
  opts: DefenseConfigOptions,
  handlers: ConsoleHandlers,
): string {
  const state = ensureMemoryDefaults();
  const result = applyCommandAction({ kind: "defense.config", room, ...opts }, state, Game.time);
  telemetry.log("info", "defense", room, result.log);
  if (handlers.onDefenseScan) {
    handlers.onDefenseScan(room);
  }
  return result.log;
}

function planStatus(room: string): PlanConsoleStatus | PlanConsoleStatusMissing {
  const state = ensureMemoryDefaults();
  const plan = state.rooms[room]?.plan;
  if (!plan) {
    return { room, hasPlan: false };
  }

  const summary = summarizeRoomPlan(plan);
  return {
    room,
    total: summary.total,
    byType: summary.byType,
    rebuild: Boolean(plan.rebuild),
    buildDefense: plan.buildDefense !== false,
    minDefenseRcl: plan.minDefenseRcl ?? 4,
    updatedAt: plan.updatedAt,
  };
}

function setPlan(
  room: string,
  raw: RawPlannerJson,
  handlers: ConsoleHandlers,
  opts: PlanConfigOptions = {},
): string {
  if (
    opts.minDefenseRcl !== undefined &&
    (!Number.isInteger(opts.minDefenseRcl) || opts.minDefenseRcl < 0 || opts.minDefenseRcl > 8)
  ) {
    return `plan.set ${room} rejected: invalid minDefenseRcl`;
  }

  const terrain =
    typeof Game !== "undefined" && typeof Game.rooms?.[room]?.getTerrain === "function"
      ? Game.rooms[room].getTerrain()
      : undefined;
  const wallMask = typeof TERRAIN_MASK_WALL === "number" ? TERRAIN_MASK_WALL : 1;

  let plan: RoomPlan;
  try {
    plan = parseRoomPlannerJson(raw, {
      ...opts,
      updatedAt: Game.time,
      isWallTile: terrain ? (x, y) => terrain.get(x, y) === wallMask : undefined,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    telemetry.log("error", "command", room, `plan.set ${room} rejected: ${reason}`);
    return `plan.set ${room} rejected: ${reason}`;
  }

  const state = ensureMemoryDefaults();
  const result = applyCommandAction({ kind: "plan.set", room, plan }, state, Game.time);
  telemetry.log("info", "command", room, result.log);
  const detail = handlers.onPlanSync?.(room);
  return detail ? `${result.log}: ${detail}` : result.log;
}

function configurePlan(room: string, handlers: ConsoleHandlers, opts: PlanConfigOptions = {}): string {
  const state = ensureMemoryDefaults();
  const result = applyCommandAction({ kind: "plan.config", room, ...opts }, state, Game.time);
  telemetry.log("info", "command", room, result.log);
  const detail = result.planRoom ? handlers.onPlanSync?.(room) : undefined;
  return detail ? `${result.log}: ${detail}` : result.log;
}

function clearPlan(room: string): string {
  const state = ensureMemoryDefaults();
  const result = applyCommandAction({ kind: "plan.clear", room }, state, Game.time);
  telemetry.log("info", "command", room, result.log);
  return result.log;
}

function buildConsoleStatus(): unknown {
  const state = ensureMemoryDefaults();
  return {
    tick: Game.time,
    settings: state.settings,
    operations: listOperations(),
    manualTasks: listManualTasks(),
    rooms: Object.keys(state.rooms),
  };
}

/**
 * Publishes the in-game console API on `global.bot`, mirroring the CLI verbs
 * so a human player and the agent drive the same control plane.
 */
export function registerConsoleApi(handlers: ConsoleHandlers = {}): void {
  const bot: ConsoleApi = {
    help: () => CONSOLE_HELP,
    status: () => handlers.getStatus?.() ?? buildConsoleStatus(),
    op: {
      list: () => listOperations(),
      add: (type: OperationType, room: string, params?: OperationParams, note?: string) =>
        addOperation(type, room, params, note),
      pause: (id: string) => setOperationStatus(id, "paused"),
      resume: (id: string) => setOperationStatus(id, "active"),
      cancel: (id: string) => setOperationStatus(id, "cancelled"),
      update: (id: string, params: Partial<OperationParams>) => {
        const state = ensureMemoryDefaults();
        const result = applyCommandAction({ kind: "op.update", id, params }, state, Game.time);
        telemetry.log("info", "op", state.operations[id]?.room ?? "global", result.log);
        return result.log;
      },
    },
    task: {
      list: () => listManualTasks(),
      add: (task: ConsoleTaskInput) => addManualTask(task),
      cancel: (id: string) => cancelManualTask(id),
    },
    defense: {
      scan: (room: string) => scanDefense(room, handlers),
      config: (room: string, opts: DefenseConfigOptions = {}) => configureDefense(room, opts, handlers),
    },
    plan: {
      status: (room: string) => planStatus(room),
      set: (room: string, raw: RawPlannerJson, opts?: PlanConfigOptions) =>
        setPlan(room, raw, handlers, opts),
      config: (room: string, opts?: PlanConfigOptions) => configurePlan(room, handlers, opts),
      clear: (room: string) => clearPlan(room),
    },
    config: {
      set: (key: "bucketReserve" | "snapshotInterval" | "statsInterval", value: number) => {
        const state = ensureMemoryDefaults();
        const result = applyCommandAction({ kind: "config.set", key, value }, state, Game.time);
        telemetry.log("info", "command", "global", result.log);
        return result.log;
      },
    },
  };

  globalThis.bot = bot;
}
