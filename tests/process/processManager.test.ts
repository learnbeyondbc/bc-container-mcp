import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ProcessManager } from '../../src/process/processManager.js';

describe('ProcessManager', () => {
  let pm: ProcessManager;

  beforeEach(() => { pm = new ProcessManager(); });
  afterEach(() => { pm.dispose(); });

  describe('exec', () => {
    it('should resolve with stdout on success', async () => {
      const result = await pm.exec('node', ['-e', 'console.log("hello")'], { timeoutMs: 5_000 });
      expect(result).toContain('hello');
    });

    it('should reject on non-zero exit code', async () => {
      await expect(
        pm.exec('node', ['-e', 'process.exit(1)'], { timeoutMs: 5_000 }),
      ).rejects.toThrow(/exited with code 1/);
    });

    it('should reject on timeout', async () => {
      await expect(
        pm.exec('node', ['-e', 'setTimeout(()=>{},60000)'], { timeoutMs: 500 }),
      ).rejects.toThrow(/timed out/);
    });

    it('should include stderr in error messages', async () => {
      await expect(
        pm.exec('node', ['-e', 'process.stderr.write("oops"); process.exit(1)'], { timeoutMs: 5_000 }),
      ).rejects.toThrow(/oops/);
    });

    it('should reject when max buffer exceeded', async () => {
      await expect(
        pm.exec('node', ['-e', 'process.stdout.write("x".repeat(1000))'], { timeoutMs: 5_000, maxBufferBytes: 100 }),
      ).rejects.toThrow(/exceeded max buffer/);
    });

    it('should reject when command not found', async () => {
      await expect(
        pm.exec('nonexistent_binary_xyz', [], { timeoutMs: 2_000 }),
      ).rejects.toThrow();
    });
  });

  describe('spawn', () => {
    it('should track spawned processes', () => {
      const child = pm.spawn('node', ['-e', 'setTimeout(()=>{},60000)']);
      expect(child.pid).toBeDefined();
      // dispose should kill it
      pm.dispose();
    });
  });

  describe('dispose', () => {
    it('should kill all tracked processes', async () => {
      const child1 = pm.spawn('node', ['-e', 'setTimeout(()=>{},60000)']);
      const child2 = pm.spawn('node', ['-e', 'setTimeout(()=>{},60000)']);
      expect(child1.killed).toBe(false);
      expect(child2.killed).toBe(false);

      pm.dispose();

      // Wait a tick for kill to propagate
      await new Promise((r) => setTimeout(r, 100));
      expect(child1.killed).toBe(true);
      expect(child2.killed).toBe(true);
    });

    it('should be idempotent', () => {
      pm.dispose();
      pm.dispose(); // should not throw
    });
  });
});
