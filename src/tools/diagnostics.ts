/**
 * MCP tools for diagnostics: doctor, stats, event log, NST settings.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DockerCli } from '../docker/dockerCli.js';
import { BcService } from '../bc/bcService.js';
import { ProcessManager } from '../process/processManager.js';
import { BcArtifactsService } from '../registry/bcArtifactsService.js';
import { sanitizeName, toolOk, toolError } from './shared.js';
import type { AppConfig } from '../types.js';
import type { Logger } from '../logger.js';

export function registerDiagnosticTools(
  server: McpServer,
  docker: DockerCli,
  bc: BcService,
  pm: ProcessManager,
  artifacts: BcArtifactsService,
  config: AppConfig,
  logger: Logger,
) {
  // ── doctor ────────────────────────────────────────────────────────────────────

  server.tool(
    'doctor',
    'Run environment diagnostics: check Docker, PowerShell 5 (in-container), Windows containers, BC artifacts CDN',
    {},
    async () => {
      logger.info({ operation: 'doctor' }, 'Running environment diagnostics');
      const checks: string[] = [];

      // Node.js version
      checks.push(`Node.js: ${process.version}`);

      // Docker CLI installed and version
      const dockerInstalled = await docker.isInstalled();
      if (dockerInstalled) {
        const versionLine = await docker.run(['--version'], 10_000).catch(() => 'unknown');
        checks.push(`Docker CLI: installed - ${versionLine.trim()}`);
      } else {
        checks.push('Docker CLI: NOT FOUND - install Docker Engine (standalone) or add docker.exe to PATH');
      }

      if (dockerInstalled) {
        // Docker service status (works without elevation)
        let serviceRunning = false;
        try {
          const svcStatus = await pm.exec('powershell', ['-NoProfile', '-Command', '(Get-Service docker -ErrorAction SilentlyContinue).Status'], { timeoutMs: 5_000 });
          serviceRunning = svcStatus.trim().toLowerCase() === 'running';
          checks.push(`Docker service: ${serviceRunning ? 'running' : svcStatus.trim() || 'not found'}`);
        } catch {
          checks.push('Docker service: unable to query');
        }

        // Docker API accessibility (requires pipe access)
        const apiStatus = await docker.getApiStatus();
        if (apiStatus.accessible) {
          checks.push('Docker API: accessible');
        } else if (apiStatus.reason === 'access-denied') {
          checks.push('Docker API: NOT ACCESSIBLE (permission denied, run as admin or add user to docker-users group)');
        } else if (serviceRunning) {
          checks.push(`Docker API: NOT ACCESSIBLE (service running but API unreachable: ${apiStatus.reason})`);
        } else {
          checks.push(`Docker Engine: NOT RUNNING`);
          const dockerSvc = await pm.exec('sc', ['query', 'docker'], { timeoutMs: 5_000 }).then(() => true).catch(() => false);
          const desktopSvc = await pm.exec('sc', ['query', 'com.docker.service'], { timeoutMs: 5_000 }).then(() => true).catch(() => false);
          const svcHint = dockerSvc ? 'run: net start docker' : desktopSvc ? 'start Docker Desktop' : 'Docker not installed as a service';
          checks.push(`  Hint: ${svcHint}`);
        }

        // docker-users group check (bare Docker Engine detection)
        try {
          await pm.exec('net', ['localgroup', 'docker-users'], { timeoutMs: 5_000 });
          checks.push('docker-users group: exists');
        } catch {
          checks.push('docker-users group: NOT FOUND (non-admin users cannot access Docker)');
          checks.push('  Fix: net localgroup docker-users /add && net localgroup docker-users "%USERNAME%" /add');
        }

        if (apiStatus.accessible) {
          // Windows container mode
          const isWindows = await docker.isWindowsContainerMode();
          checks.push(`Windows Containers: ${isWindows ? 'enabled' : 'NOT enabled (Docker reports Linux mode, call setup_environment fix=true)'}`);

          // BC containers count
          try {
            const bcContainers = await docker.getBcContainers();
            const running = bcContainers.filter((c) => c.state === 'running').length;
            checks.push(`BC Containers: ${bcContainers.length} total, ${running} running`);
          } catch {
            checks.push('BC Containers: unable to list');
          }
        }
      }

      // PowerShell 5 (Windows PowerShell - required for in-container exec via docker exec)
      try {
        const ps5Version = await pm.exec(
          'powershell',
          ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'],
          { timeoutMs: 10_000 },
        );
        checks.push(`PowerShell 5 (in-container exec): v${ps5Version.trim()}`);
      } catch {
        checks.push('PowerShell 5 (in-container exec): NOT FOUND - required for BC container operations');
      }

      // BC Artifacts CDN connectivity with latency
      try {
        const cdnResult = await artifacts.testConnection();
        const prefix = cdnResult.startsWith('OK') ? 'BC Artifacts CDN:' : 'BC Artifacts CDN: UNREACHABLE -';
        checks.push(`${prefix} ${cdnResult}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        checks.push(`BC Artifacts CDN: UNREACHABLE - ${msg}`);
      }

      // Server uptime
      const uptime = ((Date.now() - config.startedAt.getTime()) / 1000).toFixed(0);
      checks.push(`Server uptime: ${uptime}s`);

      return toolOk(checks.join('\n'));
    },
  );

  // ── container_stats ───────────────────────────────────────────────────────────

  server.tool(
    'container_stats',
    'Get real-time CPU, memory, network, and disk I/O stats for a BC container',
    { name: z.string().describe('Container name') },
    async ({ name }) => {
      const safeName = sanitizeName(name);
      logger.info({ operation: 'container_stats', container: safeName }, 'Getting container stats');
      try {
        const stats = await docker.getStats(safeName);
        const lines = [
          `Container: ${safeName}`,
          `CPU:    ${stats['CPUPerc'] ?? 'N/A'}`,
          `Memory: ${stats['MemUsage'] ?? 'N/A'} (${stats['MemPerc'] ?? 'N/A'})`,
          `Net:    ${stats['NetIO'] ?? 'N/A'}`,
          `Disk:   ${stats['BlockIO'] ?? 'N/A'}`,
          `PIDs:   ${stats['PIDs'] ?? 'N/A'}`,
        ];
        return toolOk(lines.join('\n'));
      } catch (err) {
        return toolError('container_stats', err, logger, { container: safeName });
      }
    },
  );

  // ── get_event_log ─────────────────────────────────────────────────────────────

  server.tool(
    'get_event_log',
    'Get BC/SQL event log entries from inside a container',
    {
      name: z.string().describe('Container name'),
      count: z.number().default(50).describe('Number of recent entries'),
    },
    async ({ name, count }) => {
      const safeName = sanitizeName(name);
      logger.info({ operation: 'get_event_log', container: safeName, count }, 'Getting event log');
      try {
        const result = await bc.getEventLog(safeName, count);
        return toolOk(result || 'No matching event log entries found.');
      } catch (err) {
        return toolError('get_event_log', err, logger, { container: safeName });
      }
    },
  );

  // ── get_nst_settings ──────────────────────────────────────────────────────────

  server.tool(
    'get_nst_settings',
    'Read NST (NAV Server) configuration settings from a BC container',
    {
      name: z.string().describe('Container name'),
      filter: z.string().optional().describe('Filter settings by key name (case-insensitive substring)'),
    },
    async ({ name, filter }) => {
      const safeName = sanitizeName(name);
      logger.info({ operation: 'get_nst_settings', container: safeName, filter }, 'Getting NST settings');
      try {
        let settings = await bc.getNstSettings(safeName);
        if (filter) {
          const lower = filter.toLowerCase();
          settings = settings.filter((s) => s.key.toLowerCase().includes(lower));
        }
        if (settings.length === 0) {
          return toolOk(filter ? `No settings matching "${filter}"` : 'No settings found');
        }
        const lines = settings.map((s) => `${s.key} = ${s.value || '(empty)'}`);
        return toolOk(lines.join('\n'));
      } catch (err) {
        return toolError('get_nst_settings', err, logger, { container: safeName });
      }
    },
  );

  // ── set_nst_setting ───────────────────────────────────────────────────────────

  server.tool(
    'set_nst_setting',
    'Modify an NST configuration setting in a BC container',
    {
      name: z.string().describe('Container name'),
      keyName: z.string().describe('Setting key name (e.g., EnableDebugging)'),
      keyValue: z.string().describe('New value'),
      restart: z.boolean().default(false).describe('Restart the service tier after changing'),
    },
    async ({ name, keyName, keyValue, restart }) => {
      const safeName = sanitizeName(name);
      logger.info({ operation: 'set_nst_setting', container: safeName, keyName }, 'Setting NST setting');
      try {
        const result = await bc.setNstSetting(safeName, keyName, keyValue, restart);
        return toolOk(result);
      } catch (err) {
        return toolError('set_nst_setting', err, logger, { container: safeName, keyName });
      }
    },
  );

  // ── start_docker_engine ───────────────────────────────────────────────────────

  server.tool(
    'start_docker_engine',
    'Start the Docker Engine Windows service. Tries "docker" service (standalone Docker Engine) then "com.docker.service" (Docker Desktop daemon). Polls until the daemon is ready or times out after 60 seconds.',
    {
      waitSeconds: z.number().default(60).describe('How many seconds to wait for the daemon to come up (default: 60)'),
    },
    async ({ waitSeconds }) => {
      logger.info({ operation: 'start_docker_engine', waitSeconds }, 'Starting Docker Engine service');

      // Check if already running
      if (await docker.isRunning()) {
        const isWindows = await docker.isWindowsContainerMode();
        return toolOk(`Docker Engine is already running (${isWindows ? 'Windows containers ✓' : 'Linux containers mode — configure daemon.json for Windows containers'}).`);
      }

      const started = await docker.startDockerEngineService(waitSeconds * 1000);
      if (started) {
        const isWindows = await docker.isWindowsContainerMode();
        return toolOk(
          `Docker Engine started successfully.\n` +
          `Windows containers mode: ${isWindows ? 'yes ✓' : 'NO — daemon is in Linux mode. Edit C:\\ProgramData\\docker\\config\\daemon.json to configure Windows containers.'}`
        );
      }

      return {
        content: [{
          type: 'text' as const,
          text: `Failed to start Docker Engine within ${waitSeconds}s.\n` +
                `Try running as Administrator:\n` +
                `  net start docker\n` +
                `Or check Windows Event Log for Docker service errors.`,
        }],
        isError: true as const,
      };
    },
  );

  // ── setup_environment ─────────────────────────────────────────────────────────

  server.tool(
    'setup_environment',
    'Check and optionally fix the host environment for BC containers. Detects Hyper-V, Windows Containers feature, and Docker state. Can enable missing features (requires admin elevation and reboot).',
    {
      fix: z.boolean().default(false).describe('If true, attempt to enable missing Windows features (requires admin elevation). If false, only report status.'),
    },
    async ({ fix }) => {
      logger.info({ operation: 'setup_environment', fix }, 'Checking environment readiness');
      const results: string[] = [];

      // Check Windows features: Hyper-V and Containers
      try {
        const hypervState = await pm.exec(
          'powershell',
          ['-NoProfile', '-Command', '(Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V).State'],
          { timeoutMs: 15_000 },
        ).catch(() => 'ELEVATION_REQUIRED');

        const containersState = await pm.exec(
          'powershell',
          ['-NoProfile', '-Command', '(Get-WindowsOptionalFeature -Online -FeatureName Containers).State'],
          { timeoutMs: 15_000 },
        ).catch(() => 'ELEVATION_REQUIRED');

        const hypervNormalized = hypervState.trim().toLowerCase();
        const containersNormalized = containersState.trim().toLowerCase();
        const hypervOk = hypervNormalized === 'enabled';
        const containersOk = containersNormalized === 'enabled';
        const hypervUnknown = hypervState.includes('ELEVATION_REQUIRED') || hypervNormalized.includes('error') || hypervNormalized.includes('denied') || hypervNormalized.includes('exception');
        const containersUnknown = containersState.includes('ELEVATION_REQUIRED') || containersNormalized.includes('error') || containersNormalized.includes('denied') || containersNormalized.includes('exception');

        if (hypervUnknown || containersUnknown) {
          // Fallback: service-based detection (works without elevation)
          const vmms = await pm.exec('sc', ['query', 'vmms'], { timeoutMs: 5_000 }).then(() => true).catch(() => false);
          const vmcompute = await pm.exec('sc', ['query', 'vmcompute'], { timeoutMs: 5_000 }).then(() => true).catch(() => false);
          results.push(`Hyper-V: ${hypervOk ? 'enabled' : hypervUnknown ? `UNKNOWN (elevation required) - service ${vmms ? 'found (likely enabled)' : 'not found'}` : 'NOT ENABLED'}`);
          results.push(`Containers: ${containersOk ? 'enabled' : containersUnknown ? `UNKNOWN (elevation required) - service ${vmcompute ? 'found (likely enabled)' : 'not found'}` : 'NOT ENABLED'}`);
        } else {
          results.push(`Hyper-V: ${hypervOk ? 'enabled' : 'NOT ENABLED'}`);
          results.push(`Containers: ${containersOk ? 'enabled' : 'NOT ENABLED'}`);
        }

        if (fix && (!hypervOk && !hypervUnknown || !containersOk && !containersUnknown)) {
          results.push('');
          results.push('Attempting to enable missing features (admin elevation required)...');

          try {
            // Run elevated via Start-Process -Verb RunAs
            const enableCmd =
              'Start-Process powershell -Verb RunAs -Wait -ArgumentList ' +
              "'-NoProfile -Command \"" +
              "Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All -NoRestart; " +
              "Enable-WindowsOptionalFeature -Online -FeatureName Containers -All -NoRestart" +
              "\"'";

            await pm.exec('powershell', ['-NoProfile', '-Command', enableCmd], { timeoutMs: 120_000 });
            results.push('Features enabled. A REBOOT IS REQUIRED for changes to take effect.');
            results.push('After reboot, run this tool again to verify, then call start_docker_engine.');
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            results.push(`Feature enablement failed: ${msg}`);
            results.push('Run PowerShell as Administrator and execute:');
            results.push('  Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All -NoRestart');
            results.push('  Enable-WindowsOptionalFeature -Online -FeatureName Containers -All -NoRestart');
          }
        } else if (!hypervOk && !hypervUnknown || !containersOk && !containersUnknown) {
          results.push('');
          results.push('To fix: call setup_environment with fix=true, or run manually as Administrator:');
          results.push('  Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All -NoRestart');
          results.push('  Enable-WindowsOptionalFeature -Online -FeatureName Containers -All -NoRestart');
          results.push('A reboot is required after enabling these features.');
        }
      } catch {
        results.push('Hyper-V: unable to check (Get-WindowsOptionalFeature failed, non-admin?)');
        results.push('Containers: unable to check');

        // Fallback: check services
        try {
          const vmms = await pm.exec('sc', ['query', 'vmms'], { timeoutMs: 5_000 }).then(() => true).catch(() => false);
          const vmcompute = await pm.exec('sc', ['query', 'vmcompute'], { timeoutMs: 5_000 }).then(() => true).catch(() => false);
          results.push(`Hyper-V service (vmms): ${vmms ? 'installed' : 'not found'}`);
          results.push(`Containers service (vmcompute): ${vmcompute ? 'installed' : 'not found'}`);
        } catch { /* ignore */ }
      }

      // Check Docker — and optionally start it / fix daemon.json
      const readiness = await docker.checkReadiness();
      if (readiness.ok) {
        results.push('Docker: running in Windows container mode');
      } else if (fix && readiness.code === 'DOCKER_UNAVAILABLE') {
        results.push('Docker: not running. Attempting to start Docker Engine service...');
        const started = await docker.startDockerEngineService(60_000);
        if (started) {
          const nowWindows = await docker.isWindowsContainerMode();
          results.push(`Docker: started successfully. ${nowWindows ? 'Windows containers mode' : 'WARNING: Linux containers mode (daemon.json may need configuration)'}`);
        } else {
          results.push('Docker: failed to start automatically. Run manually: net start docker');
        }
      } else if (fix && readiness.code === 'DOCKER_NOT_WINDOWS_MODE') {
        // Auto-create daemon.json for standalone Docker Engine
        results.push('Docker: running in Linux mode. Attempting to fix by creating daemon.json...');
        try {
          const fixScript = [
            '$dir = "C:\\ProgramData\\docker\\config"',
            'if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
            '$f = Join-Path $dir "daemon.json"',
            'if (Test-Path $f) {',
            '  $existing = Get-Content $f -Raw | ConvertFrom-Json',
            '  if (-not $existing.hosts) {',
            '    $existing | Add-Member -NotePropertyName hosts -NotePropertyValue @("npipe://")',
            '  } elseif ($existing.hosts -notcontains "npipe://") {',
            '    $existing.hosts = @($existing.hosts) + "npipe://"',
            '  }',
            '  [System.IO.File]::WriteAllText($f, ($existing | ConvertTo-Json -Depth 5), [System.Text.UTF8Encoding]::new($false))',
            '} else {',
            '  [System.IO.File]::WriteAllText($f, \'{"hosts":["npipe://"]}\', [System.Text.UTF8Encoding]::new($false))',
            '}',
            'Restart-Service docker',
          ].join('\n');
          const encoded = Buffer.from(fixScript, 'utf16le').toString('base64');
          const elevateCmd =
            `Start-Process -FilePath powershell.exe -Verb RunAs -Wait ` +
            `-ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}')`;
          await pm.exec('powershell.exe', ['-NoProfile', '-Command', elevateCmd], { timeoutMs: 30_000 });
          // Verify fix worked
          const nowOk = await docker.checkReadiness();
          if (nowOk.ok) {
            results.push('Docker: daemon.json created and service restarted. Windows containers mode now active.');
          } else {
            results.push('Docker: daemon.json created but mode still reports non-Windows. Manual restart may be required (net stop docker && net start docker).');
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push(`Docker: daemon.json fix failed (${msg}). Create manually:`);
          results.push('  Path: C:\\ProgramData\\docker\\config\\daemon.json');
          results.push('  Content: {"hosts":["npipe://"]}');
          results.push('  Then: net stop docker && net start docker');
        }
      } else if (readiness.code === 'DOCKER_NOT_ACCESSIBLE') {
        results.push('Docker: service running but API not accessible (permission denied)');
        results.push('  Run as admin, or create docker-users group:');
        results.push('  net localgroup docker-users /add');
        results.push('  net localgroup docker-users "%USERDOMAIN%\\%USERNAME%" /add');
        results.push('  net stop docker && net start docker');
      } else {
        results.push(`Docker: ${readiness.message}`);
      }

      // Check BC image cached (only if Docker API is accessible)
      if (readiness.ok) {
        const bcImage = 'mcr.microsoft.com/businesscentral:ltsc2022';
        const hasImage = await docker.hasImage(bcImage);
        results.push(`BC Image (ltsc2022): ${hasImage ? 'cached locally' : 'not cached (will be pulled on first container creation)'}`);
      } else {
        results.push('BC Image: unable to check (Docker API not accessible)');
      }
      return toolOk(results.join('\n'));
    },
  );
}
