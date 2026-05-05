/**
 * Generic Docker CLI wrapper -- no PowerShell modules, just `docker` commands.
 *
 * Ported from bc-docker-manager VS Code extension (src/docker/dockerService.ts).
 * Stripped of VS Code dependencies; uses ProcessManager for lifecycle tracking.
 */

import { ProcessManager } from '../process/processManager.js';
import { withRetry, isTransientDockerError } from '../process/retry.js';
import { SWRCache } from '../cache/swrCache.js';
import { AppError, ErrorCode } from '../errors.js';
import type { Logger } from '../logger.js';

// ─── Interfaces ─────────────────────────────────────────────────────────────

export interface DockerContainer {
  id: string;
  names: string;
  image: string;
  status: string;
  state: string;
  ports: string;
  createdAt: string;
  labels: Record<string, string>;
}

export interface DockerImage {
  repository: string;
  tag: string;
  id: string;
  size: string;
  createdAt: string;
}

export interface BcContainerMeta {
  version: string;
  country: string;
  platform: string;
  maintainer: string;
}

/**
 * Structured readiness result. Returns actionable diagnostics instead of bare booleans.
 * Enables callers to branch on specific failure codes.
 */
export type DockerReadiness =
  | { ok: true }
  | { ok: false; code: ErrorCode; message: string };

// ─── Service ────────────────────────────────────────────────────────────────

export class DockerCli {
  private readonly _containerCache: SWRCache<DockerContainer[]>;
  private readonly _imageCache: SWRCache<DockerImage[]>;
  private readonly _pm: ProcessManager;

  constructor(
    private readonly dockerPath: string,
    pm: ProcessManager,
    private readonly logger: Logger,
  ) {
    this._pm = pm;
    this._containerCache = new SWRCache<DockerContainer[]>(10_000);
    this._imageCache = new SWRCache<DockerImage[]>(10_000);
  }

  // ── Shell helper ──────────────────────────────────────────────────────────

  /** Run docker command, return stdout. */
  async run(args: string[], timeoutMs = 30_000): Promise<string> {
    return this._pm.exec(this.dockerPath, args, { timeoutMs });
  }

  // ── Health checks ─────────────────────────────────────────────────────────

  async isInstalled(): Promise<boolean> {
    try { await this.run(['--version']); return true; }
    catch { return false; }
  }

  async isRunning(): Promise<boolean> {
    try { await this.run(['info'], 10_000); return true; }
    catch { return false; }
  }

  /**
   * Rich Docker API status check. Distinguishes between not installed, not running,
   * access denied, and timeout conditions instead of a bare boolean.
   */
  async getApiStatus(): Promise<
    | { accessible: true }
    | { accessible: false; reason: 'not-installed' | 'not-running' | 'access-denied' | 'timeout' | 'unknown'; message: string }
  > {
    try {
      await this.run(['info'], 10_000);
      return { accessible: true };
    } catch (err) {
      const reason = DockerCli.classifyDockerError(err);
      const msg = err instanceof Error ? err.message : String(err);
      return { accessible: false, reason, message: msg };
    }
  }

