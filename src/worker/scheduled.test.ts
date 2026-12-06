import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEnv } from "../env";

const harness = vi.hoisted(() => ({
  traffic: null as unknown,
  nodes: null as unknown,
  lifecycle: null as unknown,
  reconcile: null as unknown,
  tokens: null as unknown,
  tick: null as null | { intervalMinutes: number; runIndex: number; group: string },
}));

vi.mock("../services/traffic", () => ({ runTrafficCollection: () => (harness.traffic as () => Promise<unknown>)() }));
vi.mock("../services/xui-node-sync", () => ({ runNodeSync: () => (harness.nodes as () => Promise<unknown>)() }));
vi.mock("../services/lifecycle", () => ({ runLifecycleMaintenance: () => (harness.lifecycle as () => Promise<unknown>)() }));
vi.mock("../services/xui-reconcile", () => ({ runEntitlementReconciliation: () => (harness.reconcile as () => Promise<unknown>)() }));
vi.mock("../services/node-tokens", () => ({ runAutoProvisionApiTokens: () => (harness.tokens as () => Promise<unknown>)() }));
vi.mock("./schedule", () => ({ claimScheduledTick: async () => harness.tick }));

const { default: worker } = await import("./index");

function run() {
  const waits: Array<Promise<unknown>> = [];
  worker.scheduled({} as ScheduledController, { APP_KV: {} } as unknown as RuntimeEnv, {
    waitUntil: (promise: Promise<unknown>) => waits.push(promise),
  } as unknown as ExecutionContext);
  return Promise.all(waits);
}

describe("scheduled handler", () => {
  beforeEach(() => {
    harness.tick = { intervalMinutes: 10, runIndex: 1, group: "collect" };
    harness.traffic = vi.fn(async () => undefined);
    harness.nodes = vi.fn(async () => undefined);
    harness.lifecycle = vi.fn(async () => undefined);
    harness.reconcile = vi.fn(async () => undefined);
    harness.tokens = vi.fn(async () => undefined);
  });

  it("runs only the collect group, and keeps going when one job fails", async () => {
    const calls: string[] = [];
    harness.traffic = vi.fn(async () => { calls.push("traffic"); throw new Error("panel offline"); });
    harness.nodes = vi.fn(async () => { calls.push("nodes"); });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let logCalls: unknown[][] = [];
    try {
      await run();
      logCalls = [...logged.mock.calls];
    } finally {
      logged.mockRestore();
    }

    expect(calls.sort()).toEqual(["nodes", "traffic"]);
    expect(harness.lifecycle).not.toHaveBeenCalled();
    expect(harness.reconcile).not.toHaveBeenCalled();
    expect(harness.tokens).not.toHaveBeenCalled();
    expect(logCalls).toHaveLength(1);
    expect(String(logCalls[0]?.[0])).toContain("scheduled_job_failed");
  });

  it("runs only the maintain group on its tick", async () => {
    harness.tick = { intervalMinutes: 10, runIndex: 2, group: "maintain" };
    await run();

    expect(harness.traffic).not.toHaveBeenCalled();
    expect(harness.nodes).not.toHaveBeenCalled();
    expect(harness.lifecycle).toHaveBeenCalledTimes(1);
    expect(harness.reconcile).toHaveBeenCalledTimes(1);
    expect(harness.tokens).toHaveBeenCalledTimes(1);
  });

  it("does nothing on an idle tick", async () => {
    harness.tick = { intervalMinutes: 15, runIndex: 3, group: "idle" };
    await run();

    expect(harness.traffic).not.toHaveBeenCalled();
    expect(harness.nodes).not.toHaveBeenCalled();
    expect(harness.lifecycle).not.toHaveBeenCalled();
    expect(harness.reconcile).not.toHaveBeenCalled();
    expect(harness.tokens).not.toHaveBeenCalled();
  });

  it("does nothing when another invocation claimed the tick", async () => {
    harness.tick = null;
    await run();

    expect(harness.traffic).not.toHaveBeenCalled();
    expect(harness.lifecycle).not.toHaveBeenCalled();
  });
});
