import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ProfileStore } from '../../src/stores/profileStore.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bc-mcp-profiles-'));
}

describe('ProfileStore', () => {
  let dir: string;
  let store: ProfileStore;

  beforeEach(() => {
    dir = tempDir();
    store = new ProfileStore(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('should start empty', () => {
    store.load();
    expect(store.list()).toEqual([]);
  });

  it('should save and retrieve a profile', () => {
    store.load();
    store.save({ name: 'dev', memory: '8G', isolation: 'hyperv', createdAt: '2025-01-01T00:00:00Z' });

    const loaded = store.get('dev');
    expect(loaded).toBeDefined();
    expect(loaded!.memory).toBe('8G');
    expect(loaded!.isolation).toBe('hyperv');
  });

  it('should persist profiles to disk and reload', () => {
    store.load();
    store.save({ name: 'prod', memory: '16G', country: 'au', createdAt: '2025-01-01T00:00:00Z' });

    const store2 = new ProfileStore(dir);
    store2.load();
    const profile = store2.get('prod');
    expect(profile).toBeDefined();
    expect(profile!.country).toBe('au');
  });

  it('should list profiles sorted by creation date (newest first)', () => {
    store.load();
    store.save({ name: 'old', createdAt: '2024-01-01T00:00:00Z' });
    store.save({ name: 'new', createdAt: '2025-06-01T00:00:00Z' });

    const list = store.list();
    expect(list[0].name).toBe('new');
    expect(list[1].name).toBe('old');
  });

  it('should overwrite profile with same name', () => {
    store.load();
    store.save({ name: 'dev', memory: '8G', createdAt: '2025-01-01T00:00:00Z' });
    store.save({ name: 'dev', memory: '32G', createdAt: '2025-02-01T00:00:00Z' });

    expect(store.get('dev')!.memory).toBe('32G');
    expect(store.list().length).toBe(1);
  });

  it('should delete a profile', () => {
    store.load();
    store.save({ name: 'temp', createdAt: '2025-01-01T00:00:00Z' });
    expect(store.delete('temp')).toBe(true);
    expect(store.get('temp')).toBeUndefined();
  });

  it('should return false when deleting non-existent profile', () => {
    store.load();
    expect(store.delete('nope')).toBe(false);
  });
});
