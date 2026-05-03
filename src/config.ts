import { z } from 'zod';
import { config as loadEnv } from 'dotenv';
import type { AppConfig } from './types.js';

const ConfigSchema = z.object({
  // Infrastructure
  logLevel:          z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  dockerPath:        z.string().default('docker'),

  // Timeouts
  imagePullTimeout:  z.coerce.number().default(900_000), // 15 min for large Windows images
  dockerRunTimeout:  z.coerce.number().default(120_000), // 2 min post-pull

  // Container defaults — all overridable per-call, these are just the starting values
  defaultMemory:     z.string().default('8G'),
  defaultCountry:    z.string().default('w1'),
  defaultAuth:       z.enum(['NavUserPassword', 'Windows', 'UserPassword']).default('NavUserPassword'),
  defaultUsername:   z.string().default('admin'),
  defaultPassword:   z.string().default('P@ssw0rd!'),
  defaultImage:      z.string().default('mcr.microsoft.com/businesscentral:ltsc2022'),
  defaultIsolation:  z.enum(['hyperv', 'process']).default('hyperv'),
});

export function loadConfig(overrides?: Partial<z.input<typeof ConfigSchema>>): AppConfig {
  loadEnv();

  const raw = {
    logLevel:          process.env['LOG_LEVEL']            ?? overrides?.logLevel,
    dockerPath:        process.env['DOCKER_PATH']          ?? overrides?.dockerPath,
    imagePullTimeout:  process.env['IMAGE_PULL_TIMEOUT']   ?? overrides?.imagePullTimeout,
    dockerRunTimeout:  process.env['DOCKER_RUN_TIMEOUT']   ?? overrides?.dockerRunTimeout,
    defaultMemory:     process.env['DEFAULT_MEMORY']       ?? overrides?.defaultMemory,
    defaultCountry:    process.env['DEFAULT_COUNTRY']      ?? overrides?.defaultCountry,
    defaultAuth:       process.env['DEFAULT_AUTH']         ?? overrides?.defaultAuth,
    defaultUsername:   process.env['DEFAULT_USERNAME']     ?? overrides?.defaultUsername,
    defaultPassword:   process.env['DEFAULT_PASSWORD']     ?? overrides?.defaultPassword,
    defaultImage:      process.env['DEFAULT_IMAGE']        ?? overrides?.defaultImage,
    defaultIsolation:  process.env['DEFAULT_ISOLATION']    ?? overrides?.defaultIsolation,
  };

  const parsed = ConfigSchema.parse(raw);

  return Object.freeze({
    ...parsed,
    startedAt: new Date(),
  });
}
