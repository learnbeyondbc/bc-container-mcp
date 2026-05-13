/**
 * Persistent container annotation store.
 *
 * Stores free-text notes and tags per container in
 * %APPDATA%\bc-container-mcp\annotations.json.
 *
 * Annotations are keyed by container name. They survive container
 * restarts and rebuilds as long as the container name stays the same.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ContainerAnnotation {
  note?: string;
  tags?: string[];
  updatedAt: string;
}

export class AnnotationStore {
  private readonly _filePath: string;
  private _data: Record<string, ContainerAnnotation> = {};

  constructor(appDataDir?: string) {
    const base = appDataDir
      ?? process.env['APPDATA']
      ?? path.join(process.env['USERPROFILE'] ?? process.env['HOME'] ?? '.', 'AppData', 'Roaming');
    this._filePath = path.join(base, 'bc-container-mcp', 'annotations.json');
  }

  get filePath(): string { return this._filePath; }

  load(): void {
    try {
      if (fs.existsSync(this._filePath)) {
        const raw = fs.readFileSync(this._filePath, 'utf8');
        this._data = JSON.parse(raw) as Record<string, ContainerAnnotation>;
      }
    } catch {
      this._data = {};
    }
  }

  get(containerName: string): ContainerAnnotation | undefined {
    return this._data[containerName];
  }

  getAll(): Record<string, ContainerAnnotation> {
    return { ...this._data };
  }

  setNote(containerName: string, note: string): void {
    const existing = this._data[containerName] ?? { updatedAt: '' };
    this._data[containerName] = { ...existing, note, updatedAt: new Date().toISOString() };
    this._persist();
  }

  setTags(containerName: string, tags: string[]): void {
    const existing = this._data[containerName] ?? { updatedAt: '' };
    this._data[containerName] = { ...existing, tags, updatedAt: new Date().toISOString() };
    this._persist();
  }

  clear(containerName: string): boolean {
    if (!(containerName in this._data)) return false;
    delete this._data[containerName];
    this._persist();
    return true;
  }

  private _persist(): void {
    const dir = path.dirname(this._filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(this._filePath, JSON.stringify(this._data, null, 2), 'utf8');
  }
}
