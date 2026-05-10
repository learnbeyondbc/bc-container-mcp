/**
 * MCP tools for user configuration: configure_defaults, show_defaults, reset_defaults.
 *
 * These tools manage developer preferences that persist across sessions in
 * %APPDATA%\bc-container-mcp\config.json.
 *
 * Priority chain (lowest to highest):
 *   built-in defaults < env vars < user config (this store) < per-call argument
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { UserConfigStore } from '../config/userConfigStore.js';
import { toolOk, toolError } from './shared.js';
import type { AppConfig } from '../types.js';
import type { Logger } from '../logger.js';

export function registerSettingsTools(
  server: McpServer,
  userConfig: UserConfigStore,
  config: AppConfig,
  logger: Logger,
) {
  // ── configure_defaults ────────────────────────────────────────────────────────

  server.tool(
    'configure_defaults',
    'Save your preferred BC container defaults (memory, country, auth, username, isolation). Settings persist across sessions in %APPDATA%\\bc-container-mcp\\config.json. Omit any field to leave it unchanged. Password is intentionally not persisted — use the DEFAULT_PASSWORD env var instead.',
    {
      memory:    z.string().optional().describe('Memory limit (e.g. "4G", "8G", "16G")'),
      country:   z.string().optional().describe('BC country code (e.g. "au", "us", "gb", "w1")'),
      auth:      z.enum(['NavUserPassword', 'Windows', 'UserPassword']).optional().describe('Authentication mode'),
      username:  z.string().optional().describe('Admin username (e.g. "admin")'),
      image:     z.string().optional().describe('Docker image reference'),
      isolation: z.enum(['hyperv', 'process']).optional().describe('Container isolation mode'),
    },
    async (args) => {
      logger.info({ operation: 'configure_defaults', updates: args }, 'Saving user defaults');
      try {
        const before = { ...userConfig.data };

        userConfig.save({
          memory:    args.memory,
          country:   args.country,
          auth:      args.auth,
          username:  args.username,
          image:     args.image,
          isolation: args.isolation,
        });

        const after = userConfig.data;
        const lines: string[] = [
          `Defaults saved to: ${userConfig.filePath}`,
          '',
          'Current effective defaults (env vars take precedence over these):',
          `  memory:    ${after.memory    ?? config.defaultMemory}${after.memory    ? '' : ' (built-in)'}`,
          `  country:   ${after.country   ?? config.defaultCountry}${after.country   ? '' : ' (built-in)'}`,
          `  auth:      ${after.auth      ?? config.defaultAuth}${after.auth      ? '' : ' (built-in)'}`,
          `  username:  ${after.username  ?? config.defaultUsername}${after.username  ? '' : ' (built-in)'}`,
          `  image:     ${after.image     ?? config.defaultImage}${after.image     ? '' : ' (built-in)'}`,
          `  isolation: ${after.isolation ?? config.defaultIsolation}${after.isolation ? '' : ' (built-in)'}`,
          `  password:  ${config.defaultPassword} (built-in — set DEFAULT_PASSWORD env var to override)`,
        ];

        // Highlight what changed
        const changed = Object.keys(args).filter((k) => {
          const key = k as keyof typeof args;
          return args[key] !== undefined && args[key] !== (before as Record<string, unknown>)[key];
        });
        if (changed.length > 0) {
          lines.push('');
          lines.push(`Changed: ${changed.join(', ')}`);
        }

        return toolOk(lines.join('\n'));
      } catch (err) {
        return toolError('configure_defaults', err, logger);
      }
    },
  );

  // ── show_defaults ─────────────────────────────────────────────────────────────

  server.tool(
    'show_defaults',
    'Show current effective defaults for BC container creation. Displays the resolved value for each setting.',
    {},
    async () => {
      logger.info({ operation: 'show_defaults' }, 'Showing defaults');
      const u = userConfig.data;

      const resolve = (userVal: string | undefined, envVal: string, label: string) => {
        if (userVal) return `${userVal}  (from ${label})`;
        return `${envVal}  (built-in / env var)`;
      };

      const lines: string[] = [
        userConfig.hasConfig
          ? `User config: ${userConfig.filePath}`
          : `No user config saved yet. Run configure_defaults to set your preferences.`,
        '',
        'Effective defaults for create_container:',
        `  memory:    ${resolve(u.memory,    config.defaultMemory,    'user config')}`,
        `  country:   ${resolve(u.country,   config.defaultCountry,   'user config')}`,
        `  auth:      ${resolve(u.auth,      config.defaultAuth,      'user config')}`,
        `  username:  ${resolve(u.username,  config.defaultUsername,  'user config')}`,
        `  image:     ${resolve(u.image,     config.defaultImage,     'user config')}`,
        `  isolation: ${resolve(u.isolation, config.defaultIsolation, 'user config')}`,
        `  password:  ${config.defaultPassword}  (built-in default — override with DEFAULT_PASSWORD env var)`,
        '',
        'These can all be overridden per-call when using create_container.',
      ];

      return toolOk(lines.join('\n'));
    },
  );

  // ── reset_defaults ────────────────────────────────────────────────────────────

  server.tool(
    'reset_defaults',
    'Remove all saved user preferences and revert to built-in defaults. This deletes %APPDATA%\\bc-container-mcp\\config.json.',
    {
      confirm: z.literal('yes').describe('Type "yes" to confirm reset'),
    },
    async ({ confirm }) => {
      if (confirm !== 'yes') {
        return toolOk('Reset cancelled. Pass confirm="yes" to proceed.');
      }
      logger.info({ operation: 'reset_defaults' }, 'Resetting user defaults');
      try {
        userConfig.reset();
        return toolOk('User defaults reset. Built-in defaults will be used from now on.');
      } catch (err) {
        return toolError('reset_defaults', err, logger);
      }
    },
  );
}
