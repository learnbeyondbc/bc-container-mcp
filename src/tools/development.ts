/**
 * MCP tools for AL development: launch.json generation, app compilation, exec.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DockerCli } from '../docker/dockerCli.js';
import { ContainerExec } from '../docker/containerExec.js';
import { BcService } from '../bc/bcService.js';
import { sanitizeName, toolOk, toolError } from './shared.js';
import type { Logger } from '../logger.js';

export function registerDevelopmentTools(
  server: McpServer,
  docker: DockerCli,
  containerExec: ContainerExec,
  bc: BcService,
  logger: Logger,
) {
  // ── generate_launch_json ──────────────────────────────────────────────────

  server.tool(
    'generate_launch_json',
    'Generate a VS Code launch.json configuration for connecting to a BC container with the AL Language extension. Returns the JSON content which can be written to .vscode/launch.json.',
    {
      containerName: z.string().describe('Container name (used as server hostname)'),
      outputPath: z.string().optional().describe('If provided, writes launch.json to this directory (creates .vscode/ if needed). Otherwise returns the JSON content.'),
      serverInstance: z.string().default('BC').describe('BC server instance name (default: BC)'),
      authentication: z.enum(['UserPassword', 'Windows', 'NavUserPassword']).default('UserPassword'),
      port: z.number().default(7049).describe('AL development service port'),
      startupObjectId: z.number().default(22).describe('Page ID to open on launch'),
      breakOnError: z.enum(['All', 'None']).default('All'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'generate_launch_json', container: safeName }, 'Generating launch configuration');

      try {
        // Resolve the server instance from container if it exists
        let serverInstance = args.serverInstance;
        try {
          const resolved = await containerExec.getServerInstance(safeName);
          if (resolved) serverInstance = resolved;
        } catch { /* container may not be running, use default */ }

        const config = {
          name: safeName,
          type: 'al',
          request: 'launch',
          environmentType: 'OnPrem',
          server: `https://${safeName}`,
          serverInstance,
          authentication: args.authentication,
          port: args.port,
          startupObjectId: args.startupObjectId,
          startupObjectType: 'Page',
          breakOnError: args.breakOnError,
          launchBrowser: true,
          enableLongRunningSqlStatements: true,
          enableSqlInformationDebugger: true,
        };

        const launchJson = {
          version: '0.2.0',
          configurations: [config],
        };

        const content = JSON.stringify(launchJson, null, 4);

        if (args.outputPath) {
          const vsCodeDir = path.join(args.outputPath, '.vscode');
          const launchPath = path.join(vsCodeDir, 'launch.json');

          // Merge into existing launch.json if it already has configurations
          if (fs.existsSync(launchPath)) {
            try {
              const existing = JSON.parse(fs.readFileSync(launchPath, 'utf8'));
              if (existing.configurations && Array.isArray(existing.configurations)) {
                const idx = existing.configurations.findIndex(
                  (c: Record<string, unknown>) => c.name === safeName,
                );
                if (idx >= 0) {
                  existing.configurations[idx] = config;
                } else {
                  existing.configurations.push(config);
                }
                fs.writeFileSync(launchPath, JSON.stringify(existing, null, 4), 'utf8');
                return toolOk(`Updated existing launch.json with configuration for "${safeName}" at ${launchPath}`);
              }
            } catch { /* corrupt file, overwrite */ }
          }

          if (!fs.existsSync(vsCodeDir)) {
            fs.mkdirSync(vsCodeDir, { recursive: true });
          }
          fs.writeFileSync(launchPath, content, 'utf8');
          return toolOk(`Created launch.json at ${launchPath}`);
        }

        return toolOk(content);
      } catch (err) {
        return toolError('generate_launch_json', err, logger, { container: safeName });
      }
    },
  );

  // ── compile_app ───────────────────────────────────────────────────────────

  server.tool(
    'compile_app',
    'Compile an AL project inside a BC container using alc.exe. Transfers the project into the container, compiles against system symbols, and returns the .app file to the host.',
    {
      containerName: z.string().describe('Target container name'),
      projectPath: z.string().describe('Full path to the AL project directory on the host (must contain app.json)'),
      outputPath: z.string().describe('Full path to the output directory where output.app will be written'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'compile_app', container: safeName, projectPath: args.projectPath }, 'Compiling AL app');
      try {
        const result = await bc.compileApp(safeName, args.projectPath, args.outputPath);
        return toolOk(result);
      } catch (err) {
        return toolError('compile_app', err, logger, { container: safeName, projectPath: args.projectPath });
      }
    },
  );

  // ── exec_in_container ─────────────────────────────────────────────────────

  server.tool(
    'exec_in_container',
    'Execute a PowerShell command inside a running BC container. Returns stdout. Use for ad-hoc diagnostics, queries, or administration tasks not covered by other tools.',
    {
      containerName: z.string().describe('Target container name'),
      command: z.string().describe('PowerShell command to execute'),
      useNavModule: z.boolean().default(false).describe('If true, imports the BC NAV management module before running the command'),
      timeoutSeconds: z.number().default(120).describe('Maximum execution time in seconds'),
    },
    async (args) => {
      const safeName = sanitizeName(args.containerName);
      logger.info({ operation: 'exec_in_container', container: safeName, useNav: args.useNavModule }, 'Executing command');
      try {
        const result = args.useNavModule
          ? await containerExec.execNav(safeName, args.command, args.timeoutSeconds * 1000)
          : await containerExec.exec(safeName, args.command, args.timeoutSeconds * 1000);
        return toolOk(result || '(no output)');
      } catch (err) {
        return toolError('exec_in_container', err, logger, { container: safeName });
      }
    },
  );
}