  /**
   * Classify a Docker CLI error into a diagnostic reason.
   * Centralizes error message pattern matching for reuse across checkReadiness, doctor, etc.
   */
  static classifyDockerError(err: unknown): 'not-installed' | 'not-running' | 'access-denied' | 'timeout' | 'unknown' {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes('not recognized') || msg.includes('not found') || msg.includes('enoent')) {
      return 'not-installed';
    }
    if (msg.includes('access is denied') || msg.includes('access denied') || msg.includes('permission denied') ||
        msg.includes('open //./pipe/docker_engine') || msg.includes('connect: access')) {
      return 'access-denied';
    }
    if (msg.includes('timed out') || msg.includes('timeout')) {
      return 'timeout';
    }
    // Generic "cannot connect" or daemon not running
    if (msg.includes('cannot connect') || msg.includes('not running') || msg.includes('error during connect') ||
        msg.includes('the system cannot find the file specified')) {
      return 'not-running';
    }
    return 'unknown';
  }

  async isWindowsContainerMode(): Promise<boolean> {
    try {
      const raw = await this.run(['info', '--format', '{{.OSType}}'], 10_000);
      return raw.trim().toLowerCase() === 'windows';
    } catch { return false; }
  }

  /**
   * Comprehensive pre-flight readiness check for BC container operations.
   *
   * Returns structured diagnostics: either { ok: true } or { ok: false, code, message }
   * with an actionable error code and human-readable instructions.
   *
   * Uses a single `docker info` call to check daemon running + OS type simultaneously,
   * minimizing subprocess overhead. Falls back to separate calls only if format parsing fails.
   */
  async checkReadiness(): Promise<DockerReadiness> {
    // Single call: proves daemon is running AND gets OS type
    try {
      const raw = await this.run(['info', '--format', '{{.OSType}}'], 10_000);
      const osType = raw.trim().toLowerCase();
      if (osType !== 'windows') {
        // On bare Docker Engine without daemon.json, OSType may incorrectly report 'linux'
        // even when Windows Containers feature is enabled. Provide actionable guidance.
        const isStandaloneEngine = await this.isStandaloneDockerEngine();
        const daemonJsonMissing = !(await this.hasDaemonJson());
        if (process.platform === 'win32' && isStandaloneEngine && daemonJsonMissing) {
          return {
            ok: false,
            code: ErrorCode.DOCKER_NOT_WINDOWS_MODE,
            message:
              'Docker reports Linux container mode but this appears to be standalone Docker Engine on Windows ' +
              'without a daemon.json configuration. ' +
              'Create C:\\ProgramData\\docker\\config\\daemon.json with: {"hosts":["npipe://"]} ' +
              'then restart Docker (net stop docker && net start docker). ' +
              'Or call setup_environment with fix=true to auto-fix this.',
          };
        }
        return {
          ok: false,
          code: ErrorCode.DOCKER_NOT_WINDOWS_MODE,
          message:
            'Docker is running in Linux container mode. BC containers require Windows mode. ' +
            'If using Docker Desktop, right-click the tray icon and select "Switch to Windows containers". ' +
            'If using standalone Docker Engine, ensure daemon.json is configured for Windows containers.',
        };
      }
      return { ok: true };
    } catch (err) {
      const reason = DockerCli.classifyDockerError(err);
      switch (reason) {
        case 'not-installed':
          return {
            ok: false,
            code: ErrorCode.DOCKER_UNAVAILABLE,
            message:
              'Docker CLI (docker.exe) is not installed or not in PATH. ' +
              'Install Docker Engine (standalone) or Docker Desktop, then add it to your system PATH.',
          };
        case 'access-denied':
          return {
            ok: false,
            code: ErrorCode.DOCKER_NOT_ACCESSIBLE,
            message:
              'Docker API is not accessible (permission denied). ' +
              'The Docker service appears to be running but this process cannot connect to the pipe. ' +
              'Run as Administrator, or create the docker-users group and add your user:\n' +
              '  net localgroup docker-users /add\n' +
              '  net localgroup docker-users "%USERDOMAIN%\\%USERNAME%" /add\n' +
              '  net stop docker && net start docker\n' +
              'Then sign out and back in for group membership to take effect.',
          };
        default:
          return {
            ok: false,
            code: ErrorCode.DOCKER_UNAVAILABLE,
            message:
              'Docker daemon is not running. Call start_docker_engine to start the Windows service, ' +
              'or run: net start docker',
          };
      }
    }
  }

  /**
   * Check if this is standalone Docker Engine (not Docker Desktop).
   * Standalone uses the "docker" service; Docker Desktop uses "com.docker.service".
   */
  private async isStandaloneDockerEngine(): Promise<boolean> {
    try {
      const result = await this._pm.exec('sc', ['query', 'docker'], { timeoutMs: 5_000 });
      // If "docker" service exists AND "com.docker.service" does NOT, it's standalone
      const hasDesktop = await this._pm.exec('sc', ['query', 'com.docker.service'], { timeoutMs: 5_000 })
        .then(() => true).catch(() => false);
      return result.includes('RUNNING') && !hasDesktop;
    } catch { return false; }
  }

  /**
   * Check if daemon.json exists at the standard Docker Engine config location.
   */
  private async hasDaemonJson(): Promise<boolean> {
    try {
      await this._pm.exec('cmd', ['/c', 'if exist "C:\\ProgramData\\docker\\config\\daemon.json" (echo 1) else (echo 0)'], { timeoutMs: 3_000 });
      const out = await this._pm.exec('cmd', ['/c', 'type "C:\\ProgramData\\docker\\config\\daemon.json"'], { timeoutMs: 3_000 });
      return out.trim().length > 0;
    } catch { return false; }
  }

  /**
   * Attempt to start the Docker Engine Windows service.
   *
   * Mirrors bc-docker-manager: tries "docker" service first (standalone Docker Engine),
   * then "com.docker.service" (Docker Desktop daemon). Polls until running or timeout.
   *
   * @param timeoutMs - How long to wait for the daemon to come up (default 60s)
   * @returns true if Docker is running after the attempt, false otherwise
   */
  async startDockerEngineService(timeoutMs = 60_000): Promise<boolean> {
    const serviceNames = ['docker', 'com.docker.service'];
    for (const svc of serviceNames) {
      try {
        await this._pm.exec('net', ['start', svc], { timeoutMs: 15_000 });
        this.logger.info({ service: svc }, 'Docker service start command issued');
        break; // one start attempt is enough
      } catch {
        // Service not found or already running — continue to next
      }
    }

    // Poll until daemon responds or timeout
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.isRunning()) return true;
      await new Promise((r) => setTimeout(r, 2_000));
    }
    return false;
  }

  // ── Image operations ──────────────────────────────────────────────────────

  /**
   * Check if an image exists in the local Docker image store.
   * Uses `docker image inspect` which is fast and offline.
   * Returns true if image is cached locally, false otherwise.
   */
  async hasImage(ref: string): Promise<boolean> {
    try {
      await this.run(['image', 'inspect', ref], 10_000);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Pull an image with retry logic for transient network failures.
   *
   * Retries only on genuinely transient errors (connection reset, socket failure).
   * Does NOT retry on timeouts since a second attempt will timeout the same way.
   * Throws AppError with IMAGE_PULL_TIMEOUT or IMAGE_PULL_FAILED codes.
   *
   * @param ref - Image reference (e.g., "mcr.microsoft.com/businesscentral:ltsc2022")
   * @param timeoutMs - Per-attempt timeout (default 900s for large Windows images)
   * @param maxAttempts - Total attempts including first (default 2)
   */
  async pullImageWithRetry(ref: string, timeoutMs = 900_000, maxAttempts = 2): Promise<void> {
    this.logger.info({ image: ref, timeoutMs, maxAttempts }, 'Pulling image');

    try {
      await withRetry(
        async () => {
          await this.run(['pull', ref], timeoutMs);
        },
        {
          maxAttempts,
          baseDelayMs: 5_000,
          maxDelayMs: 30_000,
          retryable: (err) => {
            if (!(err instanceof Error)) return false;
            const msg = err.message.toLowerCase();
            // Do NOT retry on timeouts: the second attempt will timeout too
            if (msg.includes('timed out')) return false;
            // Retry only on genuinely transient network issues
            const transient = isTransientDockerError(err);
            if (transient) {
              this.logger.warn({ image: ref, error: msg }, 'Transient pull failure, will retry');
            }
            return transient;
          },
        },
      );
      this.invalidateImages();
      this.logger.info({ image: ref }, 'Image pull complete');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isTimeout = message.toLowerCase().includes('timed out');

      if (isTimeout) {
        throw new AppError(
          ErrorCode.IMAGE_PULL_TIMEOUT,
          `Image pull timed out after ${Math.round(timeoutMs / 1000)}s for "${ref}". The image may be very large or your network is slow. Increase IMAGE_PULL_TIMEOUT or pull manually with: docker pull ${ref}`,
          false, // not retryable: timeout will repeat
          err,
        );
      }

      throw new AppError(
        ErrorCode.IMAGE_PULL_FAILED,
        `Failed to pull image "${ref}": ${message}. Check network connectivity, Docker Hub/MCR accessibility, and that the image reference is correct.`,
        isTransientDockerError(err instanceof Error ? err : new Error(message)),
        err,
      );
    }
  }

  // ── Containers ────────────────────────────────────────────────────────────

  /** List all containers (running + stopped). SWR-cached. */
  async getContainers(): Promise<DockerContainer[]> {
    return this._containerCache.get('all', () => this._fetchContainers());
  }

  private async _fetchContainers(): Promise<DockerContainer[]> {
    const raw = await withRetry(
      () => this.run(['ps', '-a', '--no-trunc', '--format', '{{json .}}']),
      { retryable: isTransientDockerError },
    );
    const containers = this._parseContainerLines(raw);
    if (containers.length > 0) await this._enrichWithLabels(containers);
    return containers;
  }

  /**
   * List only BC containers. Detection: label `nav`, label `maintainer=Dynamics SMB`,
   * or image name heuristic (contains "businesscentral" or delimited "bc").
   */
  async getBcContainers(): Promise<DockerContainer[]> {
    const all = await this.getContainers();
    return all.filter(
      (c) =>
        'nav' in c.labels ||
        c.labels['maintainer'] === 'Dynamics SMB' ||
        DockerCli._looksLikeBcImage(c.image),
    );
  }

  async startContainer(name: string): Promise<void> {
    await this.run(['start', name]);
    this.invalidateContainers();
  }

  async stopContainer(name: string): Promise<void> {
    await this.run(['stop', name]);
    this.invalidateContainers();
  }

  async restartContainer(name: string): Promise<void> {
    await this.run(['restart', name], 120_000);
    this.invalidateContainers();
  }

  async removeContainer(name: string): Promise<void> {
    await this.run(['rm', '-f', name]);
    this.invalidateContainers();
  }

  async inspectContainer(name: string): Promise<Record<string, unknown>> {
    const raw = await this.run(['inspect', name]);
    const arr = JSON.parse(raw) as Record<string, unknown>[];
    if (!arr || arr.length === 0) throw new AppError(ErrorCode.CONTAINER_NOT_FOUND, `Container '${name}' not found`);
    return arr[0];
  }

  /** Docker stats snapshot (no-stream). Returns JSON stats. */
  async getStats(name: string): Promise<Record<string, string>> {
    const raw = await this.run(['stats', name, '--no-stream', '--format', '{{json .}}'], 10_000);
    return JSON.parse(raw.trim());
  }

  /** Check if container is currently running via docker inspect. */
  async isContainerRunning(name: string): Promise<boolean> {
    try {
      const state = await this.run(['inspect', '--format', '{{.State.Running}}', name], 5_000);
      return state.trim() === 'true';
    } catch { return false; }
  }

  /** Get container logs. */
  async getLogs(name: string, tail = 200): Promise<string> {
    return this.run(['logs', '--tail', String(tail), name]);
  }

  // ── Images ────────────────────────────────────────────────────────────────

  async getImages(): Promise<DockerImage[]> {
    return this._imageCache.get('all', () => this._fetchImages());
  }

  private async _fetchImages(): Promise<DockerImage[]> {
    const raw = await withRetry(
      () => this.run(['images', '--no-trunc', '--format', '{{json .}}']),
      { retryable: isTransientDockerError },
    );
    return this._parseImageLines(raw);
  }

  /** @deprecated Use pullImageWithRetry() instead. Kept for backwards compatibility only. */
  async pullImage(ref: string): Promise<void> {
    await this.run(['pull', ref], 600_000);
    this.invalidateImages();
  }

  async removeImage(id: string): Promise<void> {
    await this.run(['rmi', id]);
    this.invalidateImages();
  }

  // ── Volumes ──────────────────────────────────────────────────────────────

  async listVolumes(): Promise<Array<{ name: string; driver: string; mountpoint: string }>> {
    const raw = await this.run(['volume', 'ls', '--format', '{{json .}}']);
    if (!raw.trim()) return [];
    return raw.trim().split('\n').filter(Boolean).map((line) => {
      const obj = JSON.parse(line) as Record<string, string>;
      return {
        name: obj['Name'] ?? '',
        driver: obj['Driver'] ?? '',
        mountpoint: obj['Mountpoint'] ?? '',
      };
    });
  }

  async createVolume(name: string): Promise<string> {
    return (await this.run(['volume', 'create', name])).trim();
  }

  async removeVolume(name: string, force = false): Promise<void> {
    const args = force ? ['volume', 'rm', '-f', name] : ['volume', 'rm', name];
    await this.run(args);
  }

  async inspectVolume(name: string): Promise<Record<string, unknown>> {
    const raw = await this.run(['volume', 'inspect', name]);
    const arr = JSON.parse(raw) as Record<string, unknown>[];
    return arr[0] ?? {};
  }

  // ── Container IP ────────────────────────────────────────────────────────

  async getContainerIp(name: string): Promise<string> {
    const networks = ['nat', 'bridge'];
    for (const net of networks) {
      try {
        const ip = (await this.run(
          ['inspect', '-f', `{{.NetworkSettings.Networks.${net}.IPAddress}}`, name], 5_000,
        )).trim();
        if (ip && ip !== '<no value>') return ip;
      } catch { /* try next network */ }
    }
    // Fallback: iterate all networks
    const raw = (await this.run(
      ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', name], 5_000,
    )).trim();
    const first = raw.split(/\s+/).find((s) => s.length > 0);
    if (first) return first;
    throw new AppError(ErrorCode.COMMAND_FAILED, `Unable to determine IP address for container "${name}"`);
  }

  // ── Cache ─────────────────────────────────────────────────────────────────

  invalidateContainers(): void { this._containerCache.invalidateAll(); }
  invalidateImages(): void { this._imageCache.invalidateAll(); }

  // ── Label enrichment ──────────────────────────────────────────────────────

  private async _enrichWithLabels(containers: DockerContainer[]): Promise<void> {
    try {
      const raw = await this.run(['inspect', ...containers.map((c) => c.id)]);
      const inspected = JSON.parse(raw) as Array<{ Id: string; Config?: { Labels?: Record<string, string> } }>;
      const labelMap = new Map<string, Record<string, string>>();
      for (const entry of inspected) {
        labelMap.set(entry.Id, entry.Config?.Labels ?? {});
      }
      for (const c of containers) {
        c.labels = labelMap.get(c.id) ?? {};
      }
    } catch { /* non-fatal */ }
  }

  /** Extract BC metadata from container labels. */
  static extractBcMeta(labels: Record<string, string>): BcContainerMeta {
    return {
      version: labels['nav'] ?? '',
      country: labels['country'] ?? '',
      platform: labels['platform'] ?? '',
      maintainer: labels['maintainer'] ?? '',
    };
  }

  // ── Parsers ───────────────────────────────────────────────────────────────

  private _parseContainerLines(raw: string): DockerContainer[] {
    return raw.trim().split('\n').filter(Boolean).map((line) => {
      const obj = JSON.parse(line) as Record<string, string>;
      return {
        id: obj['ID'] ?? '',
        names: obj['Names'] ?? '',
        image: obj['Image'] ?? '',
        status: obj['Status'] ?? '',
        state: obj['State'] ?? '',
        ports: obj['Ports'] ?? '',
        createdAt: obj['CreatedAt'] ?? '',
        labels: {},
      };
    });
  }

  private _parseImageLines(raw: string): DockerImage[] {
    return raw.trim().split('\n').filter(Boolean).map((line) => {
      const obj = JSON.parse(line) as Record<string, string>;
      return {
        repository: obj['Repository'] ?? '',
        tag: obj['Tag'] ?? '',
        id: obj['ID'] ?? '',
        size: obj['Size'] ?? '',
        createdAt: obj['CreatedAt'] ?? '',
      };
    });
  }

  private static readonly BC_IMAGE_REGEX = /(?:^|[/:\-_])bc(?:[/:\-_\d]|$)/;

  private static _looksLikeBcImage(name: string): boolean {
    const lower = name.toLowerCase();
    return lower.includes('businesscentral') || DockerCli.BC_IMAGE_REGEX.test(lower);
  }
}
