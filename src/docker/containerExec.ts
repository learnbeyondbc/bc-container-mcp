/**
 * PowerShell execution inside BC containers.
 *
 * Ported from bc-docker-manager VS Code extension (src/docker/bcContainerService.ts).
 *
 * CRITICAL: Uses Windows PowerShell 5.x (`powershell`) for in-container exec,
 * NOT `pwsh` (PS7). BC 29 ships a .NET 10 management DLL that crashes pwsh
 * with exit 255. PS5 loads the pure-PowerShell .psm1 path which works across
 * all BC versions.
 *
 * The NAV_MODULE_IMPORT bootstrap sequence:
 * 1. Sources C:\Run\ServiceSettings.ps1 for $ServerInstance and $serviceTierFolder
 * 2. Finds and imports the .psm1 directly (avoids NavAdminTool.ps1 dot-source bug)
 */

import { ProcessManager } from '../process/processManager.js';
import { withRetry, isTransientDockerError } from '../process/retry.js';
import { AppError, ErrorCode } from '../errors.js';
import type { Logger } from '../logger.js';

// ─── Constants ──────────────────────────────────────────────────────────────

const EXEC_TIMEOUT_MS = 120_000;

/**
 * Bootstrap the NAV/BC management module inside the container.
 *
 * Sources ServiceSettings.ps1 so $ServerInstance and $serviceTierFolder are
 * available, then imports the pure-PowerShell .psm1 directly. This avoids
 * the NavAdminTool.ps1 stub which in BC 29 dot-sources Admin\NavAdminTool.ps1
 * with an inherited $PSScriptRoot, causing the .NET 10 management DLL to load
 * and crash the host pwsh process (exit 255, zero output).
 */
const NAV_MODULE_IMPORT =
  ". 'C:\\Run\\ServiceSettings.ps1' *>&1 | Out-Null; " +
  "$_psm1 = (Get-ChildItem 'C:\\Program Files\\Microsoft Dynamics*\\*\\Service\\Microsoft.Dynamics.Nav.Management.psm1' " +
  '-ErrorAction SilentlyContinue | Select-Object -First 1).FullName; ' +
  'if ($_psm1) { Import-Module $_psm1 -DisableNameChecking -ErrorAction SilentlyContinue }; ';

// ─── Service ────────────────────────────────────────────────────────────────

export class ContainerExec {
  constructor(
    private readonly pm: ProcessManager,
    private readonly logger: Logger,
  ) {}

  /**
   * Run a PowerShell utility command inside a container (no NAV module).
   * Uses Windows PowerShell 5.x — NOT pwsh.
   */
  async exec(containerName: string, psCommand: string, timeoutMs = EXEC_TIMEOUT_MS): Promise<string> {
    try {
      return await withRetry(
        () => this.pm.exec(
          'docker',
          ['exec', containerName, 'powershell', '-NoProfile', '-Command', psCommand],
          { timeoutMs, maxBufferBytes: 10 * 1024 * 1024 },
        ),
        { maxAttempts: 2, retryable: isTransientDockerError },
      );
    } catch (err) {
      throw ContainerExec._wrapError(err, containerName);
    }
  }

  /**
   * Run a NAV/BC PowerShell cmdlet inside a container (imports management module).
   * Always uses Windows PowerShell 5.x. Pre-checks container is running.
   */
  async execNav(containerName: string, psCommand: string, timeoutMs = EXEC_TIMEOUT_MS): Promise<string> {
    await this.assertRunning(containerName);
    try {
      return await withRetry(
        () => this.pm.exec(
          'docker',
          ['exec', containerName, 'powershell', '-NoProfile', '-Command', NAV_MODULE_IMPORT + psCommand],
          { timeoutMs, maxBufferBytes: 10 * 1024 * 1024 },
        ),
        { maxAttempts: 2, retryable: isTransientDockerError },
      );
    } catch (err) {
      throw ContainerExec._wrapError(err, containerName);
    }
  }

  /**
   * Verify container is running before attempting NAV admin exec.
   * Uses `docker inspect` — Hyper-V containers with transient exit-255
   * still get a clear "not running" message.
   */
  async assertRunning(containerName: string): Promise<void> {
    const state = await this.pm.exec(
      'docker',
      ['inspect', '--format', '{{.State.Running}}', containerName],
      { timeoutMs: 5_000 },
    ).catch(() => 'false');

    if (state.trim() !== 'true') {
      throw new AppError(
        ErrorCode.CONTAINER_NOT_RUNNING,
        `Container "${containerName}" is not running. Start it and try again.`,
      );
    }
  }

  /**
   * Detect the BC server instance name inside a container.
   * Falls back to "BC" (default for all modern BC containers).
   */
  async getServerInstance(containerName: string): Promise<string> {
    try {
      const raw = await this.exec(
        containerName,
        ". 'C:\\Run\\ServiceSettings.ps1' *>&1 | Out-Null; $ServerInstance",
        15_000,
      );
      const instance = raw.trim();
      return instance || 'BC';
    } catch {
      return 'BC';
    }
  }

  /**
   * Get container info: server instance name and database name.
   */
  async getContainerInfo(containerName: string): Promise<{ serverInstance: string; dbName: string }> {
    const raw = await this.exec(
      containerName,
      ". 'C:\\Run\\ServiceSettings.ps1' *>&1 | Out-Null; " +
      "@{ si = $ServerInstance; db = $DatabaseName } | ConvertTo-Json",
      15_000,
    );
    try {
      const info = JSON.parse(raw);
      return {
        serverInstance: info.si || 'BC',
        dbName: info.db || 'CRONUS',
      };
    } catch {
      return { serverInstance: 'BC', dbName: 'CRONUS' };
    }
  }

  // ── Error helpers ─────────────────────────────────────────────────────────

  /**
   * Strip ANSI escape sequences and extract the structured PS error value.
   * PS writes errors on lines like "     | Error text here".
   */
  static cleanPsError(raw: string): string {
    // eslint-disable-next-line no-control-regex
    const clean = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
    if (!clean) return '';

    const lines = clean.split(/\r?\n/);
    // PS error value line: "     | Your message." (skip tilde underlines)
    const valueLine = lines.find((l) => /^\s*\|\s+[^~\s]/.test(l));
    if (valueLine) {
      const msg = valueLine.replace(/^\s*\|\s+/, '').trim();
      const cmdlet = lines[0].split(/\s*:\s*/)[0].trim();
      return cmdlet ? `${cmdlet}: ${msg}` : msg;
    }

    return lines.find((l) => l.trim())?.trim() ?? clean;
  }

  /** Escape single quotes for PS single-quoted strings. */
  static escapePsPath(p: string): string {
    return p.replace(/'/g, "''");
  }

  private static _wrapError(err: unknown, containerName: string): Error {
    if (!(err instanceof Error)) return new Error(String(err));
    if (/no such container/i.test(err.message)) {
      return new AppError(ErrorCode.CONTAINER_NOT_FOUND, `Container "${containerName}" does not exist.`);
    }
    return new AppError(ErrorCode.COMMAND_FAILED, ContainerExec.cleanPsError(err.message) || err.message);
  }
}
