import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { AnnotationStore } from '../../src/stores/annotationStore.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bc-mcp-annotations-'));
}

describe('AnnotationStore', () => {
  let dir: string;
  let store: AnnotationStore;

  beforeEach(() => {
    dir = tempDir();
    store = new AnnotationStore(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('should start empty', () => {
    store.load();
    expect(store.get('any')).toBeUndefined();
    expect(Object.keys(store.getAll())).toHaveLength(0);
  });

  it('should set and retrieve a note', () => {
    store.load();
    store.setNote('mycontainer', 'Testing BC26 upgrade');

    const ann = store.get('mycontainer');
    expect(ann).toBeDefined();
    expect(ann!.note).toBe('Testing BC26 upgrade');
    expect(ann!.updatedAt).toBeTruthy();
  });

  it('should set and retrieve tags', () => {
    store.load();
    store.setTags('mycontainer', ['dev', 'bc26', 'au']);

    const ann = store.get('mycontainer');
    expect(ann!.tags).toEqual(['dev', 'bc26', 'au']);
  });

  it('should preserve note when setting tags', () => {
    store.load();
    store.setNote('c1', 'important note');
    store.setTags('c1', ['tagged']);

    const ann = store.get('c1');
    expect(ann!.note).toBe('important note');
    expect(ann!.tags).toEqual(['tagged']);
  });

  it('should preserve tags when setting note', () => {
    store.load();
    store.setTags('c1', ['t1', 't2']);
    store.setNote('c1', 'new note');

    const ann = store.get('c1');
    expect(ann!.tags).toEqual(['t1', 't2']);
    expect(ann!.note).toBe('new note');
  });

  it('should persist to disk and reload', () => {
    store.load();
    store.setNote('c1', 'hello');
    store.setTags('c1', ['world']);

    const store2 = new AnnotationStore(dir);
    store2.load();
    const ann = store2.get('c1');
    expect(ann!.note).toBe('hello');
    expect(ann!.tags).toEqual(['world']);
  });

  it('should clear annotations for a container', () => {
    store.load();
    store.setNote('c1', 'note');
    store.setTags('c1', ['tag']);

    expect(store.clear('c1')).toBe(true);
    expect(store.get('c1')).toBeUndefined();
  });

  it('should return false when clearing non-existent container', () => {
    store.load();
    expect(store.clear('nope')).toBe(false);
  });

  it('should list all annotated containers', () => {
    store.load();
    store.setNote('c1', 'note1');
    store.setNote('c2', 'note2');

    const all = store.getAll();
    expect(Object.keys(all)).toHaveLength(2);
    expect(all['c1'].note).toBe('note1');
    expect(all['c2'].note).toBe('note2');
  });
});
