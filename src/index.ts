import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';

async function main() {
  const { server, logger, pm } = await createServer();
  const transport = new StdioServerTransport();

  // Graceful shutdown — kill all tracked child processes
  const shutdown = async () => {
    logger.info('Shutting down — killing tracked processes');
    pm.dispose();
    await server.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await server.connect(transport);
  logger.info('BC Container MCP server v2.0.0 started (stdio)');
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
