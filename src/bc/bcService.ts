/**
 * BC-specific container operations — publish, license, users, database, test toolkit.
 *
 * Ported from bc-docker-manager VS Code extension (src/docker/bcContainerService.ts).
 * All interactive VS Code dialogs replaced with explicit parameters.
 * All file transfers use chunked base64 (Hyper-V compatible).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ContainerExec } from '../docker/containerExec.js';
import { FileTransfer } from '../docker/fileTransfer.js';
import { DockerCli } from '../docker/dockerCli.js';
import { AppError, ErrorCode } from '../errors.js';
import type { Logger } from '../logger.js';

const CONTAINER_TEMP = 'C:\\run\\my';

export class BcService {
  constructor(
    private readonly containerExec: ContainerExec,
    private readonly fileTransfer: FileTransfer,
    private readonly docker: DockerCli,
    private readonly logger: Logger,
  ) {}

  // ── Publish App ───────────────────────────────────────────────────────────

  /**
   * Publish an .app file to a BC container.
   *
   * Steps: ensure temp dir → transfer file → Publish-NAVApp → Sync-NAVApp →
   * Install or Upgrade → cleanup temp file.
   */
  async publishApp(
    containerName: string,
    hostAppPath: string,
    opts: {
      skipVerification?: boolean;
      syncMode?: 'Add' | 'Clean' | 'Development' | 'ForceSync';
      install?: boolean;
      upgrade?: boolean;
    } = {},
  ): Promise<string> {
    if (!fs.existsSync(hostAppPath)) {
      throw new AppError(ErrorCode.PATH_VALIDATION_FAILED, `App file not found: ${hostAppPath}`);
    }

    const fileName = path.basename(hostAppPath);
    const containerPath = `${CONTAINER_TEMP}\\${fileName}`;
    const ep = ContainerExec.escapePsPath(containerPath);

    // Ensure temp directory exists
    await this.containerExec.exec(
      containerName,
      `if (!(Test-Path '${CONTAINER_TEMP}')) { New-Item -Path '${CONTAINER_TEMP}' -ItemType Directory -Force | Out-Null }`,
    );

    // Transfer file to container
    this.logger.info({ containerName, fileName }, 'Transferring app to container');
    await this.fileTransfer.writeFile(containerName, hostAppPath, containerPath);

    // Publish
    const serverInstance = await this.containerExec.getServerInstance(containerName);
    const skipVerify = opts.skipVerification !== false ? '-SkipVerification' : '';

    await this.containerExec.execNav(
      containerName,
      `Publish-NAVApp -ServerInstance '${serverInstance}' -Path '${ep}' ${skipVerify}`,
      300_000,
    );

    // Sync and install/upgrade
    const syncMode = opts.syncMode ?? 'ForceSync';
    const result = await this._syncAndInstall(containerName, serverInstance, ep, syncMode, opts);

    // Cleanup
    await this.containerExec.exec(
      containerName,
      `Remove-Item -Path '${ep}' -Force -ErrorAction SilentlyContinue`,
    ).catch(() => {});

    this.logger.info({ containerName, fileName }, 'App published successfully');
    return result || `App "${fileName}" published to "${containerName}"`;
  }

  private async _syncAndInstall(
    containerName: string,
    serverInstance: string,
    appPath: string,
    syncMode: string,
    opts: { install?: boolean; upgrade?: boolean },
  ): Promise<string> {
    try {
      const appInfoRaw = await this.containerExec.execNav(
        containerName,
        `Get-NAVAppInfo -Path '${appPath}' | ConvertTo-Json -Depth 1`,
      );
      const info = JSON.parse(appInfoRaw);
      const appName = info.Name || info.name;
      const appVersion = info.Version || info.version;

      if (appName && appVersion) {
        await this.containerExec.execNav(
          containerName,
          `Sync-NAVApp -ServerInstance '${serverInstance}' -Name '${appName}' -Version '${appVersion}' -Mode ${syncMode}`,
          120_000,
        );

        if (opts.install !== false) {
          try {
            await this.containerExec.execNav(
              containerName,
              `Install-NAVApp -ServerInstance '${serverInstance}' -Name '${appName}' -Version '${appVersion}' -Force`,
              120_000,
            );
          } catch {
            // Install fails on upgrade — try data upgrade instead
            if (opts.upgrade !== false) {
              try {
                await this.containerExec.execNav(
                  containerName,
                  `Start-NAVAppDataUpgrade -ServerInstance '${serverInstance}' -Name '${appName}' -Version '${appVersion}' -Force`,
                  120_000,
                );
              } catch { /* app may already be latest */ }
            }
          }
        }

        return `Published ${appName} v${appVersion}`;
      }
    } catch { /* could not parse app info — publish succeeded, sync manually */ }

    return '';
  }

  // ── Upload License ────────────────────────────────────────────────────────

  async uploadLicense(containerName: string, hostLicensePath: string): Promise<string> {
    if (!fs.existsSync(hostLicensePath)) {
      throw new AppError(ErrorCode.PATH_VALIDATION_FAILED, `License file not found: ${hostLicensePath}`);
    }

    const fileName = path.basename(hostLicensePath);
    const containerPath = `${CONTAINER_TEMP}\\${fileName}`;
    const ep = ContainerExec.escapePsPath(containerPath);

    // Ensure temp dir + transfer
    await this.containerExec.exec(
      containerName,
      `if (!(Test-Path '${CONTAINER_TEMP}')) { New-Item -Path '${CONTAINER_TEMP}' -ItemType Directory -Force | Out-Null }`,
    );
    await this.fileTransfer.writeFile(containerName, hostLicensePath, containerPath);

    const serverInstance = await this.containerExec.getServerInstance(containerName);

    // Import license
    await this.containerExec.execNav(
      containerName,
      `Import-NAVServerLicense -ServerInstance '${serverInstance}' -LicenseFile '${ep}' -Database NavDatabase -Force`,
      60_000,
    );

    // Restart service tier
    await this.containerExec.execNav(
      containerName,
      `Restart-NAVServerInstance -ServerInstance '${serverInstance}' -Force`,
      120_000,
    );

    // Cleanup
    await this.containerExec.exec(
      containerName,
      `Remove-Item -Path '${ep}' -Force -ErrorAction SilentlyContinue`,
    ).catch(() => {});

    this.logger.info({ containerName, fileName }, 'License imported and service restarted');
    return `License "${fileName}" imported. Service tier restarted.`;
  }

  // ── User Management ───────────────────────────────────────────────────────

  async addUser(
    containerName: string,
    username: string,
    password: string,
    permissionSet = 'SUPER',
  ): Promise<string> {
    const serverInstance = await this.containerExec.getServerInstance(containerName);
    // Escape single quotes for PS single-quoted strings. Password handled via SecureString.
    const escapedPw = password.replace(/'/g, "''");
    const escapedUser = username.replace(/'/g, "''");

    try {
      await this.containerExec.execNav(
        containerName,
        [
          `$pw = ConvertTo-SecureString '${escapedPw}' -AsPlainText -Force;`,
          `New-NAVServerUser -ServerInstance '${serverInstance}' -UserName '${escapedUser}' -Password $pw -FullName '${escapedUser}' -State Enabled -ErrorAction Stop;`,
          `New-NAVServerUserPermissionSet -ServerInstance '${serverInstance}' -UserName '${escapedUser}' -PermissionSetId '${permissionSet}' -ErrorAction Stop`,
        ].join(' '),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      // Idempotent: treat "already exists" or "already been assigned" as success
      if (msg.includes('already exists') || msg.includes('already been assigned')) {
        this.logger.info({ containerName, username }, 'User already exists, skipping creation');
        return `User "${username}" already exists in "${containerName}". To change their password, use update_user.`;
      }
      throw err;
    }

    this.logger.info({ containerName, username, permissionSet }, 'User added');
    return `User "${username}" added with ${permissionSet} permissions`;
  }

  async addTestUsers(containerName: string): Promise<string> {
    const testUsers = [
      { name: 'ESSENTIAL', permission: 'SUPER' },
      { name: 'PREMIUM', permission: 'SUPER' },
      { name: 'TEAMMEMBER', permission: 'D365 TEAM MEMBER' },
    ];

    const serverInstance = await this.containerExec.getServerInstance(containerName);
    const results: string[] = [];

    for (const user of testUsers) {
      try {
        await this.containerExec.execNav(
          containerName,
          [
            `$pw = ConvertTo-SecureString 'P@ssw0rd' -AsPlainText -Force;`,
            `New-NAVServerUser -ServerInstance '${serverInstance}' -UserName '${user.name}' -Password $pw -FullName '${user.name}' -State Enabled -ErrorAction Stop;`,
            `New-NAVServerUserPermissionSet -ServerInstance '${serverInstance}' -UserName '${user.name}' -PermissionSetId '${user.permission}' -ErrorAction Stop`,
          ].join(' '),
        );
        results.push(`added: ${user.name} (${user.permission})`);
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        if (msg.includes('already exists') || msg.includes('already been assigned')) {
          results.push(`skipped: ${user.name} (already exists)`);
        } else {
          results.push(`failed: ${user.name} - ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return `Test users created with password P@ssw0rd:\n${results.join('\n')}`;
  }

  // ── Database Backup & Restore ─────────────────────────────────────────────

  async backupDatabase(containerName: string, hostBackupPath: string): Promise<string> {
    const parentDir = path.dirname(hostBackupPath);
    if (!fs.existsSync(parentDir)) {
      throw new AppError(ErrorCode.PATH_VALIDATION_FAILED, `Backup directory does not exist: ${parentDir}`);
    }

    const containerBakPath = `C:\\temp\\${containerName}_backup.bak`;
    const { dbName } = await this.containerExec.getContainerInfo(containerName);

    // Detect SQL Express (no compression support) and create temp dir in parallel
    const [editionRaw] = await Promise.all([
      this.containerExec.exec(
        containerName,
        `(Invoke-Sqlcmd -Query "SELECT SERVERPROPERTY('EngineEdition') AS e").e`,
        15_000,
      ).catch(() => ''),
      this.containerExec.exec(
        containerName,
        `New-Item -Path 'C:\\temp' -ItemType Directory -Force -ErrorAction SilentlyContinue | Out-Null`,
        15_000,
      ).catch(() => {}),
    ]);

    const bakOptions = String(editionRaw).trim() === '4' ? 'WITH FORMAT' : 'WITH FORMAT, COMPRESSION';

    // Create backup
    await this.containerExec.exec(
      containerName,
      `Invoke-Sqlcmd -Query "BACKUP DATABASE [${dbName}] TO DISK='${containerBakPath}' ${bakOptions}"`,
      600_000,
    );

    // Transfer to host
    await this.fileTransfer.readFile(containerName, containerBakPath, hostBackupPath);

    // Cleanup
    await this.containerExec.exec(
      containerName,
      `Remove-Item -Path '${containerBakPath}' -Force -ErrorAction SilentlyContinue`,
    ).catch(() => {});

    const stats = fs.statSync(hostBackupPath);
    const sizeMB = (stats.size / (1024 * 1024)).toFixed(1);
    this.logger.info({ containerName, hostBackupPath, sizeMB }, 'Database backed up');
    return `Database "${dbName}" backed up to ${hostBackupPath} (${sizeMB} MB)`;
  }

  async restoreDatabase(
    containerName: string,
    hostBackupPath: string,
    confirmDataLoss = false,
  ): Promise<string> {
    if (!confirmDataLoss) {
      throw new AppError(
        ErrorCode.CONFIRMATION_REQUIRED,
        'Database restore will REPLACE the current database. Set confirmDataLoss=true to proceed.',
      );
    }

    if (!fs.existsSync(hostBackupPath)) {
      throw new AppError(ErrorCode.PATH_VALIDATION_FAILED, `Backup file not found: ${hostBackupPath}`);
    }

    const containerBakPath = `C:\\temp\\restore_${Date.now()}.bak`;
    const { serverInstance, dbName } = await this.containerExec.getContainerInfo(containerName);

    // Prepare temp dir + transfer backup
    await this.containerExec.exec(
      containerName,
      `New-Item -Path 'C:\\temp' -ItemType Directory -Force -ErrorAction SilentlyContinue | Out-Null`,
    );
    await this.fileTransfer.writeFile(containerName, hostBackupPath, containerBakPath);

    // Stop service tier
    await this.containerExec.execNav(
      containerName,
      `Set-NAVServerInstance -ServerInstance '${serverInstance}' -Stop`,
      60_000,
    );

    // Restore database
    await this.containerExec.exec(
      containerName,
      `Invoke-Sqlcmd -Query "ALTER DATABASE [${dbName}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; RESTORE DATABASE [${dbName}] FROM DISK='${containerBakPath}' WITH REPLACE; ALTER DATABASE [${dbName}] SET MULTI_USER"`,
      600_000,
    );

    // Start service tier
    await this.containerExec.execNav(
      containerName,
      `Set-NAVServerInstance -ServerInstance '${serverInstance}' -Start`,
      120_000,
    );

    // Cleanup
    await this.containerExec.exec(
      containerName,
      `Remove-Item -Path '${containerBakPath}' -Force -ErrorAction SilentlyContinue`,
    ).catch(() => {});

    this.logger.info({ containerName, hostBackupPath }, 'Database restored');
    return `Database "${dbName}" restored from ${path.basename(hostBackupPath)}. Service tier restarted.`;
  }

  // ── Test Toolkit ──────────────────────────────────────────────────────────

  async installTestToolkit(
    containerName: string,
    scope: 'framework' | 'full' = 'framework',
  ): Promise<string> {
    const serverInstance = await this.containerExec.getServerInstance(containerName);

    // Find test toolkit apps inside the container
    const appsJson = await this.containerExec.exec(
      containerName,
      [
        `$testAppsPath = 'C:\\TestToolkit';`,
        `if (!(Test-Path $testAppsPath)) { $testAppsPath = Get-ChildItem 'C:\\Applications\\TestToolkit' -Directory -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName }`,
        `if (!(Test-Path $testAppsPath)) { throw 'Test Toolkit apps not found in container' }`,
        `Get-ChildItem $testAppsPath -Filter *.app | Select-Object Name, FullName | ConvertTo-Json -Depth 1`,
      ].join(' '),
      30_000,
    );

    let apps: Array<{ Name: string; FullName: string }>;
    try {
      const parsed = JSON.parse(appsJson);
      apps = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      throw new AppError(ErrorCode.COMMAND_FAILED, 'Could not find test toolkit apps in container');
    }

    // Filter to framework-only if requested
    if (scope === 'framework') {
      const frameworkPrefixes = [
        'Microsoft_Any',
        'Microsoft_Library Assert',
        'Microsoft_Test Runner',
        'Microsoft_Library Variable Storage',
        'Microsoft_System Application Test Library',
        'Microsoft_Tests-TestLibraries',
      ];
      apps = apps.filter((a) => frameworkPrefixes.some((f) => a.Name.startsWith(f)));
    }

    // Publish each app - treat "already published" as success for idempotency
    let published = 0;
    const errors: string[] = [];
    for (const app of apps) {
      try {
        await this.containerExec.execNav(
          containerName,
          `Publish-NAVApp -ServerInstance '${serverInstance}' -Path '${app.FullName}' -SkipVerification -Install`,
          120_000,
        );
        published++;
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        if (msg.includes('already published') || msg.includes('already been published')) {
          published++; // already installed, count as success
        } else {
          errors.push(app.Name);
        }
      }
    }

    const msg = `Test Toolkit installed: ${published}/${apps.length} apps (${scope})`;
    if (errors.length > 0) return `${msg}\nFailed: ${errors.join(', ')}`;
    return msg;
  }

  // ── Event Log ─────────────────────────────────────────────────────────────

  async getEventLog(containerName: string, count = 50): Promise<string> {
    return this.containerExec.exec(
      containerName,
      [
        `Get-EventLog -LogName Application -Newest ${count}`,
        `-ErrorAction SilentlyContinue`,
        `| Where-Object { $_.Source -like 'MicrosoftDynamicsNavServer*' -or $_.Source -like 'MSSQL*' }`,
        `| Format-Table -AutoSize -Wrap TimeGenerated, EntryType, Source, Message`,
        `| Out-String -Width 200`,
      ].join(' '),
      60_000,
    );
  }

  // ── NST Settings ──────────────────────────────────────────────────────────

  async getNstSettings(containerName: string): Promise<Array<{ key: string; value: string }>> {
    const serverInstance = await this.containerExec.getServerInstance(containerName);
    const raw = await this.containerExec.execNav(
      containerName,
      `Get-NAVServerConfiguration -ServerInstance '${serverInstance}' | Select-Object KeyName, Value | ConvertTo-Json -Depth 1`,
      30_000,
    );

    try {
      let settings = JSON.parse(raw);
      if (!Array.isArray(settings)) settings = [settings];
      return settings.map((s: Record<string, string>) => ({
        key: s.KeyName ?? s.keyName ?? '',
        value: s.Value ?? s.value ?? '',
      }));
    } catch {
      throw new AppError(ErrorCode.COMMAND_FAILED, 'Could not read NST settings');
    }
  }

  async setNstSetting(containerName: string, keyName: string, keyValue: string, restart = false): Promise<string> {
    const serverInstance = await this.containerExec.getServerInstance(containerName);
    const escapedValue = keyValue.replace(/'/g, "''");

    await this.containerExec.execNav(
      containerName,
      `Set-NAVServerConfiguration -ServerInstance '${serverInstance}' -KeyName '${keyName}' -KeyValue '${escapedValue}'`,
    );

    if (restart) {
      await this.containerExec.execNav(
        containerName,
        `Restart-NAVServerInstance -ServerInstance '${serverInstance}' -Force`,
        120_000,
      );
      return `Setting "${keyName}" updated to "${keyValue}". Service tier restarted.`;
    }

    return `Setting "${keyName}" updated to "${keyValue}". Restart service tier for it to take effect.`;
  }

  // ── Extensions ────────────────────────────────────────────────────────────

  async listExtensions(containerName: string): Promise<string> {
    const serverInstance = await this.containerExec.getServerInstance(containerName);
    return this.containerExec.execNav(
      containerName,
      `Get-NAVAppInfo -ServerInstance '${serverInstance}' -TenantSpecificProperties | ` +
      `Select-Object Name, Publisher, Version, IsInstalled | ConvertTo-Json -Depth 2`,
      30_000,
    );
  }

  // ── Wait for Ready ────────────────────────────────────────────────────────

  async waitForReady(containerName: string, timeoutMs = 1_800_000): Promise<string> {
    const start = Date.now();
    const pollMs = 10_000;
    const fmt = '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}';
    let lastLogLine = '';

    while (Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, pollMs));
      const elapsed = Math.round((Date.now() - start) / 1000);

      try {
        const raw = await this.docker.run(['inspect', '-f', fmt, containerName], 10_000);
        const [state, health] = raw.trim().split('|');

        if (health === 'healthy') {
          return `Container "${containerName}" is ready (${elapsed}s)`;
        }

        if (state === 'exited' || state === 'dead') {
          return `Container "${containerName}" stopped before BC was ready (${elapsed}s). Check logs.`;
        }

        // No HEALTHCHECK on image - fall back to log-based detection
        if (health === 'no-healthcheck' && state === 'running') {
          try {
            const tail = await this.docker.run(['logs', '--tail', '5', containerName], 5_000);
            if (tail.includes('Ready for connections!') || tail.includes('Container setup complete')) {
              return `Container "${containerName}" is ready (${elapsed}s)`;
            }
          } catch { /* ignore */ }
        }
      } catch { /* container may not exist yet - still pulling image */ }

      // Show latest log line as progress indicator
      try {
        const line = (await this.docker.run(['logs', '--tail', '1', containerName], 5_000)).trim();
        if (line && line !== lastLogLine) {
          lastLogLine = line;
          this.logger.info({ container: containerName, elapsed }, line);
        }
      } catch { /* ignore */ }
    }

    const mins = Math.round(timeoutMs / 60_000);
    return `Container "${containerName}" did not become ready within ${mins} minutes. It may still be initialising - check logs.`;
  }

  // ── Compile AL App ────────────────────────────────────────────────────────

  /**
   * Compile an AL project inside a BC container using alc.exe.
   *
   * Flow: zip workspace on host, transfer into container, locate alc.exe
   * and symbol path, run compilation, stream output.app back to host.
   */
  async compileApp(
    containerName: string,
    hostProjectDir: string,
    outputDir: string,
  ): Promise<string> {
    if (!fs.existsSync(hostProjectDir)) {
      throw new AppError(ErrorCode.PATH_VALIDATION_FAILED, `Project directory not found: ${hostProjectDir}`);
    }
    if (!fs.existsSync(path.join(hostProjectDir, 'app.json'))) {
      throw new AppError(ErrorCode.PATH_VALIDATION_FAILED, `No app.json found in ${hostProjectDir}`);
    }
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    const containerProjectDir = `${CONTAINER_TEMP}\\alcproject`;
    const containerOutputApp = `${containerProjectDir}\\output.app`;
    const ep = ContainerExec.escapePsPath;

    // Transfer workspace into container
    this.logger.info({ containerName, hostProjectDir }, 'Transferring project to container');
    await this.fileTransfer.writeDir(containerName, hostProjectDir, containerProjectDir);

    // Locate alc.exe inside container
    const alcPath = (await this.containerExec.exec(
      containerName,
      `(Get-ChildItem 'C:\\Run' -Recurse -Filter 'alc.exe' -ErrorAction SilentlyContinue | Select-Object -First 1).FullName`,
      15_000,
    )).trim();

    if (!alcPath) {
      throw new AppError(ErrorCode.COMMAND_FAILED, 'alc.exe not found inside the container. Verify the BC image contains the AL compiler.');
    }

    // Locate symbols (.app files) directory
    const symbolPath = (await this.containerExec.exec(
      containerName,
      `$p = (Get-ChildItem 'C:\\Run\\*.app' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1).DirectoryName; if ($p) { $p } else { 'C:\\Run' }`,
      15_000,
    )).trim();

    // Run compilation
    this.logger.info({ containerName, alcPath, symbolPath }, 'Running alc.exe');
    const compileOutput = await this.containerExec.exec(
      containerName,
      `& '${ep(alcPath)}' /project:'${ep(containerProjectDir)}' /packagecachepath:'${ep(symbolPath)}' /out:'${ep(containerOutputApp)}' 2>&1 | Out-String`,
      300_000,
    );

    // Check if output.app exists
    const exists = (await this.containerExec.exec(
      containerName,
      `Test-Path '${ep(containerOutputApp)}'`,
      10_000,
    )).trim().toLowerCase();

    if (exists !== 'true') {
      // Cleanup project dir
      await this.containerExec.exec(
        containerName,
        `Remove-Item -Path '${ep(containerProjectDir)}' -Recurse -Force -ErrorAction SilentlyContinue`,
      ).catch(() => {});
      throw new AppError(
        ErrorCode.COMMAND_FAILED,
        `Compilation failed. alc.exe output:\n${compileOutput}`,
      );
    }

    // Transfer output.app back to host
    const hostOutputPath = path.join(outputDir, 'output.app');
    await this.fileTransfer.readFile(containerName, containerOutputApp, hostOutputPath);

    // Cleanup container temp
    await this.containerExec.exec(
      containerName,
      `Remove-Item -Path '${ep(containerProjectDir)}' -Recurse -Force -ErrorAction SilentlyContinue`,
    ).catch(() => {});

    const stats = fs.statSync(hostOutputPath);
    const sizeKB = (stats.size / 1024).toFixed(1);
    this.logger.info({ containerName, hostOutputPath, sizeKB }, 'Compilation succeeded');
    return `Compilation succeeded. Output: ${hostOutputPath} (${sizeKB} KB)\n\nalc.exe output:\n${compileOutput}`;
  }

  // ── Web Client URL ─────────────────────────────────────────────────────────

  async getWebClientUrl(containerName: string): Promise<string> {
    const serverInstance = await this.containerExec.getServerInstance(containerName);
    return `https://${containerName}/${serverInstance}/`;
  }

  // ── Update User ────────────────────────────────────────────────────────────

  async updateUser(
    containerName: string,
    username: string,
    password?: string,
    permissionSet?: string,
  ): Promise<string> {
    const serverInstance = await this.containerExec.getServerInstance(containerName);
    const escapedUser = username.replace(/'/g, "''");
    const parts: string[] = [];

    if (password) {
      const escapedPw = password.replace(/'/g, "''");
      parts.push(
        `$pw = ConvertTo-SecureString '${escapedPw}' -AsPlainText -Force;`,
        `Set-NAVServerUser -ServerInstance '${serverInstance}' -UserName '${escapedUser}' -Password $pw -ErrorAction Stop;`,
      );
    }

    if (permissionSet) {
      parts.push(
        `New-NAVServerUserPermissionSet -ServerInstance '${serverInstance}' -UserName '${escapedUser}' -PermissionSetId '${permissionSet}' -ErrorAction SilentlyContinue`,
      );
    }

    if (parts.length === 0) {
      return 'No changes specified. Provide password or permissionSet to update.';
    }

    await this.containerExec.execNav(containerName, parts.join(' '));
    this.logger.info({ containerName, username, permissionSet }, 'User updated');

    const changes: string[] = [];
    if (password) changes.push('password changed');
    if (permissionSet) changes.push(`permission set: ${permissionSet}`);
    return `User "${username}" updated (${changes.join(', ')})`;
  }
}
