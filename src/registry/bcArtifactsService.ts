/**
 * BC Artifacts CDN service — queries the Azure Front Door CDN JSON indexes
 * directly, bypassing BcContainerHelper and the Get-BCArtifactUrl cmdlet.
 *
 * Uses the global `fetch` available in Node 18+ (Node 22 in this project).
 * No disk caching: in-memory only, sufficient for MCP server lifetime.
 */

// ─── Types ───────────────────────────────────────────────────────────────────

export type BcArtifactType = 'sandbox' | 'onprem';

export interface BcArtifactVersion {
  /** Full version string, e.g. "28.1.12345.67890". */
  version: string;
  /** ISO date string when this artifact was published. */
  creationTime: string;
  /** Major BC version number, e.g. 28. */
  major: number;
  /** Minor BC version number, e.g. 1. */
  minor: number;
  /** Artifact type: "sandbox" or "onprem". */
  type: BcArtifactType;
  /** Country/locale code, e.g. "us", "w1". */
  country: string;
  /** Full artifact CDN URL ready for the BC container entrypoint. */
  artifactUrl: string;
}

// ─── Constants ───────────────────────────────────────────────────────────────

const CDN_BASE = 'https://bcartifacts-exdbf9fwegejdqak.b02.azurefd.net';
const REQUEST_TIMEOUT_MS = 30_000;
const USER_AGENT = 'BCContainerMCP/2.0';

// ─── Service ─────────────────────────────────────────────────────────────────

export class BcArtifactsService {
  private readonly _memCache = new Map<string, { Version: string; CreationTime: string }[]>();

  // ── Static helpers ──────────────────────────────────────────────────────

  /** Construct the artifact URL for a type, version string, and country. */
  static getArtifactUrl(type: BcArtifactType, version: string, country: string): string {
    return `${CDN_BASE}/${type}/${version}/${country}`;
  }

  // ── Private HTTP ────────────────────────────────────────────────────────

  /** Fetch a CDN path with exponential-backoff retry and per-request timeout. */
  private async _fetch(path: string): Promise<string> {
    const url = `${CDN_BASE}${path}`;
    let lastErr: Error | undefined;

    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        // 500 ms, 1 500 ms
        await new Promise<void>((r) => setTimeout(r, 500 * Math.pow(3, attempt - 1)));
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      try {
        const res = await fetch(url, {
          signal: controller.signal,
          headers: { 'User-Agent': USER_AGENT },
        });
        clearTimeout(timer);
        if (!res.ok) {
          // Throw as a typed error so callers can detect non-retryable 4xx
          const err = new Error(`CDN returned HTTP ${res.status} ${res.statusText} for ${path}`);
          (err as NodeJS.ErrnoException).code = String(res.status);
          throw err;
        }
        return await res.text();
      } catch (err: unknown) {
        clearTimeout(timer);
        const e = err instanceof Error ? err : new Error(String(err));
        lastErr = e.name === 'AbortError'
          ? new Error(`BC artifacts CDN timed out after ${REQUEST_TIMEOUT_MS}ms for ${path}`)
          : e;
        // Don't retry HTTP errors (they carry a numeric .code)
        const code = Number((err as NodeJS.ErrnoException).code);
        if (!isNaN(code) && code >= 400 && code < 500) throw lastErr;
      }
    }

