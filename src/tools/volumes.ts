/**
 * MCP tools for Docker volume and image management.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DockerCli } from '../docker/dockerCli.js';
import { toolOk, toolError } from './shared.js';
import type { Logger } from '../logger.js';

export function registerVolumeTools(
  server: McpServer,
  docker: DockerCli,
  logger: Logger,
) {
  // ── list_volumes ──────────────────────────────────────────────────────────

  server.tool(
    'list_volumes',
    'List all Docker volumes on the host.',
    {},
    async () => {
      logger.info({ operation: 'list_volumes' }, 'Listing Docker volumes');
      try {
        const volumes = await docker.listVolumes();
        if (volumes.length === 0) {
          return toolOk('No Docker volumes found.');
        }
        const lines = volumes.map((v) => `${v.name} (${v.driver})`);
        return toolOk(`${volumes.length} volume(s):\n${lines.join('\n')}`);
      } catch (err) {
        return toolError('list_volumes', err, logger, {});
      }
    },
  );

  // ── create_volume ─────────────────────────────────────────────────────────

  server.tool(
    'create_volume',
    'Create a new Docker volume. Volumes persist data across container rebuilds.',
    {
      name: z.string().describe('Volume name'),
    },
    async ({ name }) => {
      logger.info({ operation: 'create_volume', name }, 'Creating Docker volume');
      try {
        const created = await docker.createVolume(name);
        return toolOk(`Volume "${created}" created.`);
      } catch (err) {
        return toolError('create_volume', err, logger, { name });
      }
    },
  );

  // ── remove_volume ─────────────────────────────────────────────────────────

  server.tool(
    'remove_volume',
    'Remove a Docker volume (destructive). The volume must not be in use by any container.',
    {
      name: z.string().describe('Volume name to remove'),
      force: z.boolean().default(false).describe('Force removal even if volume is in use'),
    },
    async ({ name, force }) => {
      logger.info({ operation: 'remove_volume', name, force }, 'Removing Docker volume');
      try {
        await docker.removeVolume(name, force);
        return toolOk(`Volume "${name}" removed.`);
      } catch (err) {
        return toolError('remove_volume', err, logger, { name });
      }
    },
  );

  // ── remove_image ──────────────────────────────────────────────────────────

  server.tool(
    'remove_image',
    'Remove a local Docker image by ID or repository:tag reference.',
    {
      imageRef: z.string().describe('Image ID or repository:tag (e.g., mcr.microsoft.com/businesscentral:ltsc2022)'),
    },
    async ({ imageRef }) => {
      logger.info({ operation: 'remove_image', imageRef }, 'Removing Docker image');
      try {
        await docker.removeImage(imageRef);
        return toolOk(`Image "${imageRef}" removed.`);
      } catch (err) {
        return toolError('remove_image', err, logger, { imageRef });
      }
    },
  );

  // ── list_images ───────────────────────────────────────────────────────────

  server.tool(
    'list_images',
    'List all local Docker images with repository, tag, and size.',
    {},
    async () => {
      logger.info({ operation: 'list_images' }, 'Listing Docker images');
      try {
        const images = await docker.getImages();
        if (images.length === 0) {
          return toolOk('No local Docker images found.');
        }
        const lines = images.map((img) => `${img.repository}:${img.tag}  ${img.size}  (${img.id.substring(0, 12)})`);
        return toolOk(`${images.length} image(s):\n${lines.join('\n')}`);
      } catch (err) {
        return toolError('list_images', err, logger, {});
      }
    },
  );
}
