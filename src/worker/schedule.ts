import type { RuntimeEnv } from "../env";
import { readSetting } from "../domain/defaults";
import { getStore } from "../storage";

/** Cloudflare cron fires this often; it is the smallest cadence the scheduler can honour. */
export const CRON_TICK_MINUTES = 5;
export const MIN_JOB_INTERVAL_MINUTES = CRON_TICK_MINUTES;
export const DEFAULT_JOB_INTERVAL_MINUTES = 10;
export const MAX_JOB_INTERVAL_MINUTES = 1440;
const LAST_TICK_KEY = "3xu:scheduler:last-tick";
const TICK_MS = CRON_TICK_MINUTES * 60_000;

/**
 * Maintenance work is split in two groups so one invocation never runs the traffic sampler, the
 * node sweep, reconciliation and the lifecycle pass together: with password logins that used to
 * exceed the Workers Free 50-subrequest limit and rewrote failure state on every tick.
 * - collect: traffic sampling, quota enforcement and node sweep
 * - maintain: lifecycle notifications and entitlement reconciliation
 */
export type ScheduledGroup = "collect" | "maintain" | "idle";

/** Clamps the configured cadence to a whole number of cron ticks. */
export function jobIntervalMinutes(value: unknown): number {
  const parsed = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : DEFAULT_JOB_INTERVAL_MINUTES;
  const bounded = Math.min(Math.max(parsed, MIN_JOB_INTERVAL_MINUTES), MAX_JOB_INTERVAL_MINUTES);
  return Math.ceil(bounded / CRON_TICK_MINUTES) * CRON_TICK_MINUTES;
}

export interface ScheduledTick {
  intervalMinutes: number;
  /** Monotonic five-minute index, used to rotate nodes without persisting a cursor. */
  runIndex: number;
  group: ScheduledGroup;
}

function alignedTick(now: number): number {
  return now - (now % TICK_MS);
}

/**
 * Decides which jobs this invocation runs.
 *
 * One group runs per five-minute tick, so the configured interval sets the number of ticks in a
 * cycle (ten minutes = collect then maintain). At the five-minute minimum the groups alternate on
 * consecutive ticks. A doubled invocation for the same tick does no work; the tick marker lives in
 * KV, so the gate costs no D1 row writes.
 */
export async function claimScheduledTick(env: RuntimeEnv, now = Date.now()): Promise<ScheduledTick | null> {
  let intervalMinutes = DEFAULT_JOB_INTERVAL_MINUTES;
  try {
    intervalMinutes = jobIntervalMinutes(await readSetting<unknown>(getStore(env), "jobIntervalMinutes", DEFAULT_JOB_INTERVAL_MINUTES));
  } catch {
    // A runtime without a usable settings store still gets the default cadence.
  }
  const tick = alignedTick(now);
  const kv = env.APP_KV;
  if (kv) {
    let lastTick = 0;
    try {
      lastTick = Number(await kv.get(LAST_TICK_KEY, "text")) || 0;
    } catch {
      lastTick = 0;
    }
    if (lastTick === tick) return null;
    try {
      await kv.put(LAST_TICK_KEY, String(tick));
    } catch (error) {
      console.error(JSON.stringify({ event: "scheduler_state_write_failed", message: error instanceof Error ? error.message : "unknown" }));
    }
  }
  const tickIndex = Math.floor(tick / TICK_MS);
  const slots = Math.max(1, Math.round(intervalMinutes / CRON_TICK_MINUTES));
  const group: ScheduledGroup = slots <= 1
    ? (tickIndex % 2 === 0 ? "collect" : "maintain")
    : tickIndex % slots === 0 ? "collect" : tickIndex % slots === 1 ? "maintain" : "idle";
  return { intervalMinutes, runIndex: tickIndex, group };
}
