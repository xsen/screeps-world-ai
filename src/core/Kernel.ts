import { telemetry } from "../telemetry/TelemetryLogger.ts";

/**
 * Updates an exponential-style rolling average with one new sample.
 *
 * Keeping a single number instead of a sample array makes the CPU metric free
 * to maintain: the value converges on the mean of roughly the last `windowSize`
 * samples, which is precise enough for scheduling decisions.
 */
export function computeRollingAverage(prevAvg: number, sample: number, windowSize = 20): number {
  return prevAvg + (sample - prevAvg) / windowSize;
}

/** One scheduled unit of periodic work. */
interface PeriodicJob {
  label: string;
  interval: number;
  offset: number;
  minBucket: number;
  fn: () => void;
}

/**
 * Tick scheduler for work that must not run every tick.
 *
 * Jobs are declared once at script load with their phase (`interval`/`offset`)
 * and the CPU bucket they require, then replayed each tick. A job that throws
 * is isolated so the rest of the tick still runs.
 */
export class Kernel {
  private readonly jobs: PeriodicJob[] = [];
  private avgCpu = 0;
  private readonly heapResetTick: number;

  /**
   * `initialTick` defaults to `Game.time`; it is injectable so the scheduler
   * can be driven from a unit test without a Screeps runtime.
   */
  constructor(initialTick: number = Game.time) {
    this.heapResetTick = initialTick;
  }

  /**
   * Registers a job that runs when `tick % interval === offset` and the CPU
   * bucket is at least `minBucket`.
   */
  register(label: string, interval: number, offset: number, minBucket: number, fn: () => void): void {
    this.jobs.push({ label, interval, offset, minBucket, fn });
  }

  /** Runs every job that is due on `tick` and affordable at `bucket`. */
  runPeriodic(tick: number, bucket: number): void {
    for (const job of this.jobs) {
      if (tick % job.interval !== job.offset || bucket < job.minBucket) {
        continue;
      }

      try {
        job.fn();
      } catch (err) {
        telemetry.logError("global", `kernel.${job.label}`, err);
      }
    }
  }

  /** Feeds the measured per-tick CPU cost into the rolling average. */
  recordCpu(cpuUsed: number): number {
    this.avgCpu = computeRollingAverage(this.avgCpu, cpuUsed);
    return this.avgCpu;
  }

  /**
   * Tick on which the heap was (re)initialised, i.e. when this script was loaded.
   * Heap caches may be stale before that tick is reached again after a reload.
   */
  getHeapResetTick(): number {
    return this.heapResetTick;
  }

  /** Rolling average CPU consumption per tick. */
  getAvgCpu(): number {
    return this.avgCpu;
  }
}
