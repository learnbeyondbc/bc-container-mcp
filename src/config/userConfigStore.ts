/**
 * Persistent user configuration store.
 *
 * Reads and writes developer preferences to %APPDATA%\bc-container-mcp\config.json.
 * This file persists across MCP server reinstalls and git pulls.
 *
 * Intentional exclusions:
 *   - password: not persisted (security). Use DEFAULT_PASSWORD env var for a custom default.
 *
 * Priority chain for container defaults (lowest to highest):
 *   built-in defaults < env vars < user config (this store) < per-call argument
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface UserConfig {
  memory?:    string;
  country?:   string;
  auth?:      'NavUserPassword' | 'Windows' | 'UserPassword';
  username?:  string;
  image?:     string;
  isolation?: 'hyperv' | 'process';
}

// ─── Store ───────────────────────────────────────────────────────────────────

export class UserConfigStore {
  private readonly _filePath: string;
  private _data: UserConfig = {};
  private _loaded = false;

  constructor(appDataDir?: string) {
    const base = appDataDir
      ?? process.env['APPDATA']
      ?? path.join(process.env['USERPROFILE'] ?? process.env['HOME'] ?? '.', 'AppData', 'Roaming');
    this._filePath = path.join(base, 'bc-container-mcp', 'config.json');
  }

  // ── Accessors ─────────────────────────────────────────────────────────────

  get filePath(): string { return this._filePath; }

  /** True if a user config file has been saved at least once. */
  get hasConfig(): boolean { return this._loaded && Object.keys(this._data).length > 0; }

  /** Current in-memory config snapshot (immutable view). */
  get data(): Readonly<UserConfig> { return this._data; }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Load config from disk. Called once at server startup.
   * Does not throw on missing file - returns empty config instead.
   */
  load(): void {
    try {
      if (fs.existsSync(this._filePath)) {
        const raw = fs.readFileSync(this._filePath, 'utf8');
        this._data = JSON.parse(raw) as UserConfig;
        this._loaded = true;
      }
    } catch {
      // Corrupt file: start with empty config, do not crash the server
      this._data = {};
      this._loaded = false;
    }
  }

  // ── Mutations ─────────────────────────────────────────────────────────────

  /**
   * Merge new values into config and persist to disk.
   * Omitting a field leaves the existing value unchanged.
   * Explicitly passing undefined for a field removes it.
   *
   * Windows-safe: uses direct writeFileSync (no atomic rename which throws EEXIST on Windows).
   */
  save(updates: Partial<UserConfig>): void {
    const merged: UserConfig = { ...this._data };
    for (const [k, v] of Object.entries(updates)) {
      if (v === undefined) {
        delete (merged as Record<string, unknown>)[k];
      } else {
        (merged as Record<string, unknown>)[k] = v;
      }
    }

    const dir = path.dirname(this._filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    fs.writeFileSync(this._filePath, JSON.stringify(merged, null, 2), 'utf8');

    // Update in-memory immediately — no restart required
    this._data = merged;
    this._loaded = true;
  }

  /**
   * Remove all saved preferences and reset to built-in defaults.
   */
  reset(): void {
    if (fs.existsSync(this._filePath)) {
      fs.unlinkSync(this._filePath);
    }
    this._data = {};
    this._loaded = false;
  }
}
