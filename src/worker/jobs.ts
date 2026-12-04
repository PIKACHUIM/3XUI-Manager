import type { RuntimeEnv } from "../env";
import { runLifecycleMaintenance } from "../services/lifecycle";
import { runTrafficCollection } from "../services/traffic";
import { runEntitlementReconciliation } from "../services/xui-reconcile";
import { runNodeSync } from "../services/xui-node-sync";
import { claimScheduledTick } from "./schedule";

export interface ScheduledJobsResult {
  status: "ok";
  skipped?: boolean;
  intervalMinutes?: number;
  jobs: Record<string, unknown>;
  errors: Array<{ job: string; message: string }>;
}

/**
 * Shared Cron entry point for Cloudflare, Vercel, EdgeOne and ESA.
 *
 * The trigger fires on Cloudflare's five-minute tick; the admin-configured interval (default ten
 * minutes) is enforced by {@link claimScheduledTick} so the trigger stays the minimum cadence.
 *
 * The traffic/lifecycle/reconcile/node jobs keep their existing storage guards:
 * D1-only work no-ops on Blob/KV/MySQL document stores, while the HTTP endpoint still returns a
 * successful, observable result.
 */
export async function runScheduledJobs(env: RuntimeEnv): Promise<ScheduledJobsResult> {
  const tick = await claimScheduledTick(env);
  if (!tick) return { status: "ok", skipped: true, jobs: {}, errors: [] };
  const jobs: Array<[string, () => Promise<unknown>]> = [
    ["traffic", () => runTrafficCollection(env, tick.runIndex)],
    ["nodes", () => runNodeSync(env, tick.runIndex)],
    ["lifecycle", () => runLifecycleMaintenance(env)],
    ["reconcile", () => runEntitlementReconciliation(env)],
  ];
  const results: Record<string, unknown> = {};
  const errors: Array<{ job: string; message: string }> = [];
  await Promise.all(jobs.map(async ([name, run]) => {
    try {
      results[name] = await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown";
      errors.push({ job: name, message });
      console.error(JSON.stringify({ event: "scheduled_job_failed", job: name, message }));
    }
  }));
  return { status: "ok", intervalMinutes: tick.intervalMinutes, jobs: results, errors };
}
