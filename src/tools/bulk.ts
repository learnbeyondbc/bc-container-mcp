/**
 * MCP tools for bulk container operations: start all, stop all, remove all.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DockerCli } from '../docker/dockerCli.js';
import { toolOk, toolError } from './shared.js';
import type { Logger } from '../logger.js';

/** Pre-flight: check Docker readiness and return an error response if not ok. */
async function preflight(docker: DockerCli, operation: string, logger: Logger) {
  const readiness = await docker.checkReadiness();
  if (!readiness.ok) {
    logger.warn({ operation, code: readiness.code }, readiness.message);
    let guidance = '';
    if (readiness.code === 'DOCKER_NOT_ACCESSIBLE') {
      guidance = '\n\nFix: Run as Administrator, or create the docker-users group:\n' +
        '  net localgroup docker-users /add\n' +
        '  net localgroup docker-users "%USERDOMAIN%\\%USERNAME%" /add\n' +
        '  net stop docker && net start docker';
    } else if (readiness.code === 'DOCKER_UNAVAILABLE') {
      guidance = '\n\nFix: Start the Docker Engine service:\n  net start docker\n  Or call start_docker_engine tool.';
    } else if (readiness.code === 'DOCKER_NOT_WINDOWS_MODE') {
      guidance = '\n\nFix: Switch Docker to Windows containers mode, or call setup_environment with fix=true.';
    }
    return {
      content: [{ type: 'text' as const, text: `${readiness.message} [${readiness.code}]${guidance}` }],
      isError: true as const,
    };
  }
  return null;
}

export function registerBulkTools(
  server: McpServer,
  docker: DockerCli,
  logger: Logger,
) {
  // ── start_all_containers ──────────────────────────────────────────────────

  server.tool(
    'start_all_containers',
    'Start all stopped BC containers. Returns the names of containers that were started.',
    {},
    async () => {
      logger.info({ operation: 'start_all_containers' }, 'Starting all stopped BC containers');
      try {
        const fail = await preflight(docker, 'start_all_containers', logger);
        if (fail) return fail;

        const containers = await docker.getBcContainers();
        const stopped = containers.filter((c) => c.state.toLowerCase() !== 'running');

        if (stopped.length === 0) {
          return toolOk('No stopped BC containers found. All containers are already running.');
        }

        const results: string[] = [];
        for (const c of stopped) {
          try {
            await docker.startContainer(c.names);
            results.push(`started: ${c.names}`);
          } catch (err) {
            results.push(`failed: ${c.names} - ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        return toolOk(`Started ${results.filter((r) => r.startsWith('started')).length}/${stopped.length} containers:\n${results.join('\n')}`);
      } catch (err) {
        return toolError('start_all_containers', err, logger, {});
      }
    },
  );

  // ── stop_all_containers ───────────────────────────────────────────────────

  server.tool(
    'stop_all_containers',
    'Stop all running BC containers. Returns the names of containers that were stopped.',
    {},
    async () => {
      logger.info({ operation: 'stop_all_containers' }, 'Stopping all running BC containers');
      try {
        const fail = await preflight(docker, 'stop_all_containers', logger);
        if (fail) return fail;

        const containers = await docker.getBcContainers();
        const running = containers.filter((c) => c.state.toLowerCase() === 'running');

        if (running.length === 0) {
          return toolOk('No running BC containers found.');
        }

        const results: string[] = [];
        for (const c of running) {
          try {
            await docker.stopContainer(c.names);
            results.push(`stopped: ${c.names}`);
          } catch (err) {
            results.push(`failed: ${c.names} - ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        return toolOk(`Stopped ${results.filter((r) => r.startsWith('stopped')).length}/${running.length} containers:\n${results.join('\n')}`);
      } catch (err) {
        return toolError('stop_all_containers', err, logger, {});
      }
    },
  );

  // ── remove_all_containers ─────────────────────────────────────────────────

  server.tool(
    'remove_all_containers',
    'Remove all stopped BC containers (destructive). Only removes containers that are NOT running. Set confirmRemoval=true to proceed.',
    {
      confirmRemoval: z.boolean().describe('Must be true to confirm removal of all stopped BC containers'),
    },
    async ({ confirmRemoval }) => {
      logger.info({ operation: 'remove_all_containers', confirmed: confirmRemoval }, 'Removing stopped BC containers');

      if (!confirmRemoval) {
        return {
          content: [{ type: 'text' as const, text: 'Set confirmRemoval=true to confirm removal of all stopped BC containers. This action is irreversible.' }],
          isError: true as const,
        };
      }

      try {
        const fail = await preflight(docker, 'remove_all_containers', logger);
        if (fail) return fail;

        const containers = await docker.getBcContainers();
        const stopped = containers.filter((c) => c.state.toLowerCase() !== 'running');

        if (stopped.length === 0) {
          return toolOk('No stopped BC containers to remove.');
        }

        const results: string[] = [];
        for (const c of stopped) {
          try {
            await docker.removeContainer(c.names);
            results.push(`removed: ${c.names}`);
          } catch (err) {
            results.push(`failed: ${c.names} - ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        return toolOk(`Removed ${results.filter((r) => r.startsWith('removed')).length}/${stopped.length} containers:\n${results.join('\n')}`);
      } catch (err) {
        return toolError('remove_all_containers', err, logger, {});
      }
    },
  );
}
