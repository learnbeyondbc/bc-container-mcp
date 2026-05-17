/**
 * MCP tools for container lifecycle: list, create, pull_image, start, stop, restart, remove, info.
 */

import * as fs from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DockerCli } from '../docker/dockerCli.js';
import { ContainerExec } from '../docker/containerExec.js';
import { ProcessManager } from '../process/processManager.js';
import { BcArtifactsService, type BcArtifactType } from '../registry/bcArtifactsService.js';
import { UserConfigStore } from '../config/userConfigStore.js';
import { sanitizeName, toolOk, toolError, redactDockerEnvArgs, spawnPowerShellWindow } from './shared.js';
import type { Logger } from '../logger.js';
import type { AppConfig } from '../types.js';

const FIRST_RUN_HINT = '\n\nTip: Run configure_defaults to save your preferred memory, country, credentials, and isolation mode. They will persist across sessions.';

const HOSTS_PATH = 'C:\\Windows\\System32\\drivers\\etc\\hosts';

/**
 * Read the hosts file and check if the entry for the given container name
 * has the expected IP. Returns { stale: true, ... } when the entry is
 * missing or points to a different IP, { stale: false } otherwise.
 */
async function checkHostsEntry(containerName: string, ip: string): Promise<
  { stale: false } | { stale: true; existing: string | null }
> {
  try {
    const content = await fs.readFile(HOSTS_PATH, 'utf-8');
    const line = content.split('\n').find(l => {
      const trimmed = l.trim();
      if (trimmed.startsWith('#')) return false;
      return trimmed.endsWith(containerName) || trimmed.includes(`  ${containerName}`);
    });
    if (!line) return { stale: true, existing: null };
    if (line.includes(ip)) return { stale: false };
    return { stale: true, existing: line.trim() };
  } catch {
    return { stale: true, existing: null };
  }
}

/**
 * Update the hosts file entry for a container via elevated PowerShell.
 * Returns a human-readable note on success, empty string on failure (non-critical).
 */
async function updateHostsEntry(
  pm: ProcessManager,
  containerName: string,
  ip: string,
  logger: Logger,
): Promise<string> {
  try {
    const script = [
      `$h = 'C:\\Windows\\System32\\drivers\\etc\\hosts';`,
      `$lines = @(Get-Content $h | Where-Object { $_ -notmatch '\\s${containerName}$' });`,
      `$lines += '${ip}  ${containerName}';`,
      `Set-Content $h ($lines -join [Environment]::NewLine) -Encoding ASCII;`,
    ].join(' ');

    await pm.exec(
      'powershell',
      [
        '-NoProfile', '-Command',
        `Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-Command','${script.replace(/'/g, "''")}'`,
      ],
      { timeoutMs: 60_000 },
    );

    logger.info({ containerName, ip }, 'Hosts file updated after container lifecycle event');
    return `Hosts file updated: ${ip}  ${containerName}`;
  } catch (err) {
    logger.warn({ containerName, ip, error: err instanceof Error ? err.message : String(err) }, 'Failed to update hosts file');
    return '';
  }
}

/**
 * After a start/restart, check if the hosts file IP matches the container IP.
 * If stale, update it. Returns a note string to append to the response.
 */
async function checkAndUpdateHostsFile(
  docker: DockerCli,
  pm: ProcessManager,
  containerName: string,
  logger: Logger,
): Promise<string> {
  try {
    const ip = await docker.getContainerIp(containerName);
    const check = await checkHostsEntry(containerName, ip);
    if (!check.stale) return '';
    return await updateHostsEntry(pm, containerName, ip, logger);
  } catch {
    return '';
  }
}

