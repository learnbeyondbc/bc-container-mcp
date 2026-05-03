/**
 * Configuration and type definitions for bc-container-mcp.
 */

// ─── Config ──────────────────────────────────────────────────────────────────

export interface AppConfig {
  readonly logLevel: string;
  readonly dockerPath: string;
  readonly imagePullTimeout: number;
  readonly dockerRunTimeout: number;
  readonly defaultMemory: string;
  readonly defaultCountry: string;
  readonly defaultAuth: 'NavUserPassword' | 'Windows' | 'UserPassword';
  readonly defaultUsername: string;
  readonly defaultPassword: string;
  readonly defaultImage: string;
  readonly defaultIsolation: 'hyperv' | 'process';
  readonly startedAt: Date;
}
