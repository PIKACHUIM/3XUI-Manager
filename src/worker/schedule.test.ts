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

const TICK_MS = 5 * 60_000;
const minute = (hour: number, minuteOfHour: number, second = 15) => Date.UTC(2026, 11, 4, hour, minuteOfHour, second);
/** First tick at or after the given time whose five-minute index is divisible by the slot count. */
const alignedTo = (base: number, slots: number) => {
  const index = Math.floor(base / TICK_MS);
  return (index + ((slots - index % slots) % slots)) * TICK_MS;
};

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
  it("alternates the collect and maintain groups every ten minutes", async () => {
    const kv = new FakeKv();
    const env = envWith(kv);
    const first = await claimScheduledTick(env, minute(9, 20));
    expect(first).toMatchObject({ intervalMinutes: 10 });
    expect(first?.group).toBe(first!.runIndex % 2 === 0 ? "collect" : "maintain");

    expect(await claimScheduledTick(env, minute(9, 20, 50))).toBeNull();
    const second = await claimScheduledTick(env, minute(9, 25));
    expect(second?.group).toBe(first?.group === "collect" ? "maintain" : "collect");
    const third = await claimScheduledTick(env, minute(9, 30));
    expect(third?.group).toBe(first?.group);
  });

  it("keeps one collect and one maintain pass per fifteen-minute cycle", async () => {
    const kv = new FakeKv();
    const env = envWith(kv, 15);
    const base = alignedTo(minute(9, 20), 3);
    expect((await claimScheduledTick(env, base))?.group).toBe("collect");
    expect((await claimScheduledTick(env, base + TICK_MS))?.group).toBe("maintain");
    expect((await claimScheduledTick(env, base + 2 * TICK_MS))?.group).toBe("idle");
    expect((await claimScheduledTick(env, base + 3 * TICK_MS))?.group).toBe("collect");
  });

  it("alternates the groups at the five-minute minimum", async () => {
    const kv = new FakeKv();
    const env = envWith(kv, 5);
    const base = minute(9, 20);
    const groups = [
      (await claimScheduledTick(env, base))?.group,
      (await claimScheduledTick(env, base + TICK_MS))?.group,
      (await claimScheduledTick(env, base + 2 * TICK_MS))?.group,
    ];
    expect(groups[0]).not.toBe(groups[1]);
    expect(groups[0]).toBe(groups[2]);
  });

  it("still derives a group without a KV binding", async () => {
    const env = envWith();
    const first = await claimScheduledTick(env, minute(9, 20));
    const again = await claimScheduledTick(env, minute(9, 20, 40));
    expect(first).not.toBeNull();
    expect(again?.group).toBe(first?.group);
    expect(again?.runIndex).toBe(first?.runIndex);
  });
});