    throw lastErr ?? new Error(`CDN fetch failed after 3 attempts: ${path}`);
  }

  // ── Private cache/index helpers ─────────────────────────────────────────

  private async _getRawIndex(
    type: BcArtifactType,
    country: string,
  ): Promise<{ Version: string; CreationTime: string }[]> {
    const key = `${type}/${country}`;
    const cached = this._memCache.get(key);
    if (cached) return cached;

    const body = await this._fetch(`/${type}/indexes/${country}.json`);
    const data = JSON.parse(body) as { Version: string; CreationTime: string }[];
    this._memCache.set(key, data);
    return data;
  }

  private _parse(
    type: BcArtifactType,
    country: string,
    raw: { Version: string; CreationTime: string }[],
  ): BcArtifactVersion[] {
    const versions: BcArtifactVersion[] = raw.map((entry) => {
      const parts = entry.Version.split('.');
      return {
        version: entry.Version,
        creationTime: entry.CreationTime,
        major: parseInt(parts[0], 10) || 0,
        minor: parseInt(parts[1], 10) || 0,
        type,
        country,
        artifactUrl: BcArtifactsService.getArtifactUrl(type, entry.Version, country),
      };
    });

    versions.sort((a, b) => {
      if (a.major !== b.major) return b.major - a.major;
      if (a.minor !== b.minor) return b.minor - a.minor;
      return b.version.localeCompare(a.version, undefined, { numeric: true });
    });

    return versions;
  }

  // ── Public API ──────────────────────────────────────────────────────────

  /** All versions for a type + country, sorted newest-first. */
  async getVersions(type: BcArtifactType, country: string): Promise<BcArtifactVersion[]> {
    const raw = await this._getRawIndex(type, country);
    return this._parse(type, country, raw);
  }

  /** Get all available country codes for a given artifact type. */
  async getCountries(type: BcArtifactType): Promise<string[]> {
    const body = await this._fetch(`/${type}/indexes/countries.json`);
    const countries = JSON.parse(body) as string[];
    return countries.slice().sort();
  }

  /** Get all available major version numbers for a type + country, sorted ascending. */
  async getMajorVersions(type: BcArtifactType, country: string): Promise<number[]> {
    const raw = await this._getRawIndex(type, country);
    const majors = new Set(raw.map(e => parseInt(e.Version.split('.')[0], 10)));
    return [...majors].sort((a, b) => a - b);
  }

  /**
   * Latest version for a specific major release (e.g. major=28).
   * Returns undefined if no matching version exists in the index.
   */
  async getLatestForMajor(
    type: BcArtifactType,
    country: string,
    major: number,
  ): Promise<BcArtifactVersion | undefined> {
    const all = await this.getVersionsForMajor(type, country, major);
    return all[0];
  }

  /**
   * All versions for a specific major release, sorted newest-first.
   * Returns empty array if no matching versions exist.
   */
  async getVersionsForMajor(
    type: BcArtifactType,
    country: string,
    major: number,
  ): Promise<BcArtifactVersion[]> {
    const raw = await this._getRawIndex(type, country);
    const filtered = raw.filter((e) => parseInt(e.Version.split('.')[0], 10) === major);
    return this._parse(type, country, filtered);
  }

  /**
   * Latest version per major release, one entry per major, sorted newest-first.
   * Useful for browsing available BC versions at a glance.
   */
  async getLatestPerMajor(
    type: BcArtifactType,
    country: string,
  ): Promise<BcArtifactVersion[]> {
    const all = await this.getVersions(type, country);
    const seen = new Set<number>();
    const result: BcArtifactVersion[] = [];
    for (const v of all) {
      if (!seen.has(v.major)) {
        seen.add(v.major);
        result.push(v);
      }
    }
    return result;
  }

  /** Latest version overall for a type + country. */
  async getLatest(type: BcArtifactType, country: string): Promise<BcArtifactVersion | undefined> {
    const versions = await this.getVersions(type, country);
    return versions[0];
  }

  /**
   * Quick CDN connectivity probe.
   * Returns a human-readable string: "OK - N countries in Xms" or "FAILED after Xms - <reason>".
   */
  async testConnection(): Promise<string> {
    const t0 = Date.now();
    try {
      const body = await this._fetch('/sandbox/indexes/countries.json');
      const ms = Date.now() - t0;
      const countries = JSON.parse(body) as string[];
      return `OK - ${countries.length} countries in ${ms}ms`;
    } catch (err) {
      const ms = Date.now() - t0;
      const msg = err instanceof Error ? err.message : String(err);
      return `FAILED after ${ms}ms - ${msg}`;
    }
  }
}
