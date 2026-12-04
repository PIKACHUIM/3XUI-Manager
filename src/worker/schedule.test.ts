import { describe, expect, it } from "vitest";
import type { RuntimeEnv } from "../env";
import { claimScheduledTick, jobIntervalMinutes } from "./schedule";

class FakeKv {
  readonly entries = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.entries.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.entries.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async list(): Promise<{ keys: Array<{ name: string }>; list_complete: boolean }> {
    return { keys: [...this.entries.keys()].map((name) => ({ name })), list_complete: true };
  }
}

function envWith(kv?: FakeKv, intervalMinutes?: number): RuntimeEnv {
  if (kv && intervalMinutes !== undefined) {
    kv.entries.set(
      "3xu:record:settings:jobIntervalMinutes",
      JSON.stringify({ key: "jobIntervalMinutes", value: intervalMinutes, updatedAt: new Date(0).toISOString() }),
    );
  }
  return { APP_KV: kv } as unknown as RuntimeEnv;
}

const tick = (hour: number, minute: number, second = 15) => Date.UTC(2026, 11, 4, hour, minute, second);

describe("jobIntervalMinutes", () => {
  it("defaults to ten minutes and clamps to the five-minute tick", () => {
    expect(jobIntervalMinutes(undefined)).toBe(10);
    expect(jobIntervalMinutes("15")).toBe(10);
    expect(jobIntervalMinutes(1)).toBe(5);
    expect(jobIntervalMinutes(7)).toBe(10);
    expect(jobIntervalMinutes(12)).toBe(15);
    expect(jobIntervalMinutes(5000)).toBe(1440);
  });
});

describe("claimScheduledTick", () => {
  it("runs once per configured interval and skips the ticks in between", async () => {
    const kv = new FakeKv();
    const env = envWith(kv);
    expect(await claimScheduledTick(env, tick(9, 20))).toMatchObject({ intervalMinutes: 10 });
    expect(await claimScheduledTick(env, tick(9, 20, 50))).toBeNull();
    expect(await claimScheduledTick(env, tick(9, 25))).toBeNull();
    expect(await claimScheduledTick(env, tick(9, 30))).toMatchObject({ intervalMinutes: 10 });
  });

  it("honours a configured interval and rounds it up to the next tick", async () => {
    const kv = new FakeKv();
    const env = envWith(kv, 12);
    expect(await claimScheduledTick(env, tick(9, 20))).toMatchObject({ intervalMinutes: 15 });
    expect(await claimScheduledTick(env, tick(9, 30))).toBeNull();
    expect(await claimScheduledTick(env, tick(9, 35))).toMatchObject({ intervalMinutes: 15 });
  });

  it("falls back to the tick alignment when no KV binding exists", async () => {
    const env = envWith();
    expect(await claimScheduledTick(env, tick(9, 20))).not.toBeNull();
    expect(await claimScheduledTick(env, tick(9, 25))).toBeNull();
    expect(await claimScheduledTick(env, tick(9, 30))).not.toBeNull();
  });
});
