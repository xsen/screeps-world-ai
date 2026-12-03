/**
 * Integrated Prometheus exporter.
 *
 * Polls the stats segment through the Screeps console API and serves it on
 * `/metrics`, so the bot never spends in-game CPU on metrics rendering.
 */
import http from "node:http";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import axios from "axios";
import { Gauge, Registry } from "prom-client";
import { config as loadEnv } from "dotenv";

import { SEGMENTS } from "../src/constants/segments.ts";
import type { BotStats } from "../src/types/telemetry.ts";

const DEFAULT_PORT = 3_000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;

/**
 * Gauges are registered on a registry exactly once; later calls only refresh
 * their values. This cache keeps `updatePrometheusMetrics` idempotent.
 */
interface MetricSet {
  cpuUsed: Gauge;
  cpuLimit: Gauge;
  cpuBucket: Gauge;
  gclLevel: Gauge;
  gclProgress: Gauge;
  roomEnergyAvailable: Gauge;
  roomEnergyCapacity: Gauge;
  roomStorageEnergy: Gauge;
  roomTerminalEnergy: Gauge;
  roomControllerLevel: Gauge;
  roomControllerProgress: Gauge;
  roomCreeps: Gauge;
  roomHostiles: Gauge;
  roomMinOuterRampartHits: Gauge;
  roomMinerals: Gauge;
}

const metricSets = new WeakMap<Registry, MetricSet>();

function createMetricSet(registry: Registry): MetricSet {
  const globalGauge = (name: string, help: string): Gauge =>
    new Gauge({ name: `screeps_${name}`, help, registers: [registry] });

  const roomGauge = (name: string, help: string): Gauge =>
    new Gauge({ name: `screeps_room_${name}`, help, labelNames: ["room"], registers: [registry] });

  return {
    cpuUsed: globalGauge("cpu_used", "CPU used by the bot on the last reported tick"),
    cpuLimit: globalGauge("cpu_limit", "Account CPU limit per tick"),
    cpuBucket: globalGauge("cpu_bucket", "Remaining CPU bucket budget"),
    gclLevel: globalGauge("gcl_level", "Global control level"),
    gclProgress: globalGauge("gcl_progress", "Global control level progress"),
    roomEnergyAvailable: roomGauge("energy_available", "Available energy per room"),
    roomEnergyCapacity: roomGauge("energy_capacity", "Energy capacity per room"),
    roomStorageEnergy: roomGauge("storage_energy", "Storage energy per room"),
    roomTerminalEnergy: roomGauge("terminal_energy", "Terminal energy per room"),
    roomControllerLevel: roomGauge("controller_level", "Controller level per room"),
    roomControllerProgress: roomGauge("controller_progress", "Controller progress per room"),
    roomCreeps: roomGauge("creeps", "Own creeps per room"),
    roomHostiles: roomGauge("hostiles", "Hostile creeps per room"),
    roomMinOuterRampartHits: roomGauge(
      "min_outer_rampart_hits",
      "Lowest hits among the outer ramparts of a room",
    ),
    roomMinerals: new Gauge({
      name: "screeps_room_minerals",
      help: "Remaining mineral amount per room and mineral type",
      labelNames: ["room", "mineral"],
      registers: [registry],
    }),
  };
}

/**
 * Registers the bot gauges on a registry and pushes the current stats into them.
 *
 * Exported as a pure function so the metric mapping can be unit-tested without
 * any HTTP or Screeps access.
 */
