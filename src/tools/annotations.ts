/**
 * MCP tools for container annotations: notes and tags.
 *
 * Annotations are free-text notes and tags attached to containers by name.
 * They persist in %APPDATA%\bc-container-mcp\annotations.json and survive
 * container rebuilds as long as the container name stays the same.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AnnotationStore } from '../stores/annotationStore.js';
import { sanitizeName, toolOk, toolError } from './shared.js';
import type { Logger } from '../logger.js';

export function registerAnnotationTools(
  server: McpServer,
  annotations: AnnotationStore,
  logger: Logger,
) {
  // ── set_container_note ────────────────────────────────────────────────────

  server.tool(
    'set_container_note',
    'Attach a free-text note to a container. Notes persist across restarts and help identify container purpose.',
    {
      containerName: z.string().describe('Container name'),
      note: z.string().describe('Free-text note (e.g., "Testing BC26 upgrade path")'),
    },
    async ({ containerName, note }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'set_container_note', container: safeName }, 'Setting note');
      try {
        annotations.setNote(safeName, note);
        return toolOk(`Note saved for "${safeName}": ${note}`);
      } catch (err) {
        return toolError('set_container_note', err, logger, { container: safeName });
      }
    },
  );

  // ── set_container_tags ────────────────────────────────────────────────────

  server.tool(
    'set_container_tags',
    'Attach tags to a container for categorization. Tags are searchable labels (e.g., "dev", "testing", "bc26").',
    {
      containerName: z.string().describe('Container name'),
      tags: z.array(z.string()).describe('Array of tags (e.g., ["dev", "bc26", "au"])'),
    },
    async ({ containerName, tags }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'set_container_tags', container: safeName, tags }, 'Setting tags');
      try {
        annotations.setTags(safeName, tags);
        return toolOk(`Tags saved for "${safeName}": ${tags.join(', ')}`);
      } catch (err) {
        return toolError('set_container_tags', err, logger, { container: safeName });
      }
    },
  );

  // ── get_container_annotations ─────────────────────────────────────────────

  server.tool(
    'get_container_annotations',
    'Get the note and tags for a specific container, or list all containers with annotations.',
    {
      containerName: z.string().optional().describe('Container name. If omitted, lists all annotated containers.'),
    },
    async ({ containerName }) => {
      logger.info({ operation: 'get_container_annotations', container: containerName }, 'Getting annotations');
      try {
        if (containerName) {
          const safeName = sanitizeName(containerName);
          const ann = annotations.get(safeName);
          if (!ann) {
            return toolOk(`No annotations found for "${safeName}".`);
          }
          const lines: string[] = [`Container: ${safeName}`];
          if (ann.note) lines.push(`  Note: ${ann.note}`);
          if (ann.tags?.length) lines.push(`  Tags: ${ann.tags.join(', ')}`);
          lines.push(`  Updated: ${ann.updatedAt}`);
          return toolOk(lines.join('\n'));
        }

        // List all annotations
        const all = annotations.getAll();
        const keys = Object.keys(all);
        if (keys.length === 0) {
          return toolOk('No container annotations saved.');
        }

        const lines = keys.map((name) => {
          const a = all[name];
          const parts = [name];
          if (a.tags?.length) parts.push(`[${a.tags.join(', ')}]`);
          if (a.note) parts.push(`"${a.note}"`);
          return parts.join(' - ');
        });

        return toolOk(`${keys.length} annotated container(s):\n${lines.join('\n')}`);
      } catch (err) {
        return toolError('get_container_annotations', err, logger, { container: containerName });
      }
    },
  );

  // ── clear_container_annotations ───────────────────────────────────────────

  server.tool(
    'clear_container_annotations',
    'Remove all notes and tags from a container.',
    {
      containerName: z.string().describe('Container name'),
    },
    async ({ containerName }) => {
      const safeName = sanitizeName(containerName);
      logger.info({ operation: 'clear_container_annotations', container: safeName }, 'Clearing annotations');
      try {
        const cleared = annotations.clear(safeName);
        if (!cleared) {
          return toolOk(`No annotations to clear for "${safeName}".`);
        }
        return toolOk(`Annotations cleared for "${safeName}".`);
      } catch (err) {
        return toolError('clear_container_annotations', err, logger, { container: safeName });
      }
    },
  );
}
