import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SWRCache } from '../../src/cache/swrCache.js';

describe('SWRCache', () => {
  let cache: SWRCache<string>;

  beforeEach(() => {
    cache = new SWRCache<string>(100); // 100ms TTL for fast tests
  });

  it('should fetch and cache on first call', async () => {
    const fetcher = vi.fn().mockResolvedValue('hello');
    const result = await cache.get('key', fetcher);
    expect(result).toBe('hello');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('should return cached value on second call within TTL', async () => {
    const fetcher = vi.fn().mockResolvedValue('hello');
    await cache.get('key', fetcher);
    const result = await cache.get('key', fetcher);
    expect(result).toBe('hello');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('should return stale value and revalidate after TTL', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce('v1')
      .mockResolvedValueOnce('v2');

    await cache.get('key', fetcher);
    // Wait for TTL to expire (with jitter margin)
    await new Promise((r) => setTimeout(r, 150));

    const result = await cache.get('key', fetcher);
    // Returns stale immediately
    expect(result).toBe('v1');
    // Background revalidation started
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('should invalidate specific key', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce('v1')
      .mockResolvedValueOnce('v2');

    await cache.get('key', fetcher);
    cache.invalidate('key');

    const result = await cache.get('key', fetcher);
    expect(result).toBe('v2');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('should invalidate all keys', async () => {
    const fetcher1 = vi.fn().mockResolvedValue('a');
    const fetcher2 = vi.fn().mockResolvedValue('b');

    await cache.get('k1', fetcher1);
    await cache.get('k2', fetcher2);
    cache.invalidateAll();

    await cache.get('k1', fetcher1);
    await cache.get('k2', fetcher2);
    expect(fetcher1).toHaveBeenCalledTimes(2);
    expect(fetcher2).toHaveBeenCalledTimes(2);
  });

  it('should deduplicate concurrent cold fetches', async () => {
    let resolveIt: (v: string) => void;
    const fetcher = vi.fn().mockImplementation(
      () => new Promise<string>((r) => { resolveIt = r; }),
    );

    const p1 = cache.get('key', fetcher);
    const p2 = cache.get('key', fetcher);
    resolveIt!('result');

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe('result');
    expect(r2).toBe('result');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('should call onUpdate callback on background revalidation', async () => {
    const onUpdate = vi.fn();
    const c = new SWRCache<string>(50, onUpdate);
    const fetcher = vi.fn()
      .mockResolvedValueOnce('v1')
      .mockResolvedValueOnce('v2');

    await c.get('key', fetcher);
    await new Promise((r) => setTimeout(r, 100));
    await c.get('key', fetcher);
    // Wait for background revalidation
    await new Promise((r) => setTimeout(r, 50));

    expect(onUpdate).toHaveBeenCalledWith('key', 'v2');
  });

  it('should keep stale data when revalidation fails', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce('good')
      .mockRejectedValueOnce(new Error('network error'));

    await cache.get('key', fetcher);
    await new Promise((r) => setTimeout(r, 150));

    const result = await cache.get('key', fetcher);
    expect(result).toBe('good'); // stale data preserved
  });
});
