import { describe, it, expect, vi } from 'vitest';
import { withRetry, isTransientDockerError } from '../../src/process/retry.js';

describe('withRetry', () => {
  it('should return on first success', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    const result = await withRetry(fn, { maxAttempts: 3 });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('should retry on transient error then succeed', async () => {
    const fn = vi.fn()
      .mockRejectedValueOnce(new Error('socket error'))
      .mockResolvedValue('ok');

    const result = await withRetry(fn, { maxAttempts: 3, baseDelayMs: 10 });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('should throw after maxAttempts', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('always fails'));
    await expect(
      withRetry(fn, { maxAttempts: 3, baseDelayMs: 10 }),
    ).rejects.toThrow('always fails');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('should not retry when retryable returns false', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('permanent'));
    await expect(
      withRetry(fn, { maxAttempts: 3, retryable: () => false }),
    ).rejects.toThrow('permanent');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('should respect custom retryable predicate', async () => {
    const fn = vi.fn()
      .mockRejectedValueOnce(new Error('retry-me'))
      .mockRejectedValueOnce(new Error('stop-here'));

    await expect(
      withRetry(fn, {
        maxAttempts: 5,
        baseDelayMs: 10,
        retryable: (err) => (err as Error).message === 'retry-me',
      }),
    ).rejects.toThrow('stop-here');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('should default to 3 maxAttempts', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('fail'));
    await expect(withRetry(fn, { baseDelayMs: 10 })).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(3);
  });
});

describe('isTransientDockerError', () => {
  it.each([
    'socket temporarily unavailable',
    'connection refused',
    'context deadline exceeded',
    'i/o timeout',
    'resource temporarily unavailable',
  ])('should return true for "%s"', (msg) => {
    expect(isTransientDockerError(new Error(msg))).toBe(true);
  });

  it.each([
    'econnreset',
    'ECONNRESET',
    'read ETIMEDOUT',
    'connect ETIMEDOUT 10.0.0.1:2376',
  ])('should return true for "%s"', (msg) => {
    expect(isTransientDockerError(new Error(msg))).toBe(true);
  });

  it('should return false for permanent errors', () => {
    expect(isTransientDockerError(new Error('container not found'))).toBe(false);
  });

  it('should return false for non-Error values', () => {
    expect(isTransientDockerError('string error')).toBe(false);
    expect(isTransientDockerError(null)).toBe(false);
    expect(isTransientDockerError(42)).toBe(false);
  });
});
