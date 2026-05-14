import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { UserConfigStore } from '../../src/config/userConfigStore.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bc-container-mcp-test-'));
}

describe('UserConfigStore', () => {
  let dir: string;
  let store: UserConfigStore;

  beforeEach(() => {
    dir = tempDir();
    store = new UserConfigStore(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('should start empty with no config file', () => {
    store.load();
    expect(store.hasConfig).toBe(false);
    expect(store.data).toEqual({});
  });

  it('should save and reload config', () => {
    store.load();
    store.save({ country: 'au', memory: '16G' });

    expect(store.hasConfig).toBe(true);
    expect(store.data.country).toBe('au');
    expect(store.data.memory).toBe('16G');

    // Reload from disk
    const store2 = new UserConfigStore(dir);
    store2.load();
    expect(store2.data.country).toBe('au');
    expect(store2.data.memory).toBe('16G');
  });

  it('should merge partial updates without overwriting unchanged fields', () => {
    store.load();
    store.save({ country: 'au', memory: '8G', username: 'admin' });
    store.save({ memory: '16G' });

    expect(store.data.country).toBe('au');
    expect(store.data.memory).toBe('16G');
    expect(store.data.username).toBe('admin');
  });

  it('should update in-memory immediately without reload', () => {
    store.load();
    store.save({ country: 'us' });
    expect(store.data.country).toBe('us');

    store.save({ country: 'gb' });
    expect(store.data.country).toBe('gb');
  });

  it('should persist config file to correct path', () => {
    store.load();
    store.save({ country: 'au' });

    const expectedPath = path.join(dir, 'bc-container-mcp', 'config.json');
    expect(fs.existsSync(expectedPath)).toBe(true);

    const raw = JSON.parse(fs.readFileSync(expectedPath, 'utf8'));
    expect(raw.country).toBe('au');
  });

  it('should not persist password (security)', () => {
    store.load();
    // Password is intentionally not in UserConfig type - this test documents the contract
    const data = store.data;
    expect('password' in data).toBe(false);
  });

  it('should reset to empty and delete file', () => {
    store.load();
    store.save({ country: 'au' });
    expect(store.hasConfig).toBe(true);

    store.reset();
    expect(store.hasConfig).toBe(false);
    expect(store.data).toEqual({});

    const expectedPath = path.join(dir, 'bc-container-mcp', 'config.json');
    expect(fs.existsSync(expectedPath)).toBe(false);
  });

  it('should handle corrupt config file gracefully', () => {
    const configDir = path.join(dir, 'bc-container-mcp');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'config.json'), '{ invalid json !!!', 'utf8');

    store.load();
    expect(store.hasConfig).toBe(false);
    expect(store.data).toEqual({});
  });

  it('should handle overwrite correctly (Windows-safe, no EEXIST)', () => {
    store.load();
    store.save({ country: 'au' });
    // Second save to same file - should not throw EEXIST
    expect(() => store.save({ country: 'us' })).not.toThrow();
    expect(store.data.country).toBe('us');
  });

  it('hasConfig returns false for empty saved config', () => {
    store.load();
    store.save({});
    // Saved empty object: file exists but no fields
    expect(store.hasConfig).toBe(false);
  });
});
