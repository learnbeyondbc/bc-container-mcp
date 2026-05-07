/**
 * Stale-While-Revalidate (SWR) cache.
 *
 * Returns cached data instantly, fetches fresh data in the background.
 * Ported from bc-docker-manager VS Code extension (src/services/swrCache.ts).
 */

export class SWRCache<T> {
  private readonly _data = new Map<string, { value: T; ts: number }>();
  private readonly _inflight = new Map<string, Promise<T>>();

  constructor(
    private readonly staleTtlMs: number = 10_000,
    private readonly onUpdate?: (key: string, value: T) => void,
  ) {}

  /** Return cached value if available; revalidate in background if stale. */
  async get(key: string, fetcher: () => Promise<T>): Promise<T> {
    const entry = this._data.get(key);
    const age = entry ? Date.now() - entry.ts : Infinity;

    // TTL jitter (+/- 10%) to spread concurrent expirations
    const jitter = this.staleTtlMs * 0.1 * (Math.random() * 2 - 1);
    const effectiveTtl = this.staleTtlMs + jitter;

    if (entry && age < effectiveTtl) return entry.value;

    if (entry) {
      this._revalidate(key, fetcher);
      return entry.value;
    }

    return this._fetchAndStore(key, fetcher);
  }

  /** Force next get() to fetch fresh data. */
  invalidate(key: string): void {
    this._data.delete(key);
  }

  /** Invalidate all entries. */
  invalidateAll(): void {
    this._data.clear();
  }

  private _revalidate(key: string, fetcher: () => Promise<T>): void {
    if (this._inflight.has(key)) return;
    const p = fetcher()
      .then((value) => {
        this._data.set(key, { value, ts: Date.now() });
        this._inflight.delete(key);
        this.onUpdate?.(key, value);
        return value;
      })
      .catch(() => {
        this._inflight.delete(key);
        const stale = this._data.get(key);
        if (stale) return stale.value;
        throw new Error(`SWRCache: revalidation failed for "${key}" with no stale data`);
      });
    this._inflight.set(key, p);
  }

  private async _fetchAndStore(key: string, fetcher: () => Promise<T>): Promise<T> {
    const existing = this._inflight.get(key);
    if (existing) return existing;
    const p = fetcher()
      .then((value) => {
        this._data.set(key, { value, ts: Date.now() });
        this._inflight.delete(key);
        return value;
      })
      .catch((err: unknown) => {
        this._inflight.delete(key);
        throw err;
      });
    this._inflight.set(key, p);
    return p;
  }
}
