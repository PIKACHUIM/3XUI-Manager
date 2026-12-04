import type { RuntimeEnv } from "../env";
import { readSetting } from "../domain/defaults";
import { getStore } from "../storage";

/** Cloudflare cron fires this often; it is the smallest cadence the scheduler can honour. */
export const CRON_TICK_MINUTES = 5;
export const MIN_JOB_INTERVAL_MINUTES = CRON_TICK_MINUTES;
export const DEFAULT_JOB_INTERVAL_MINUTES = 10;
export const MAX_JOB_INTERVAL_MINUTES = 1440;
const LAST_RUN_KEY = "3xu:scheduler:last-run";

/** Clamps the configured cadence to a whole number of cron ticks. */
export function jobIntervalMinutes(value: unknown): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : DEFAULT_JOB_INTERVAL_MINUTES;
  const bounded = Math.min(Math.max(parsed, MIN_JOB_INTERVAL_MINUTES), MAX_JOB_INTERVAL_MINUTES);
  return Math.ceil(bounded / CRON_TICK_MINUTES) * CRON_TICK_MINUTES;
}

export interface ScheduledTick {
  intervalMinutes: number;
  /** Monotonic run number, used to rotate nodes without persisting a cursor. */
  runIndex: number;
}

function alignedTick(now: number): number {
  const tickMs = CRON_TICK_MINUTES * 60_000;
  return now - (now % tickMs);
}

/**
 * Decides whether this invocation should run the maintenance jobs.
 *
 * The Cloudflare trigger fires every five minutes, so the configured interval is enforced here
 * rather than in the trigger. The last run is kept in KV so the gate costs no D1 row writes and a
 * delayed or extra invocation cannot run the jobs twice; without a KV binding the tick timestamp is
 * checked against the interval instead, which is stable for a five-minute trigger.
 */
export async function claimScheduledTick(env: RuntimeEnv, now = Date.now()): Promise<ScheduledTick | null> {
  let intervalMinutes = DEFAULT_JOB_INTERVAL_MINUTES;
  try {
    intervalMinutes = jobIntervalMinutes(await readSetting<unknown>(getStore(env), "jobIntervalMinutes", DEFAULT_JOB_INTERVAL_MINUTES));
  } catch {
    // A runtime without a usable settings store still gets the default cadence.
  }
  const tick = alignedTick(now);
  const intervalMs = intervalMinutes * 60_000;
  const kv = env.APP_KV;
  if (kv) {
    let lastRun = 0;
    try {
      lastRun = Number(await kv.get(LAST_RUN_KEY, "text")) || 0;
    } catch {
      lastRun = 0;
    }
    if (lastRun > 0 && tick - lastRun < intervalMs) return null;
    try {
      await kv.put(LAST_RUN_KEY, String(tick));
    } catch (error) {
      console.error(JSON.stringify({ event: "scheduler_state_write_failed", message: error instanceof Error ? error.message : "unknown" }));
    }
  } else if (tick % intervalMs !== 0) {
    return null;
  }
  return { intervalMinutes, runIndex: Math.floor(tick / intervalMs) };
}