export function updatePrometheusMetrics(stats: BotStats, registry: Registry = new Registry()): void {
  let gauges = metricSets.get(registry);
  if (!gauges) {
    gauges = createMetricSet(registry);
    metricSets.set(registry, gauges);
  }

  gauges.cpuUsed.set(stats.cpu.used);
  gauges.cpuLimit.set(stats.cpu.limit);
  gauges.cpuBucket.set(stats.cpu.bucket);
  gauges.gclLevel.set(stats.gcl.level);
  gauges.gclProgress.set(stats.gcl.progress);

  gauges.roomEnergyAvailable.reset();
  gauges.roomEnergyCapacity.reset();
  gauges.roomStorageEnergy.reset();
  gauges.roomTerminalEnergy.reset();
  gauges.roomControllerLevel.reset();
  gauges.roomControllerProgress.reset();
  gauges.roomCreeps.reset();
  gauges.roomHostiles.reset();
  gauges.roomMinOuterRampartHits.reset();
  gauges.roomMinerals.reset();

  for (const [roomName, room] of Object.entries(stats.rooms)) {
    gauges.roomEnergyAvailable.set({ room: roomName }, room.energyAvailable);
    gauges.roomEnergyCapacity.set({ room: roomName }, room.energyCapacityAvailable);
    gauges.roomStorageEnergy.set({ room: roomName }, room.storageEnergy);
    gauges.roomTerminalEnergy.set({ room: roomName }, room.terminalEnergy);
    gauges.roomControllerLevel.set({ room: roomName }, room.controllerLevel);
    gauges.roomControllerProgress.set({ room: roomName }, room.controllerProgress);
    gauges.roomCreeps.set({ room: roomName }, room.creeps);
    gauges.roomHostiles.set({ room: roomName }, room.hostiles);
    gauges.roomMinOuterRampartHits.set({ room: roomName }, room.minOuterRampartHits);
    for (const [mineralType, amount] of Object.entries(room.minerals)) {
      gauges.roomMinerals.set({ room: roomName, mineral: mineralType }, amount);
    }
  }
}

interface ServerConfig {
  baseUrl: string;
  token: string;
  shard: string;
  port: number;
  pollIntervalMs: number;
}

/** Reads the stats segment through the Screeps HTTP memory-segment API. */
async function fetchStats(config: ServerConfig): Promise<BotStats | null> {
  const response = await axios.get(`${config.baseUrl}/api/user/memory-segment`, {
    params: { segment: SEGMENTS.STATS, shard: config.shard },
    headers: {
      Accept: "application/json",
      "X-Token": config.token,
    },
    timeout: 15_000,
  });

  const payload = response.data as { ok?: number; data?: string } | undefined;
  if (!payload?.data) {
    return null;
  }

  try {
    return JSON.parse(payload.data) as BotStats;
  } catch {
    return null;
  }
}

/**
 * Serves `/metrics` and `/health`, refreshing the gauges from the stats segment
 * on an interval.
 */
export async function startStatsServer(config: ServerConfig): Promise<void> {
  const registry = new Registry();
  let lastTick = 0;

  const server = http.createServer((request, response) => {
    if (request.url === "/metrics") {
      void registry
        .metrics()
        .then((body) => {
          response.writeHead(200, { "Content-Type": registry.contentType });
          response.end(body);
        })
        .catch((err) => {
          response.writeHead(500, { "Content-Type": "text/plain" });
          response.end(`metrics error: ${String(err)}\n`);
        });
      return;
    }

    if (request.url === "/health") {
      response.writeHead(lastTick > 0 ? 200 : 503, { "Content-Type": "text/plain" });
      response.end(lastTick > 0 ? `ok tick=${lastTick}\n` : "no stats yet\n");
      return;
    }

    response.writeHead(404, { "Content-Type": "text/plain" });
    response.end("not found\n");
  });

  server.listen(config.port, () => {
    console.log(`stats exporter listening on http://localhost:${config.port}/metrics`);
  });

  for (;;) {
    try {
      const stats = await fetchStats(config);
      if (stats) {
        lastTick = stats.tick;
        updatePrometheusMetrics(stats, registry);
      }
    } catch (err) {
      console.error(`stats poll failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    await sleep(config.pollIntervalMs);
  }
}

/** Only starts the exporter when this module is the process entry point, so tests can import it. */
function isProcessEntry(): boolean {
  if (process.env.VITEST) {
    return false;
  }

  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(entry).href;
}

if (isProcessEntry()) {
  loadEnv();

  const token = process.env.SCREEPS_TOKEN;
  if (!token) {
    console.error("SCREEPS_TOKEN is not set (copy .env.example to .env)");
    process.exitCode = 1;
  } else {
    const rawPort = Number(process.env.STATS_PORT || DEFAULT_PORT);
    const rawPoll = Number(process.env.STATS_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS);
    const usePtr = process.env.SCREEPS_PTR === "true";
    void startStatsServer({
      baseUrl: usePtr ? "https://screeps.com/ptr" : "https://screeps.com",
      token,
      shard: process.env.SCREEPS_SHARD || "shard3",
      port: Number.isFinite(rawPort) && rawPort > 0 ? rawPort : DEFAULT_PORT,
      pollIntervalMs: Math.max(5_000, Number.isFinite(rawPoll) ? rawPoll : DEFAULT_POLL_INTERVAL_MS),
    });
  }
}
