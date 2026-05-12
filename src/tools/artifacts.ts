/**
 * MCP tools for BC artifact browsing: search, filter, and resolve artifact URLs.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BcArtifactsService, type BcArtifactType, type BcArtifactVersion } from '../registry/bcArtifactsService.js';
import { toolOk, toolError } from './shared.js';
import type { Logger } from '../logger.js';

export function registerArtifactTools(
  server: McpServer,
  artifacts: BcArtifactsService,
  logger: Logger,
) {
  // ── list_countries ──────────────────────────────────────────────────────────

  server.tool(
    'list_countries',
    'List all available BC localization country codes from the Microsoft CDN. Use these codes with create_container or search_artifacts.',
    {
      type: z.enum(['sandbox', 'onprem']).default('sandbox').describe('Artifact type'),
    },
    async ({ type }) => {
      logger.info({ operation: 'list_countries', type }, 'Listing available countries');
      try {
        const countries = await artifacts.getCountries(type as BcArtifactType);
        // Separate special entries from real country codes
        const special = countries.filter(c => ['base', 'core', 'platform'].includes(c));
        const real = countries.filter(c => !['base', 'core', 'platform'].includes(c));
        const lines = [
          `Available BC ${type} localizations (${real.length} countries):`,
          '',
          real.join(', '),
        ];
        if (special.length > 0) {
          lines.push('', `Special artifacts: ${special.join(', ')}`);
        }
        return toolOk(lines.join('\n'));
      } catch (err) {
        return toolError('list_countries', err, logger, { type });
      }
    },
  );

  // ── list_versions ───────────────────────────────────────────────────────────

  server.tool(
    'list_versions',
    'List available BC major versions for a country. Shows which BC versions (e.g., 15 through 28) have artifacts available for container creation.',
    {
      type: z.enum(['sandbox', 'onprem']).default('sandbox').describe('Artifact type'),
      country: z.string().default('w1').describe('Country code (e.g., w1, us, au)'),
    },
    async (args) => {
      const type = args.type as BcArtifactType;
      const country = args.country.toLowerCase();
      logger.info({ operation: 'list_versions', type, country }, 'Listing major versions');
      try {
        const majors = await artifacts.getMajorVersions(type, country);
        if (majors.length === 0) {
          return toolOk(`No artifacts found for ${type}/${country}. Check the country code with list_countries.`);
        }
        const lines = [
          `Available BC ${type} major versions for "${country}":`,
          '',
          majors.map(v => `BC ${v}`).join(', '),
          '',
          `Range: BC ${majors[0]} through BC ${majors[majors.length - 1]}`,
          `Use search_artifacts with majorVersion to see specific builds.`,
        ];
        return toolOk(lines.join('\n'));
      } catch (err) {
        return toolError('list_versions', err, logger, { type, country });
      }
    },
  );

  // ── search_artifacts ──────────────────────────────────────────────────────

  server.tool(
    'search_artifacts',
    'Search available BC artifacts from the Microsoft CDN. Filter by type (sandbox/onprem), country, and major version. Without a version filter, shows the latest build per major version. With a version filter, shows all builds for that major.',
    {
      type: z.enum(['sandbox', 'onprem']).default('sandbox').describe('Artifact type'),
      country: z.string().default('w1').describe('Country code (e.g., w1, us, au, gb, dk)'),
      version: z.number().optional().describe('Filter to a specific major BC version number (e.g., 24, 25, 26, 27, 28)'),
      limit: z.number().default(10).describe('Maximum number of results (default: 10, max: 50)'),
    },
    async (args) => {
      const type = args.type as BcArtifactType;
      const country = args.country.toLowerCase();
      const limit = Math.min(args.limit, 50);
      logger.info({ operation: 'search_artifacts', type, country, version: args.version }, 'Searching artifacts');

      try {
        let versions: BcArtifactVersion[];

        if (args.version !== undefined) {
          // Show all builds for the specified major version
          versions = await artifacts.getVersionsForMajor(type, country, args.version);
        } else {
          // Show latest build per major version for a quick overview
          versions = await artifacts.getLatestPerMajor(type, country);
        }

        if (versions.length === 0) {
          return toolOk(`No ${type} artifacts found for country "${country}"${args.version ? ` version ${args.version}` : ''}`);
        }

        const limited = versions.slice(0, limit);
        const lines = limited.map((v) => {
          const date = v.creationTime ? ` (${v.creationTime.split('T')[0]})` : '';
          return `BC ${v.major}.${v.minor} - ${v.version}${date}\n  ${v.artifactUrl}`;
        });

        const header = args.version
          ? `Found ${versions.length} builds for BC ${args.version} (${type}, ${country}) - showing ${limited.length}:`
          : `Found ${versions.length} BC versions (${type}, ${country}) - latest per major:`;
        return toolOk(`${header}\n\n${lines.join('\n\n')}`);
      } catch (err) {
        return toolError('search_artifacts', err, logger, { type, country });
      }
    },
  );
}
