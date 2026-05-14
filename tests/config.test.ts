import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('should load defaults', () => {
    const config = loadConfig();
    expect(config.logLevel).toBe('info');
    expect(config.dockerPath).toBe('docker');
    expect(config.startedAt).toBeInstanceOf(Date);
  });

  it('should accept overrides', () => {
    const config = loadConfig({ logLevel: 'debug', dockerPath: '/usr/bin/docker' });
    expect(config.logLevel).toBe('debug');
    expect(config.dockerPath).toBe('/usr/bin/docker');
  });

  it('should reject invalid log levels', () => {
    expect(() => loadConfig({ logLevel: 'invalid' as 'info' })).toThrow();
  });

  it('should produce frozen config', () => {
    const config = loadConfig();
    expect(Object.isFrozen(config)).toBe(true);
  });
});
