import type { RuntimeEnv } from "../env";
import { runLifecycleMaintenance } from "../services/lifecycle";
import { runTrafficCollection } from "../services/traffic";
import { runEntitlementReconciliation } from "../services/xui-reconcile";
import { runNodeSync } from "../services/xui-node-sync";
import { runAutoProvisionApiTokens } from "../services/node-tokens";
import { getStore } from "../storage";
import { claimScheduledTick, type ScheduledGroup } from "./schedule";

export interface ScheduledJobsResult {
  status: "ok";
  skipped?: boolean;
  intervalMinutes?: number;
  group?: ScheduledGroup;
  jobs: Record<string, unknown>;
  errors: Array<{ job: string; message: string }>;
}

/**
 * Shared Cron entry point for Cloudflare, Vercel, EdgeOne and ESA.
 *
 * The trigger fires on Cloudflare's five-minute tick and the scheduler assigns one job group per
 * tick, so the admin-configured interval (default ten minutes) stays independent of the trigger.
 * Each group stays inside the Workers Free subrequest budget instead of running every panel-heavy
 * job in the same invocation.
 *
 * The traffic/lifecycle/reconcile/node jobs keep their existing storage guards:
 * D1-only work no-ops on Blob/KV/MySQL document stores, while the HTTP endpoint still returns a
 * successful, observable result.
 */
export async function runScheduledJobs(env: RuntimeEnv): Promise<ScheduledJobsResult> {
  const tick = await claimScheduledTick(env);
  if (!tick) return { status: "ok", skipped: true, jobs: {}, errors: [] };
  if (tick.group === "idle") {
    return { status: "ok", skipped: true, intervalMinutes: tick.intervalMinutes, group: tick.group, jobs: {}, errors: [] };
  }
  const jobs: Array<[string, () => Promise<unknown>]> = tick.group === "collect"
    ? [
      ["traffic", () => runTrafficCollection(env, tick.runIndex)],
      ["nodes", () => runNodeSync(env, tick.runIndex)],
    ]
    : [
      ["lifecycle", () => runLifecycleMaintenance(env)],
      ["reconcile", () => runEntitlementReconciliation(env, tick.runIndex)],
      ["tokens", () => runAutoProvisionApiTokens(getStore(env), env, tick.runIndex)],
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
  return { status: "ok", intervalMinutes: tick.intervalMinutes, group: tick.group, jobs: results, errors };
}