export function registerContainerTools(
  server: McpServer,
  docker: DockerCli,
  containerExec: ContainerExec,
  artifacts: BcArtifactsService,
  logger: Logger,
  config: AppConfig,
  userConfig: UserConfigStore,
  pm: ProcessManager,
) {
  // ── list_containers ───────────────────────────────────────────────────────────

  server.tool(
    'list_containers',
    'List Business Central Docker containers with version, country, and status',
    { bcOnly: z.boolean().default(true).describe('Only show BC containers (default: true)') },
    async ({ bcOnly }) => {
      logger.info({ operation: 'list_containers', bcOnly }, 'Listing containers');
      try {
        const containers = bcOnly ? await docker.getBcContainers() : await docker.getContainers();
        if (containers.length === 0) {
          return toolOk('No containers found.');
        }
        const lines = containers.map((c) => {
          const meta = DockerCli.extractBcMeta(c.labels);
          const version = meta.version ? ` v${meta.version}` : '';
          const country = meta.country ? ` (${meta.country})` : '';
          return `${c.names}: ${c.state}${version}${country} [${c.image}]`;
        });

        // UX: hint about exited containers if any
        const exitedCount = containers.filter(c => c.state.toLowerCase() === 'exited').length;
        if (exitedCount > 0) {
          lines.push('');
          lines.push(`${exitedCount} container${exitedCount > 1 ? 's are' : ' is'} exited. Use remove_container to clean up, or start_all_containers to restart them.`);
        }

        return toolOk(lines.join('\n'));
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        if (
          msg.includes('cannot connect') ||
          msg.includes('is the docker daemon running') ||
          msg.includes('not running') ||
          msg.includes('pipe')
        ) {
          logger.info({ operation: 'list_containers' }, 'Docker not running, attempting auto-start');
          const started = await docker.startDockerEngineService(30_000);
          if (started) {
            try {
              const containers = bcOnly ? await docker.getBcContainers() : await docker.getContainers();
              if (containers.length === 0) {
                return toolOk('No containers found. (Docker was not running; auto-started the service.)');
              }
              const lines = containers.map((c) => {
                const meta = DockerCli.extractBcMeta(c.labels);
                const version = meta.version ? ` v${meta.version}` : '';
                const country = meta.country ? ` (${meta.country})` : '';
                return `${c.names}: ${c.state}${version}${country} [${c.image}]`;
              });
              const exitedCount = containers.filter(c => c.state.toLowerCase() === 'exited').length;
              if (exitedCount > 0) {
                lines.push('');
                lines.push(`${exitedCount} container${exitedCount > 1 ? 's are' : ' is'} exited. Use remove_container to clean up, or start_all_containers to restart them.`);
              }
              return toolOk(lines.join('\n') + '\n\n(Docker was not running; auto-started the service.)');
            } catch { /* fall through to error */ }
          }
          logger.warn({ operation: 'list_containers' }, 'Docker not running, auto-start failed');
          return {
            content: [{ type: 'text' as const, text: 'Docker is not running and auto-start failed. Call start_docker_engine to start the Docker Windows service, or call doctor for a full environment check.' }],
            isError: true as const,
          };
        }
        return toolError('list_containers', err, logger, { operation: 'list_containers' });
      }
    },
  );

  // ── container_info ────────────────────────────────────────────────────────────

  server.tool(
    'container_info',
    'Get detailed info about a BC container: version, ports, health, labels, server instance',
    { containerName: z.string().describe('Container name') },
    async ({ containerName }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'container_info', container: safeName }, 'Getting container info');
      try {
        const raw = await docker.inspectContainer(safeName);
        const state = raw['State'] as Record<string, unknown> | undefined;
        const cfg = raw['Config'] as Record<string, unknown> | undefined;
        const labels = (cfg?.['Labels'] ?? {}) as Record<string, string>;
        const meta = DockerCli.extractBcMeta(labels);
        const network = raw['NetworkSettings'] as Record<string, unknown> | undefined;

        let serverInstance = 'BC';
        try { serverInstance = await containerExec.getServerInstance(safeName); } catch { /* non-critical */ }

        const ipAddress = (network?.['Networks'] as Record<string, Record<string, string>> | undefined)
          ?.['nat']?.['IPAddress'] ?? '';

        const info = {
          name: String(raw['Name'] ?? safeName).replace(/^\//, ''),
          id: String(raw['Id'] ?? '').substring(0, 12),
          state: state?.['Status'] ?? 'unknown',
          health: (state?.['Health'] as Record<string, unknown>)?.['Status'] ?? 'none',
          image: cfg?.['Image'] ?? '',
          bcVersion: meta.version,
          country: meta.country,
          platform: meta.platform,
          serverInstance,
          created: raw['Created'] ?? '',
          ipAddress,
          webClientUrl: `https://${safeName}/${serverInstance}/`,
        };

        // Check hosts file for staleness
        let hostsWarning: string | undefined;
        if (ipAddress) {
          const check = await checkHostsEntry(safeName, ipAddress);
          if (check.stale) {
            hostsWarning = check.existing
              ? `Stale hosts file entry detected. The hosts file has a different IP for "${safeName}". Run setup_networking to fix.`
              : `No hosts file entry found for "${safeName}". Run setup_networking to configure.`;
          }
        }

        const result: Record<string, unknown> = { ...info };
        if (hostsWarning) result.hostsWarning = hostsWarning;
        return toolOk(JSON.stringify(result, null, 2));
      } catch (err) {
        return toolError('container_info', err, logger, { container: safeName });
      }
    },
  );

  // ── pull_image ────────────────────────────────────────────────────────────────

  server.tool(
    'pull_image',
    'Pre-pull a BC container image. Call this before create_container if the image is not cached locally. Pulling a 5-15GB Windows image can take 5-20 minutes.',
    {
      image: z.string().optional().describe('Image reference (default: from user config or mcr.microsoft.com/businesscentral:ltsc2022)'),
    },
    async ({ image }) => {
      const imageRef = image ?? userConfig.data.image ?? config.defaultImage;
      logger.info({ operation: 'pull_image', image: imageRef }, 'Pull image requested');
      try {
        // Pre-flight: Docker must be running in Windows mode
        const readiness = await docker.checkReadiness();
        if (!readiness.ok) {
          logger.warn({ operation: 'pull_image', code: readiness.code }, readiness.message);
          return {
            content: [{ type: 'text' as const, text: `${readiness.message} [${readiness.code}]` }],
            isError: true as const,
          };
        }

        // Check if already cached
        const cached = await docker.hasImage(imageRef);
        if (cached) {
          logger.info({ operation: 'pull_image', image: imageRef }, 'Image already cached locally');
          return toolOk(`Image "${imageRef}" is already cached locally. No pull needed.`);
        }

        // Pull with retry
        logger.info({ operation: 'pull_image', image: imageRef, timeout: config.imagePullTimeout }, 'Starting image pull');
        await docker.pullImageWithRetry(imageRef, config.imagePullTimeout);
        return toolOk(`Image "${imageRef}" pulled successfully.`);
      } catch (err) {
        return toolError('pull_image', err, logger, { image: imageRef });
      }
    },
  );

  // ── create_container ──────────────────────────────────────────────────────────

  server.tool(
    'create_container',
    'Create a new BC container via direct docker run (no BcContainerHelper required). Pre-pulls the image if not cached locally.',
    {
      containerName: z.string().describe('Container name (alphanumeric, dash, underscore)'),
      version: z.string().optional().describe('BC major version (e.g., "28", "28.0") or "sandbox"/"onprem". Omit for latest sandbox.'),
      country: z.string().optional().describe(`Country code (e.g., "au", "us", "w1"). Default: ${config.defaultCountry}`),
      artifactUrl: z.string().optional().describe('Explicit artifact URL (overrides version/country)'),
      auth: z.enum(['NavUserPassword', 'Windows', 'UserPassword']).optional().describe(`Auth mode. Default: ${config.defaultAuth}`),
      username: z.string().optional().describe(`Admin username. Default: ${config.defaultUsername}`),
      password: z.string().optional().describe('Admin password. Default: from DEFAULT_PASSWORD env var'),
      memoryLimit: z.string().optional().describe(`Container memory limit (e.g. 4G, 8G, 16G). Default: ${config.defaultMemory}`),
      image: z.string().optional().describe(`Docker image reference. Default: ${config.defaultImage}`),
      isolation: z.enum(['hyperv', 'process']).optional().describe(`Container isolation mode. Default: ${config.defaultIsolation}`),
      includeTestToolkit: z.boolean().default(false),
      includeTestLibrariesOnly: z.boolean().default(false),
      showProgress: z.boolean().default(false).describe('Open a live progress window showing container initialization logs'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      // Priority: per-call arg > user config > env/built-in default
      const u = userConfig.data;
      const country     = args.country     ?? u.country    ?? config.defaultCountry;
      const auth        = args.auth        ?? u.auth       ?? config.defaultAuth;
      const username    = args.username    ?? u.username   ?? config.defaultUsername;
      const password    = args.password    ?? config.defaultPassword;
      const memoryLimit = args.memoryLimit ?? u.memory     ?? config.defaultMemory;
      const imageRef    = args.image       ?? u.image      ?? config.defaultImage;
      const isolation   = args.isolation   ?? u.isolation  ?? config.defaultIsolation;

      logger.info({ operation: 'create_container', container: safeName, country, auth, memoryLimit, isolation }, 'Creating container');
      try {
        // ── Phase 1: Pre-flight checks ──────────────────────────────────────
        const readiness = await docker.checkReadiness();
        if (!readiness.ok) {
          logger.warn(
            { operation: 'create_container', container: safeName, code: readiness.code },
            readiness.message,
          );
          return {
            content: [{ type: 'text' as const, text: `Cannot create container: ${readiness.message} [${readiness.code}]` }],
            isError: true as const,
          };
        }

        // ── Phase 2: Idempotency check ──────────────────────────────────────
        const existsCheck = await docker.run(['inspect', '--format', '{{.Name}}', safeName], 5_000).catch(() => null);
        if (existsCheck !== null) {
          logger.info({ container: safeName }, 'Container already exists, returning idempotent response');
          return toolOk(
            `Container "${safeName}" already exists. Use start_container to start it if stopped, or container_info to check its current state.`,
          );
        }

        // ── Phase 3: Resolve artifact URL ───────────────────────────────────
        let resolvedArtifactUrl = args.artifactUrl;
        if (!resolvedArtifactUrl) {
          const rawVersion = args.version ?? 'sandbox';

          try {
            let resolved;
            if (rawVersion === 'sandbox' || rawVersion === 'onprem') {
              resolved = await artifacts.getLatest(rawVersion as BcArtifactType, country);
            } else {
              const major = parseInt(rawVersion.split('.')[0], 10);
              if (isNaN(major)) {
                return toolOk(
                  `Invalid version "${args.version}". Use a major version number (e.g., "28"), "sandbox", or "onprem".`,
                );
              }
              resolved = await artifacts.getLatestForMajor('sandbox', country, major);
            }

            if (!resolved) {
              return toolOk(
                `No artifact found for version "${args.version ?? 'sandbox'}" / country "${country}". Check the version and country code.`,
              );
            }

            resolvedArtifactUrl = resolved.artifactUrl;
            logger.info(
              { container: safeName, artifactUrl: resolvedArtifactUrl, version: resolved.version },
              'Resolved artifact URL from CDN',
            );
          } catch (cdnErr) {
            const msg = cdnErr instanceof Error ? cdnErr.message : String(cdnErr);
            logger.warn({ container: safeName, error: msg }, 'CDN artifact lookup failed');
            return {
              content: [{ type: 'text' as const, text: `CDN artifact lookup failed: ${msg}. Pass the artifactUrl parameter directly to bypass CDN resolution.` }],
              isError: true as const,
            };
          }
        }

        // ── Phase 4: Ensure image is locally available ──────────────────────
        const imageAvailable = await docker.hasImage(imageRef);

        if (!imageAvailable) {
          logger.info(
            { container: safeName, image: imageRef, timeout: config.imagePullTimeout },
            'Image not cached locally, pulling before container creation',
          );
          await docker.pullImageWithRetry(imageRef, config.imagePullTimeout);
        } else {
          logger.info({ container: safeName, image: imageRef }, 'Image already cached locally');
        }

        // ── Phase 5: Validate memory limit format ───────────────────────────
        if (!/^\d+[bkmgBKMG]?$/i.test(memoryLimit)) {
          return {
            content: [{ type: 'text' as const, text: `Invalid memory limit "${memoryLimit}". Use a format like "4G", "8G", "16G", or "8192M".` }],
            isError: true as const,
          };
        }

        // ── Phase 6: Build and execute docker run ───────────────────────────
        const dockerArgs: string[] = [
          'run', '-d',
          '--name', safeName,
          '--hostname', safeName,
          '--memory', memoryLimit,
          '--isolation', isolation,
          '--dns', '8.8.8.8',
          '--dns', '8.8.4.4',
          '-e', 'accept_eula=Y',
          '-e', `artifactUrl=${resolvedArtifactUrl}`,
          '-e', `username=${username}`,
          '-e', `password=${password}`,
          '-e', `auth=${auth}`,
          '--label', `nav=${args.version ?? 'sandbox'}`,
          '--label', `country=${country}`,
          imageRef,
        ];

        logger.info(
          { container: safeName, args: redactDockerEnvArgs(dockerArgs) },
          'Running docker run',
        );

        const containerId = (await docker.run(dockerArgs, config.dockerRunTimeout)).trim();
        docker.invalidateContainers();

        // ── Phase 7: Early failure detection ────────────────────────────────
        // Poll for up to 12 seconds to catch catastrophic early failures
        // (corrupt download, permission errors, OOM) before telling user "all good".
        let earlyFailure: string | null = null;
        for (let i = 0; i < 6; i++) {
          await new Promise(r => setTimeout(r, 2000));
          try {
            const inspectRaw = await docker.run(
              ['inspect', '--format', '{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}', safeName],
              5000,
            );
            const [status, exitCode, oomKilled] = inspectRaw.trim().split('|');
            if (status === 'exited' || status === 'dead') {
              const logs = await docker.getLogs(safeName, 25).catch(() => '(logs unavailable)');
              earlyFailure = [
                `⚠️ Container "${safeName}" exited unexpectedly during initialization.`,
                `Exit code: ${exitCode}${oomKilled === 'true' ? ' (OOM killed — try increasing memoryLimit)' : ''}`,
                '',
                'Last 25 log lines:',
                logs,
                '',
                'Likely causes: artifact download corruption ("Split or spanned archives" error), network timeout, or insufficient memory.',
                'Fix: call remove_container then create_container again with the same parameters. The retry usually succeeds because this is a transient CDN download issue. If it recurs, try a wired connection or increase memoryLimit.',
              ].join('\n');
              break;
            }
            // Still running — good, stop polling
            if (status === 'running') break;
          } catch {
            // Container may not be inspectable yet; continue polling
          }
        }

        if (earlyFailure) {
          return { content: [{ type: 'text' as const, text: earlyFailure }], isError: true as const };
        }

        // ── Phase 8: Return structured result ───────────────────────────────
        const notes: string[] = [];
        if (args.includeTestToolkit || args.includeTestLibrariesOnly) {
          notes.push(
            'Note: includeTestToolkit/includeTestLibrariesOnly are not supported via direct docker run. Use install_test_toolkit once the container is ready.',
          );
        }

        // Naming convention hint (non-blocking — just a suggestion)
        const namingPattern = /^bc\d{2,}[a-z]{2,}$/;
        if (!namingPattern.test(safeName)) {
          notes.push(
            `Note: "${safeName}" works fine, but the conventional BC naming is bc{version}{country} (e.g., bc28au, bc27w1) for easy identification.`,
          );
        }

        // Spawn live progress window if requested
        let progressOpened = false;
        if (args.showProgress) {
          const progressScript = `Write-Host "=== ${safeName} - Live Initialization Logs ===" -ForegroundColor Cyan; docker logs ${safeName} -f`;
          progressOpened = await spawnPowerShellWindow(pm, progressScript, { noExit: true });
        }

        const lines = [
          `Container "${safeName}" started (ID: ${containerId.substring(0, 12)}).`,
          `Artifact: ${resolvedArtifactUrl}`,
          `Image: ${imageRef}`,
          progressOpened
            ? 'BC is initializing. A live progress window has been opened.'
            : 'BC is initializing inside the container. Use wait_for_ready to poll until healthy.',
          ...notes,
        ];

        if (progressOpened) {
          lines.push('Use wait_for_ready to confirm when initialization completes, or monitor_container for a dashboard.');
        }

        lines.push(
          `IMPORTANT: Once healthy, call setup_networking for "${safeName}" to configure the hosts file and install the SSL certificate. The web client URL will not work in a browser until networking is configured.`,
        );

        // First-run nudge: only show once when no user config has been saved yet
        if (!userConfig.hasConfig) {
          lines.push(FIRST_RUN_HINT);
        }

        return toolOk(lines.join('\n'));
      } catch (err) {
        // Map common Docker error messages to actionable guidance
        const msg = err instanceof Error ? err.message : '';
        const lower = msg.toLowerCase();

        if (lower.includes('hyper-v') || lower.includes('hyperv')) {
          return toolOk(
            `Hyper-V isolation failed: ${msg}\n\nEnsure Hyper-V is enabled. Run the setup_environment tool with fix=true to auto-enable, or enable manually via Windows Features. A reboot is required after enabling.`,
          );
        }
        if (lower.includes('not enough memory') || lower.includes('insufficient memory')) {
          return toolOk(
            `Insufficient memory: ${msg}\n\nReduce memoryLimit (try "4G") or close other containers.`,
          );
        }
        if (lower.includes('os version') || lower.includes('build')) {
          return toolOk(
            `OS version mismatch: ${msg}\n\nThe container OS build does not match your host. Try a different image tag (e.g., ltsc2019 instead of ltsc2022).`,
          );
        }

        return toolError('create_container', err, logger, { container: safeName });
      }
    },
  );

  // ── start_container ───────────────────────────────────────────────────────────

  server.tool(
    'start_container',
    'Start a stopped BC container',
    { containerName: z.string().describe('Container name') },
    async ({ containerName }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'start_container', container: safeName }, 'Starting container');
      try {
        await docker.startContainer(safeName);
        const hostsNote = await checkAndUpdateHostsFile(docker, pm, safeName, logger);
        const msg = `Container "${safeName}" started.`;
        return toolOk(hostsNote ? `${msg} ${hostsNote}` : msg);
      } catch (err) {
        return toolError('start_container', err, logger, { container: safeName });
      }
    },
  );

  // ── stop_container ────────────────────────────────────────────────────────────

  server.tool(
    'stop_container',
    'Stop a running BC container',
    { containerName: z.string().describe('Container name') },
    async ({ containerName }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'stop_container', container: safeName }, 'Stopping container');
      try {
        await docker.stopContainer(safeName);
        return toolOk(`Container "${safeName}" stopped.`);
      } catch (err) {
        return toolError('stop_container', err, logger, { container: safeName });
      }
    },
  );

  // ── restart_container ─────────────────────────────────────────────────────────

  server.tool(
    'restart_container',
    'Restart a BC container',
    { containerName: z.string().describe('Container name') },
    async ({ containerName }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'restart_container', container: safeName }, 'Restarting container');
      try {
        await docker.restartContainer(safeName);
        const hostsNote = await checkAndUpdateHostsFile(docker, pm, safeName, logger);
        const msg = `Container "${safeName}" restarted.`;
        return toolOk(hostsNote ? `${msg} ${hostsNote}` : msg);
      } catch (err) {
        return toolError('restart_container', err, logger, { container: safeName });
      }
    },
  );

  // ── remove_container ──────────────────────────────────────────────────────────

  server.tool(
    'remove_container',
    'Remove a BC container (destructive). Requires confirmName parameter set to the same container name to prevent accidental deletion. Calls without confirmName will be rejected.',
    {
      containerName: z.string().describe('Container name'),
      confirmName: z.string().describe('REQUIRED: Type the container name again to confirm deletion (must match containerName exactly)'),
    },
    async ({ containerName, confirmName }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'remove_container', container: safeName }, 'Removing container');
      if (safeName !== sanitizeName(confirmName)) {
        return toolOk(
          `Confirmation failed: "${confirmName}" does not match "${containerName}". Container NOT removed.\n` +
          `To confirm removal, call remove_container with confirmName="${containerName}".`,
        );
      }
      try {
        await docker.removeContainer(safeName);
        return toolOk(`Container "${safeName}" removed.`);
      } catch (err) {
        return toolError('remove_container', err, logger, { container: safeName });
      }
    },
  );

  // ── get_logs ──────────────────────────────────────────────────────────────────

  server.tool(
    'get_logs',
    'Get Docker logs for a BC container',
    {
      containerName: z.string().describe('Container name'),
      tail: z.number().default(100).describe('Number of lines from the end'),
    },
    async ({ containerName, tail }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'get_logs', container: safeName, tail }, 'Getting container logs');
      try {
        const logs = await docker.getLogs(safeName, tail);
        return toolOk(logs || 'No logs available.');
      } catch (err) {
        return toolError('get_logs', err, logger, { container: safeName });
      }
    },
  );

  // ── monitor_container ──────────────────────────────────────────────────────────

  server.tool(
    'monitor_container',
    'Open a live monitoring window for a BC container showing health status, state, and recent logs. Runs in a separate PowerShell terminal that refreshes automatically.',
    {
      containerName: z.string().describe('Container name to monitor'),
      refreshInterval: z.number().default(10).describe('Refresh interval in seconds (5-60)'),
    },
    async ({ containerName, refreshInterval }) => {
      const safeName = sanitizeName(containerName);
      const interval = Math.max(5, Math.min(60, refreshInterval));
      logger.info({ operation: 'monitor_container', container: safeName, interval }, 'Opening monitor window');

      try {
        // Pre-flight: verify container exists
        await docker.run(['inspect', safeName, '--format', '{{.Name}}'], 5000);
      } catch {
        return {
          content: [{ type: 'text' as const, text: `Container "${safeName}" not found. Cannot open monitor.` }],
          isError: true as const,
        };
      }

      const monitorScript = [
        `$name = "${safeName}"`,
        `$interval = ${interval}`,
        'while ($true) {',
        '  Clear-Host',
        '  Write-Host "=== $name Monitor ===" -ForegroundColor Cyan',
        '  Write-Host ""',
        '  try {',
        '    $info = docker inspect $name --format "Health: {{.State.Health.Status}} | State: {{.State.Status}} | Started: {{.State.StartedAt}}" 2>&1',
        '    Write-Host $info',
        '  } catch { Write-Host "Container not accessible" -ForegroundColor Red }',
        '  Write-Host ""',
        '  Write-Host "--- Last 15 log lines ---" -ForegroundColor Yellow',
        '  docker logs $name --tail 15 2>&1',
        '  Write-Host ""',
        '  Write-Host "Refreshing every $interval seconds... (Ctrl+C to stop)" -ForegroundColor DarkGray',
        '  Start-Sleep $interval',
        '}',
      ].join('\n');

      const opened = await spawnPowerShellWindow(pm, monitorScript, { noExit: true });
      if (opened) {
        return toolOk(`Monitoring window opened for "${safeName}" (refreshing every ${interval}s). Close the window or press Ctrl+C to stop.`);
      }
      return {
        content: [{ type: 'text' as const, text: `Could not open monitoring window. Use get_logs or container_info to check "${safeName}" manually.` }],
        isError: true as const,
      };
    },
  );
}
