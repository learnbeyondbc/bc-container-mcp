/**
 * MCP tools for container networking: web client URL, hosts file, SSL cert.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DockerCli } from '../docker/dockerCli.js';
import { ContainerExec } from '../docker/containerExec.js';
import { ProcessManager } from '../process/processManager.js';
import { sanitizeName, toolOk, toolError } from './shared.js';
import type { Logger } from '../logger.js';

export function registerNetworkingTools(
  server: McpServer,
  docker: DockerCli,
  containerExec: ContainerExec,
  pm: ProcessManager,
  logger: Logger,
) {
  // ── get_webclient_url ─────────────────────────────────────────────────────

  server.tool(
    'get_webclient_url',
    'Get the BC web client URL for a container. The URL uses the container hostname and requires networking to be configured (hosts file + SSL cert).',
    {
      containerName: z.string().describe('Container name'),
    },
    async ({ containerName }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'get_webclient_url', container: safeName }, 'Building web client URL');
      try {
        const serverInstance = await containerExec.getServerInstance(safeName);
        const url = `https://${safeName}/${serverInstance}/`;
        const ip = await docker.getContainerIp(safeName);
        return toolOk(
          `Web Client URL: ${url}\n` +
          `Container IP: ${ip}\n\n` +
          `If the browser cannot reach this URL, run setup_networking to configure the hosts file and install the SSL certificate.`,
        );
      } catch (err) {
        return toolError('get_webclient_url', err, logger, { container: safeName });
      }
    },
  );

  // ── setup_networking ──────────────────────────────────────────────────────

  server.tool(
    'setup_networking',
    'Configure host networking for a BC container: updates the Windows hosts file with the container IP and installs the container SSL certificate into the Trusted Root store. Requires Administrator elevation (UAC prompt will appear).',
    {
      containerName: z.string().describe('Container name'),
      hostsOnly: z.boolean().default(false).describe('If true, only update the hosts file without installing the SSL certificate'),
    },
    async ({ containerName, hostsOnly }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'setup_networking', container: safeName, hostsOnly }, 'Configuring networking');
      try {
        const ip = await docker.getContainerIp(safeName);
        const results: string[] = [];

        // Build the elevated PowerShell script
        const scriptParts: string[] = [];

        // Part 1: Update hosts file
        scriptParts.push(
          `$h = 'C:\\Windows\\System32\\drivers\\etc\\hosts';`,
          `$lines = @(Get-Content $h | Where-Object { $_ -notmatch '\\s${safeName}$' });`,
          `$lines += '${ip}  ${safeName}';`,
          `Set-Content $h ($lines -join [Environment]::NewLine) -Encoding ASCII;`,
        );

        // Part 2: Install SSL certificate (unless hostsOnly)
        // Extract cert from inside the container via docker exec (works with all isolation modes).
        // The cert lives at C:\Run\certificate.cer or fallback to wildcard search.
        const thumbprintFile = `C:\\Windows\\Temp\\bc-mcp-cert-${safeName}.txt`;
        if (!hostsOnly) {
          // Extract cert as base64 from container
          const extractCmd = [
            `$certPath = if (Test-Path 'C:\\Run\\certificate.cer') { 'C:\\Run\\certificate.cer' }`,
            `  elseif (Test-Path 'C:\\ssl\\cert.cer') { 'C:\\ssl\\cert.cer' }`,
            `  else { (Get-ChildItem C:\\Run -Filter *.cer -ErrorAction SilentlyContinue | Select-Object -First 1).FullName };`,
            `if (-not $certPath -or -not (Test-Path $certPath)) { throw 'No certificate found in container' };`,
            `[Convert]::ToBase64String([IO.File]::ReadAllBytes($certPath))`,
          ].join(' ');

          let certB64 = '';
          try {
            certB64 = (await docker.run(['exec', safeName, 'powershell', '-Command', extractCmd], 15_000)).trim();
          } catch (extractErr) {
            const msg = extractErr instanceof Error ? extractErr.message : String(extractErr);
            results.push(`⚠️ Could not extract SSL certificate from container: ${msg}`);
            results.push(`  The container may still be initializing. Try again after wait_for_ready completes.`);
          }

          if (certB64) {
            // Write cert to temp file and import via elevated PowerShell
            const certTempPath = `$env:TEMP\\${safeName}.cer`;
            scriptParts.push(
              `$certBytes = [Convert]::FromBase64String('${certB64}');`,
              `[IO.File]::WriteAllBytes('${certTempPath}', $certBytes);`,
              `$imported = Import-Certificate -FilePath '${certTempPath}' -CertStoreLocation Cert:\\LocalMachine\\Root;`,
              `$thumbprint = $imported.Thumbprint;`,
              `$verify = Get-ChildItem Cert:\\LocalMachine\\Root\\$thumbprint -ErrorAction SilentlyContinue;`,
              `if (-not $verify) { throw 'Certificate import failed: not found in Trusted Root after import' };`,
              `Set-Content '${thumbprintFile}' $thumbprint;`,
              `Remove-Item '${certTempPath}' -Force;`,
            );
          }
        }

        const fullScript = scriptParts.join('\n');
        const encoded = Buffer.from(fullScript, 'utf16le').toString('base64');

        // Run elevated using -EncodedCommand to avoid all escaping issues
        const elevateCmd =
          `Start-Process -FilePath powershell.exe -Verb RunAs -Wait ` +
          `-ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}')`;
        await pm.exec(
          'powershell.exe',
          ['-NoProfile', '-Command', elevateCmd],
          { timeoutMs: 60_000 },
        );

        results.push(`Hosts file updated: ${ip}  ${safeName}`);
        if (!hostsOnly) {
          // Read thumbprint from temp file written by the elevated process
          try {
            const readThumb = `Get-Content '${thumbprintFile}' -ErrorAction Stop; Remove-Item '${thumbprintFile}' -Force`;
            const thumbResult = await pm.exec('powershell.exe', ['-NoProfile', '-Command', readThumb], { timeoutMs: 5_000 });
            const thumbprint = thumbResult.trim();
            if (thumbprint && /^[A-Fa-f0-9]{20,}$/.test(thumbprint)) {
              results.push(`SSL certificate installed to Trusted Root (thumbprint: ${thumbprint.substring(0, 8)}...)`);
            } else {
              throw new Error('No thumbprint');
            }
          } catch {
            // Fallback: verify from non-elevated context (may work if user has read access to cert store)
            try {
              const verifyCmd = `Get-ChildItem Cert:\\LocalMachine\\Root | Where-Object { $_.Subject -like '*${safeName}*' } | Select-Object -First 1 -ExpandProperty Thumbprint`;
              const verifyResult = await pm.exec('powershell.exe', ['-NoProfile', '-Command', verifyCmd], { timeoutMs: 10_000 });
              if (verifyResult.trim()) {
                results.push(`SSL certificate installed to Trusted Root (verified: ${verifyResult.trim().substring(0, 8)}...)`);
              } else {
                results.push(`⚠️ SSL certificate may NOT be installed. Could not verify in Trusted Root store.`);
                results.push(`  This can happen with Hyper-V isolation. Workaround:`);
                  results.push(`  1. Run: docker exec ${safeName} powershell -Command "[Convert]::ToBase64String([IO.File]::ReadAllBytes('C:\\Run\\certificate.cer'))"`);
                results.push(`  2. Save the base64 output to a .cer file and install manually via certmgr.msc`);
              }
            } catch {
              results.push(`⚠️ SSL certificate import was attempted but could not be verified.`);
              results.push(`  If the browser shows an SSL error, install the certificate manually.`);
            }
          }
        }

        // Verify web client URL
        const serverInstance = await containerExec.getServerInstance(safeName);
        results.push(`\nWeb client URL: https://${safeName}/${serverInstance}/`);

        return toolOk(results.join('\n'));
      } catch (err) {
        return toolError('setup_networking', err, logger, { container: safeName });
      }
    },
  );
}
