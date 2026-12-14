import { afterEach, describe, expect, it, vi } from "vitest";
import { TtlCache } from "./cache.js";

/** A loader whose calls resolve or reject only when the test says so. */
function controlledLoader() {
  const calls: Array<{ resolve: (v: number) => void; reject: (e: Error) => void }> = [];
  const loader = vi.fn(
    () =>
      new Promise<number>((resolve, reject) => {
        calls.push({ resolve, reject });
      }),
  );
  return { loader, calls };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("TtlCache", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("awaits only the first load and shares it between callers", async () => {
    const { loader, calls } = controlledLoader();
    const cache = new TtlCache(1000, loader);
    const a = cache.get();
    const b = cache.get();
    expect(loader).toHaveBeenCalledTimes(1);
    calls[0].resolve(1);
    expect(await a).toBe(1);
    expect(await b).toBe(1);
  });

  it("serves the stale value at once and refreshes once in the background", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { loader, calls } = controlledLoader();
    const cache = new TtlCache(1000, loader);
    const first = cache.get();
    calls[0].resolve(1);
    await first;

    vi.setSystemTime(Date.now() + 2000);
    expect(await cache.get()).toBe(1); // stale, not blocked
    expect(await cache.get()).toBe(1);
    expect(loader).toHaveBeenCalledTimes(2); // one refresh, not two

    calls[1].resolve(2);
    await flush();
    expect(await cache.get()).toBe(2);
  });

  it("keeps the last good value when a refresh fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { loader, calls } = controlledLoader();
    const cache = new TtlCache(1000, loader, 5000);
    const first = cache.get();
    calls[0].resolve(1);
    await first;

    vi.setSystemTime(Date.now() + 2000);
    expect(await cache.get()).toBe(1);
    calls[1].reject(new Error("supabase timeout"));
    await flush();

    expect(await cache.get()).toBe(1);
    expect(loader).toHaveBeenCalledTimes(2); // waits retryMs before trying again
    vi.setSystemTime(Date.now() + 6000);
    await cache.get();
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("clear() triggers a rebuild but keeps serving the current copy", async () => {
    const { loader, calls } = controlledLoader();
    const cache = new TtlCache(60_000, loader);
    const first = cache.get();
    calls[0].resolve(1);
    await first;

    cache.clear();
    expect(await cache.get()).toBe(1);
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
