/**
 * Process lifecycle manager — tracks spawned child processes for cleanup.
 *
 * Ported from bc-docker-manager VS Code extension (src/util/processManager.ts).
 * All spawns use shell:false to prevent injection.
 */

import { ChildProcess, spawn, type SpawnOptions } from 'node:child_process';

export class ProcessManager {
  private readonly _processes = new Set<ChildProcess>();

  /** Spawn a child process and track it. Array args — no shell, no injection. */
  spawn(command: string, args: readonly string[], options?: SpawnOptions): ChildProcess {
    const child = spawn(command, args as string[], {
      ...options,
      shell: false,
    });

    this._processes.add(child);
    const cleanup = () => this._processes.delete(child);
    child.on('close', cleanup);
    child.on('error', cleanup);

    return child;
  }

  /**
   * Spawn a process, collect stdout, reject on non-zero exit.
   * Combines stderr+stdout on failure for actionable error context.
   */
  exec(
    command: string,
    args: readonly string[],
    options: { timeoutMs?: number; maxBufferBytes?: number } = {},
  ): Promise<string> {
    const { timeoutMs = 30_000, maxBufferBytes = 10 * 1024 * 1024 } = options;

    return new Promise<string>((resolve, reject) => {
      const child = this.spawn(command, args);
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalSize = 0;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
        reject(new Error(`Process "${command}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        totalSize += chunk.length;
        if (totalSize > maxBufferBytes) {
          child.kill('SIGKILL');
          clearTimeout(timer);
          reject(new Error(`Process "${command}" exceeded max buffer size`));
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) return;
        if (code === 0) {
          resolve(Buffer.concat(stdoutChunks).toString('utf8'));
        } else {
          const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
          const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
          const body = [stderr, stdout].filter(Boolean).join('\n');
          reject(new Error(body ? `${body} (exit ${code})` : `Process "${command}" exited with code ${code}`));
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /** Kill all tracked processes. Call on server shutdown. */
  dispose(): void {
    for (const child of this._processes) {
      try { child.kill('SIGKILL'); } catch { /* best effort */ }
    }
    this._processes.clear();
  }
}
