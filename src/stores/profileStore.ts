/**
 * Persistent container profile store.
 *
 * Profiles are reusable container creation presets (memory, isolation,
 * country, auth, etc.) stored in %APPDATA%\bc-container-mcp\profiles.json.
 *
 * Each profile is keyed by a unique name. Loading a profile merges its
 * values into the create_container call without permanently changing
 * user defaults.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ContainerProfile {
  name: string;
  memory?: string;
  isolation?: 'hyperv' | 'process';
  auth?: 'NavUserPassword' | 'Windows' | 'UserPassword';
  country?: string;
  dns?: string;
  licensePath?: string;
  createdAt: string;
}

export class ProfileStore {
  private readonly _filePath: string;
  private _profiles: Record<string, ContainerProfile> = {};

  constructor(appDataDir?: string) {
    const base = appDataDir
      ?? process.env['APPDATA']
      ?? path.join(process.env['USERPROFILE'] ?? process.env['HOME'] ?? '.', 'AppData', 'Roaming');
    this._filePath = path.join(base, 'bc-container-mcp', 'profiles.json');
  }

  get filePath(): string { return this._filePath; }

  load(): void {
    try {
      if (fs.existsSync(this._filePath)) {
        const raw = fs.readFileSync(this._filePath, 'utf8');
        this._profiles = JSON.parse(raw) as Record<string, ContainerProfile>;
      }
    } catch {
      this._profiles = {};
    }
  }

  list(): ContainerProfile[] {
    return Object.values(this._profiles).sort(
      (a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''),
    );
  }

  get(name: string): ContainerProfile | undefined {
    return this._profiles[name];
  }

  save(profile: ContainerProfile): void {
    this._profiles[profile.name] = profile;
    this._persist();
  }

  delete(name: string): boolean {
    if (!(name in this._profiles)) return false;
    delete this._profiles[name];
    this._persist();
    return true;
  }

  private _persist(): void {
    const dir = path.dirname(this._filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(this._filePath, JSON.stringify(this._profiles, null, 2), 'utf8');
  }
}
