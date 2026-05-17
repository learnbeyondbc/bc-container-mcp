/**
 * MCP tools for BC operations: publish, license, users, database, test toolkit.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BcService } from '../bc/bcService.js';
import { DockerCli } from '../docker/dockerCli.js';
import { sanitizeName, toolOk, toolError } from './shared.js';
import type { Logger } from '../logger.js';

export function registerOperationTools(
  server: McpServer,
  bc: BcService,
  docker: DockerCli,
  logger: Logger,
) {
  // ── publish_app ───────────────────────────────────────────────────────────────

  server.tool(
    'publish_app',
    'Publish an .app file to a BC container (chunked base64 transfer, Hyper-V compatible)',
    {
      containerName: z.string().describe('Target container name'),
      appPath: z.string().describe('Full path to the .app file on the host'),
      skipVerification: z.boolean().default(true).describe('Skip app signature verification'),
      syncMode: z.enum(['Add', 'Clean', 'Development', 'ForceSync']).default('ForceSync'),
      install: z.boolean().default(true).describe('Install the app after publishing'),
      upgrade: z.boolean().default(true).describe('Try data upgrade if install fails'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'publish_app', container: safeName, appPath: args.appPath }, 'Publishing app');
      try {
        const result = await bc.publishApp(safeName, args.appPath, {
          skipVerification: args.skipVerification,
          syncMode: args.syncMode,
          install: args.install,
          upgrade: args.upgrade,
        });
        return toolOk(result);
      } catch (err) {
        return toolError('publish_app', err, logger, { container: safeName, appPath: args.appPath });
      }
    },
  );

  // ── upload_license ────────────────────────────────────────────────────────────

  server.tool(
    'upload_license',
    'Import a .flf/.bclicense file into a BC container and restart the service tier',
    {
      containerName: z.string().describe('Target container name'),
      licensePath: z.string().describe('Full path to the license file on the host'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'upload_license', container: safeName }, 'Uploading license');
      try {
        const result = await bc.uploadLicense(safeName, args.licensePath);
        return toolOk(result);
      } catch (err) {
        return toolError('upload_license', err, logger, { container: safeName });
      }
    },
  );

  // ── add_user ──────────────────────────────────────────────────────────────────

  server.tool(
    'add_user',
    'Add a BC user with a permission set to a container',
    {
      containerName: z.string().describe('Target container name'),
      username: z.string().describe('Username for the new user'),
      password: z.string().describe('Password for the new user'),
      permissionSet: z.string().default('SUPER').describe('Permission set ID (e.g., SUPER, D365 FULL ACCESS)'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'add_user', container: safeName, username: args.username, permissionSet: args.permissionSet }, 'Adding user');

      // Validate password complexity (BC requirement)
      const pw = args.password;
      if (pw.length < 8 || !/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/[0-9]/.test(pw)) {
        return {
          content: [{ type: 'text' as const, text: 'Password does not meet BC complexity requirements. Must be at least 8 characters with at least one uppercase letter, one lowercase letter, and one digit.' }],
          isError: true as const,
        };
      }

      try {
        const result = await bc.addUser(safeName, args.username, args.password, args.permissionSet);
        let webClientUrl = '';
        try { webClientUrl = `\nLogin at: ${await bc.getWebClientUrl(safeName)}`; } catch { /* non-critical */ }
        return toolOk(result + webClientUrl);
      } catch (err) {
        return toolError('add_user', err, logger, { container: safeName, username: args.username });
      }
    },
  );

  // ── add_test_users ────────────────────────────────────────────────────────────

  server.tool(
    'add_test_users',
    'Create standard test users (ESSENTIAL, PREMIUM, TEAMMEMBER) with password P@ssw0rd',
    {
      containerName: z.string().describe('Target container name'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'add_test_users', container: safeName }, 'Adding test users');
      try {
        const result = await bc.addTestUsers(safeName);
        return toolOk(result);
      } catch (err) {
        return toolError('add_test_users', err, logger, { container: safeName });
      }
    },
  );

  // ── backup_database ───────────────────────────────────────────────────────────

  server.tool(
    'backup_database',
    'Backup the BC database to a .bak file on the host (auto-detects SQL Express for compression)',
    {
      containerName: z.string().describe('Target container name'),
      backupPath: z.string().describe('Full path on host to save the .bak file'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'backup_database', container: safeName, backupPath: args.backupPath }, 'Backing up database');
      try {
        const result = await bc.backupDatabase(safeName, args.backupPath);
        return toolOk(result);
      } catch (err) {
        return toolError('backup_database', err, logger, { container: safeName });
      }
    },
  );

  // ── restore_database ──────────────────────────────────────────────────────────

  server.tool(
    'restore_database',
    'Restore a .bak file into a BC container (destructive - REPLACES current database)',
    {
      containerName: z.string().describe('Target container name'),
      backupPath: z.string().describe('Full path to the .bak file on the host'),
      confirmDataLoss: z.boolean().describe('Must be true to confirm data replacement'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'restore_database', container: safeName }, 'Restoring database');
      try {
        const result = await bc.restoreDatabase(safeName, args.backupPath, args.confirmDataLoss);
        return toolOk(result);
      } catch (err) {
        return toolError('restore_database', err, logger, { container: safeName });
      }
    },
  );

  // ── install_test_toolkit ──────────────────────────────────────────────────────

  server.tool(
    'install_test_toolkit',
    'Install the BC Test Toolkit apps into a container',
    {
      containerName: z.string().describe('Target container name'),
      scope: z.enum(['framework', 'full']).default('framework').describe('framework = core libs only, full = all test apps'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'install_test_toolkit', container: safeName, scope: args.scope }, 'Installing test toolkit');
      try {
        const result = await bc.installTestToolkit(safeName, args.scope);
        return toolOk(result);
      } catch (err) {
        return toolError('install_test_toolkit', err, logger, { container: safeName });
      }
    },
  );

  // ── list_extensions ───────────────────────────────────────────────────────────

  server.tool(
    'list_extensions',
    'List all published extensions in a BC container',
    {
      containerName: z.string().describe('Target container name'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'list_extensions', container: safeName }, 'Listing extensions');
      try {
        const result = await bc.listExtensions(safeName);
        return toolOk(result);
      } catch (err) {
        return toolError('list_extensions', err, logger, { container: safeName });
      }
    },
  );

  // ── wait_for_ready ────────────────────────────────────────────────────────────

  server.tool(
    'wait_for_ready',
    'Wait for a BC container to become healthy and responsive',
    {
      containerName: z.string().describe('Target container name'),
      timeoutSeconds: z.number().default(600).describe('Maximum wait time in seconds (default 10 minutes, BC typically needs 3-8 minutes)'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'wait_for_ready', container: safeName, timeoutSeconds: args.timeoutSeconds }, 'Waiting for container to be ready');
      try {
        const result = await bc.waitForReady(safeName, args.timeoutSeconds * 1000);

        // If result indicates timeout (not an error, just not ready yet), return helpful status
        if (result.includes('did not become ready')) {
          // Grab last few log lines so agent knows what's happening
          let lastLogs = '';
          try {
            lastLogs = await docker.getLogs(safeName, 5);
          } catch { /* ignore */ }
          const statusMsg = [
            result,
            '',
            lastLogs ? `Latest progress:\n${lastLogs}` : '',
            '',
            'The container is likely still initializing (downloading artifacts or starting services).',
            'Call wait_for_ready again to continue polling, or use get_logs to check progress.',
          ].filter(Boolean).join('\n');
          return toolOk(statusMsg);
        }
        // Surface useful info so the agent doesn't need follow-up questions
        let webUrl = '';
        try { webUrl = await bc.getWebClientUrl(safeName); } catch { /* non-critical */ }

        const readyMsg = [
          result,
          '',
          webUrl ? `🌐 Web Client: ${webUrl}` : '',
          `🔐 Username: admin (use show_defaults to see password)`,
          '',
          `IMPORTANT: Call setup_networking for "${safeName}" now to configure the hosts file and SSL certificate. The web client will show "connection not private" until this is done.`,
        ].filter(Boolean).join('\n');
        return toolOk(readyMsg);
      } catch (err) {
        return toolError('wait_for_ready', err, logger, { container: safeName });
      }
    },
  );

  // ── update_user ───────────────────────────────────────────────────────────────

  server.tool(
    'update_user',
    'Update an existing BC user password or permissions in a container',
    {
      containerName: z.string().describe('Target container name'),
      username: z.string().describe('Username to update'),
      password: z.string().optional().describe('New password (must meet BC complexity: 8+ chars, uppercase, lowercase, digit)'),
      permissionSet: z.string().optional().describe('Permission set ID to add (e.g., SUPER, D365 FULL ACCESS)'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'update_user', container: safeName, username: args.username }, 'Updating user');

      // Validate password if provided
      if (args.password) {
        const pw = args.password;
        if (pw.length < 8 || !/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/[0-9]/.test(pw)) {
          return {
            content: [{ type: 'text' as const, text: 'Password does not meet BC complexity requirements. Must be at least 8 characters with at least one uppercase letter, one lowercase letter, and one digit.' }],
            isError: true as const,
          };
        }
      }

      try {
        const result = await bc.updateUser(safeName, args.username, args.password, args.permissionSet);
        let webClientUrl = '';
        try { webClientUrl = `\nLogin at: ${await bc.getWebClientUrl(safeName)}`; } catch { /* non-critical */ }
        return toolOk(result + webClientUrl);
      } catch (err) {
        return toolError('update_user', err, logger, { container: safeName, username: args.username });
      }
    },
  );
}