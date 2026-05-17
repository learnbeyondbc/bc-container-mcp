import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { ProcessManager } from './process/processManager.js';
import { DockerCli } from './docker/dockerCli.js';
import { ContainerExec } from './docker/containerExec.js';
import { FileTransfer } from './docker/fileTransfer.js';
import { BcService } from './bc/bcService.js';
import { BcArtifactsService } from './registry/bcArtifactsService.js';
import { UserConfigStore } from './config/userConfigStore.js';
import { ProfileStore } from './stores/profileStore.js';
import { AnnotationStore } from './stores/annotationStore.js';
import { registerContainerTools } from './tools/containers.js';
import { registerOperationTools } from './tools/operations.js';
import { registerDiagnosticTools } from './tools/diagnostics.js';
import { registerSettingsTools } from './tools/settings.js';
import { registerDevelopmentTools } from './tools/development.js';
import { registerNetworkingTools } from './tools/networking.js';
import { registerArtifactTools } from './tools/artifacts.js';
import { registerBulkTools } from './tools/bulk.js';
import { registerVolumeTools } from './tools/volumes.js';
import { registerProfileTools } from './tools/profiles.js';
import { registerAnnotationTools } from './tools/annotations.js';

export async function createServer() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  // Core infrastructure
  const pm = new ProcessManager();
  const docker = new DockerCli(config.dockerPath, pm, logger);
  const containerExec = new ContainerExec(pm, logger);
  const fileTransfer = new FileTransfer(pm, containerExec, logger);
  const bc = new BcService(containerExec, fileTransfer, docker, logger);

  // Shared singleton for BC artifact CDN lookups (in-memory cache shared across tools)
  const artifacts = new BcArtifactsService();

  // Persistent stores
  const userConfig = new UserConfigStore();
  userConfig.load();

  const profiles = new ProfileStore();
  profiles.load();

  const annotations = new AnnotationStore();
  annotations.load();

  const server = new McpServer({
    name: 'bc-container-mcp',
    version: '2.0.0',
  });

  // Register all tool groups
  registerContainerTools(server, docker, containerExec, artifacts, logger, config, userConfig, pm);
  registerOperationTools(server, bc, docker, logger);
  registerDiagnosticTools(server, docker, bc, pm, artifacts, config, logger);
  registerSettingsTools(server, userConfig, config, logger);
  registerDevelopmentTools(server, docker, containerExec, bc, logger);
  registerNetworkingTools(server, docker, containerExec, pm, logger);
  registerArtifactTools(server, artifacts, logger);
  registerBulkTools(server, docker, logger);
  registerVolumeTools(server, docker, logger);
  registerProfileTools(server, profiles, logger);
  registerAnnotationTools(server, annotations, logger);

  logger.info('All tools registered');

  return { server, config, logger, pm };
}
