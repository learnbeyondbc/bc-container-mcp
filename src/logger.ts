import pino from 'pino';

export function createLogger(level: string = 'info') {
  return pino({
    name: 'bc-container-mcp',
    level,
    transport: undefined, // raw JSON to stderr (stdout reserved for MCP stdio)
  }, pino.destination({ dest: 2, sync: false }));
}

export type Logger = ReturnType<typeof createLogger>;
