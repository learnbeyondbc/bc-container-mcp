/**
 * MCP tools for container creation profiles: save, load, list, delete.
 *
 * Profiles are reusable presets for container creation parameters.
 * They persist in %APPDATA%\bc-container-mcp\profiles.json.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ProfileStore } from '../stores/profileStore.js';
import { toolOk, toolError } from './shared.js';
import type { Logger } from '../logger.js';

export function registerProfileTools(
  server: McpServer,
  profiles: ProfileStore,
  logger: Logger,
) {
  // ── save_profile ──────────────────────────────────────────────────────────

  server.tool(
    'save_profile',
    'Save a container creation profile. Profiles store memory, isolation, auth, country, DNS, and license path as a reusable preset.',
    {
      name: z.string().describe('Profile name (unique identifier)'),
      memory: z.string().optional().describe('Memory limit (e.g., 8G, 16G)'),
      isolation: z.enum(['hyperv', 'process']).optional().describe('Container isolation mode'),
      auth: z.enum(['NavUserPassword', 'Windows', 'UserPassword']).optional().describe('Authentication mode'),
      country: z.string().optional().describe('Country code (e.g., au, us, w1)'),
      dns: z.string().optional().describe('Custom DNS server'),
      licensePath: z.string().optional().describe('Path to license file to auto-import'),
    },
    async (args) => {
      logger.info({ operation: 'save_profile', name: args.name }, 'Saving profile');
      try {
        profiles.save({
          name: args.name,
          memory: args.memory,
          isolation: args.isolation,
          auth: args.auth,
          country: args.country,
          dns: args.dns,
          licensePath: args.licensePath,
          createdAt: new Date().toISOString(),
        });
        return toolOk(`Profile "${args.name}" saved.`);
      } catch (err) {
        return toolError('save_profile', err, logger, { name: args.name });
      }
    },
  );

  // ── load_profile ──────────────────────────────────────────────────────────

  server.tool(
    'load_profile',
    'Load a saved container creation profile. Returns the stored settings which can be passed to create_container.',
    {
      name: z.string().describe('Profile name to load'),
    },
    async ({ name }) => {
      logger.info({ operation: 'load_profile', name }, 'Loading profile');
      try {
        const profile = profiles.get(name);
        if (!profile) {
          return {
            content: [{ type: 'text' as const, text: `Profile "${name}" not found. Use list_profiles to see available profiles.` }],
            isError: true as const,
          };
        }

        const lines: string[] = [`Profile: ${profile.name}`];
        if (profile.memory) lines.push(`  memory: ${profile.memory}`);
        if (profile.isolation) lines.push(`  isolation: ${profile.isolation}`);
        if (profile.auth) lines.push(`  auth: ${profile.auth}`);
        if (profile.country) lines.push(`  country: ${profile.country}`);
        if (profile.dns) lines.push(`  dns: ${profile.dns}`);
        if (profile.licensePath) lines.push(`  licensePath: ${profile.licensePath}`);
        lines.push(`  created: ${profile.createdAt}`);

        return toolOk(lines.join('\n'));
      } catch (err) {
        return toolError('load_profile', err, logger, { name });
      }
    },
  );

  // ── list_profiles ─────────────────────────────────────────────────────────

  server.tool(
    'list_profiles',
    'List all saved container creation profiles.',
    {},
    async () => {
      logger.info({ operation: 'list_profiles' }, 'Listing profiles');
      try {
        const all = profiles.list();
        if (all.length === 0) {
          return toolOk('No profiles saved. Use save_profile to create one.');
        }

        const lines = all.map((p) => {
          const parts = [p.name];
          if (p.country) parts.push(p.country);
          if (p.memory) parts.push(p.memory);
          if (p.isolation) parts.push(p.isolation);
          return parts.join(' | ');
        });

        return toolOk(`${all.length} profile(s):\n${lines.join('\n')}`);
      } catch (err) {
        return toolError('list_profiles', err, logger, {});
      }
    },
  );

  // ── delete_profile ────────────────────────────────────────────────────────

  server.tool(
    'delete_profile',
    'Delete a saved container creation profile.',
    {
      name: z.string().describe('Profile name to delete'),
    },
    async ({ name }) => {
      logger.info({ operation: 'delete_profile', name }, 'Deleting profile');
      try {
        const deleted = profiles.delete(name);
        if (!deleted) {
          return {
            content: [{ type: 'text' as const, text: `Profile "${name}" not found.` }],
            isError: true as const,
          };
        }
        return toolOk(`Profile "${name}" deleted.`);
      } catch (err) {
        return toolError('delete_profile', err, logger, { name });
      }
    },
  );
}
