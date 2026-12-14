/**
 * A tiny single-value cache with TTL, stale-while-revalidate and in-flight
 * de-duplication.
 *
 * The catalog is expensive to build (~19k rows from Supabase, 10+ seconds
 * cold), so it is built once and reused. Only the very FIRST load is awaited.
 * After that, an expired value is still returned at once while a single
 * background refresh replaces it; requests never wait for a rebuild, and a
 * refresh that fails keeps serving the last good copy instead of failing
 * every request behind it.
 */
export class TtlCache<T> {
  private value: T | null = null;
  private expiresAt = 0;
  private inflight: Promise<T> | null = null;

  constructor(
    private readonly ttlMs: number,
    private readonly loader: () => Promise<T>,
    /** After a failed background refresh, wait this long before retrying. */
    private readonly retryMs = 60_000,
  ) {}

  /** Return the cached value; refresh it in the background once stale. */
  async get(): Promise<T> {
    if (this.value === null) return this.load();
    if (Date.now() >= this.expiresAt && !this.inflight) {
      this.load().catch((err: unknown) => {
        // Keep the last good value; try again a little later.
        this.expiresAt = Date.now() + this.retryMs;
        console.warn(
          `[cache] background refresh failed, serving the previous copy: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }
    return this.value;
  }

  private load(): Promise<T> {
    if (this.inflight) return this.inflight;
    this.inflight = this.loader()
      .then((result) => {
        this.value = result;
        this.expiresAt = Date.now() + this.ttlMs;
        return result;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  /**
   * Mark the value stale so the next `get()` starts a rebuild. The current
   * copy keeps being served until the rebuild lands.
   */
  clear(): void {
    this.expiresAt = 0;
  }
}
