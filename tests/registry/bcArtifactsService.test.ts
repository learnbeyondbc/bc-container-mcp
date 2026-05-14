/**
 * Unit tests for BcArtifactsService.
 *
 * Global `fetch` is stubbed via vi.stubGlobal — no real HTTP calls.
 * Disk caching is not used (in-memory only in the MCP version).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BcArtifactsService } from '../../src/registry/bcArtifactsService.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

function rawEntry(version: string, creationTime = '2024-01-01T00:00:00Z') {
  return { Version: version, CreationTime: creationTime };
}

function mockFetchOk(data: unknown) {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    text: () => Promise.resolve(JSON.stringify(data)),
  });
}

function mockFetchError(status = 404, statusText = 'Not Found') {
  return vi.fn().mockResolvedValue({
    ok: false,
    status,
    statusText,
    text: () => Promise.resolve(''),
  });
}

// ─── URL construction ────────────────────────────────────────────────────────

describe('BcArtifactsService.getArtifactUrl (static, no network)', () => {
  it('constructs the expected CDN URL', () => {
    const url = BcArtifactsService.getArtifactUrl('sandbox', '28.1.12345.67890', 'w1');
    expect(url).toBe(
      'https://bcartifacts-exdbf9fwegejdqak.b02.azurefd.net/sandbox/28.1.12345.67890/w1',
    );
  });

  it('constructs onprem URL correctly', () => {
    const url = BcArtifactsService.getArtifactUrl('onprem', '27.4.45366.46497', 'us');
    expect(url).toBe(
      'https://bcartifacts-exdbf9fwegejdqak.b02.azurefd.net/onprem/27.4.45366.46497/us',
    );
  });
});

// ─── Version parsing and sorting ─────────────────────────────────────────────

describe('BcArtifactsService - version parsing', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetchOk([]));
  });

  it('maps raw CDN entries to BcArtifactVersion objects', async () => {
    vi.stubGlobal('fetch', mockFetchOk([rawEntry('27.4.45366.46497', '2024-06-01T12:00:00Z')]));
    const svc = new BcArtifactsService();
    const versions = await svc.getVersions('sandbox', 'us');

    expect(versions).toHaveLength(1);
    const v = versions[0];
    expect(v.version).toBe('27.4.45366.46497');
    expect(v.major).toBe(27);
    expect(v.minor).toBe(4);
    expect(v.type).toBe('sandbox');
    expect(v.country).toBe('us');
    expect(v.creationTime).toBe('2024-06-01T12:00:00Z');
    expect(v.artifactUrl).toBe(
      'https://bcartifacts-exdbf9fwegejdqak.b02.azurefd.net/sandbox/27.4.45366.46497/us',
    );
  });

  it('sorts newest-first: by major desc, then minor desc, then patch desc', async () => {
    const raw = [
      rawEntry('26.5.0.0'),
      rawEntry('27.4.0.0'),
      rawEntry('27.3.0.0'),
      rawEntry('26.6.0.0'),
    ];
    vi.stubGlobal('fetch', mockFetchOk(raw));
    const svc = new BcArtifactsService();
    const versions = await svc.getVersions('sandbox', 'w1');

    // All major-27 entries precede all major-26 entries
    const majors = versions.map((v) => v.major);
    expect(majors.indexOf(27)).toBeLessThan(majors.indexOf(26));

    // Within major 27: minor 4 before minor 3
    const v27 = versions.filter((v) => v.major === 27);
    expect(v27[0].minor).toBe(4);
    expect(v27[1].minor).toBe(3);
  });

  it('handles malformed version strings (major/minor default to 0)', async () => {
    vi.stubGlobal('fetch', mockFetchOk([rawEntry('not-a-version')]));
    const svc = new BcArtifactsService();
    const versions = await svc.getVersions('sandbox', 'us');
    expect(versions[0].major).toBe(0);
    expect(versions[0].minor).toBe(0);
  });

  it('returns empty array for empty index', async () => {
    vi.stubGlobal('fetch', mockFetchOk([]));
    const svc = new BcArtifactsService();
    const versions = await svc.getVersions('sandbox', 'w1');
    expect(versions).toHaveLength(0);
  });
});

// ─── getLatestForMajor ────────────────────────────────────────────────────────

describe('BcArtifactsService.getLatestForMajor', () => {
  it('returns the latest build for the requested major', async () => {
    const raw = [
      rawEntry('28.1.200.0'),
      rawEntry('28.0.100.0'),
      rawEntry('27.4.999.0'),
      rawEntry('28.1.300.0'),   // newer build same minor
    ];
    vi.stubGlobal('fetch', mockFetchOk(raw));
    const svc = new BcArtifactsService();
    const result = await svc.getLatestForMajor('sandbox', 'w1', 28);

    expect(result).toBeDefined();
    expect(result!.major).toBe(28);
    // 28.1.300.0 > 28.1.200.0 > 28.0.100.0 — patch numeric sort
    expect(result!.version).toBe('28.1.300.0');
  });

  it('returns undefined when no entry matches the major', async () => {
    vi.stubGlobal('fetch', mockFetchOk([rawEntry('27.4.0.0')]));
    const svc = new BcArtifactsService();
    const result = await svc.getLatestForMajor('sandbox', 'w1', 28);
    expect(result).toBeUndefined();
  });
});

// ─── getVersionsForMajor ─────────────────────────────────────────────────────

describe('BcArtifactsService.getVersionsForMajor', () => {
  it('returns all builds for the requested major, sorted newest-first', async () => {
    const raw = [
      rawEntry('28.1.200.0'),
      rawEntry('27.4.999.0'),
      rawEntry('28.0.100.0'),
      rawEntry('26.5.0.0'),
      rawEntry('28.1.300.0'),
    ];
    vi.stubGlobal('fetch', mockFetchOk(raw));
    const svc = new BcArtifactsService();
    const result = await svc.getVersionsForMajor('sandbox', 'w1', 28);

    expect(result).toHaveLength(3);
    expect(result.every(v => v.major === 28)).toBe(true);
    expect(result[0].version).toBe('28.1.300.0');
    expect(result[1].version).toBe('28.1.200.0');
    expect(result[2].version).toBe('28.0.100.0');
  });

  it('returns empty array when no entry matches the major', async () => {
    vi.stubGlobal('fetch', mockFetchOk([rawEntry('27.4.0.0')]));
    const svc = new BcArtifactsService();
    const result = await svc.getVersionsForMajor('sandbox', 'w1', 28);
    expect(result).toHaveLength(0);
  });
});

// ─── getLatestPerMajor ───────────────────────────────────────────────────────

describe('BcArtifactsService.getLatestPerMajor', () => {
  it('returns one entry per major version, newest major first', async () => {
    const raw = [
      rawEntry('28.1.300.0'),
      rawEntry('28.0.100.0'),
      rawEntry('27.4.999.0'),
      rawEntry('27.3.500.0'),
      rawEntry('26.5.0.0'),
      rawEntry('25.0.100.0'),
    ];
    vi.stubGlobal('fetch', mockFetchOk(raw));
    const svc = new BcArtifactsService();
    const result = await svc.getLatestPerMajor('sandbox', 'w1');

    expect(result).toHaveLength(4);
    expect(result.map(v => v.major)).toEqual([28, 27, 26, 25]);
    // Each entry is the latest for its major
    expect(result[0].version).toBe('28.1.300.0');
    expect(result[1].version).toBe('27.4.999.0');
  });

  it('returns empty array for empty index', async () => {
    vi.stubGlobal('fetch', mockFetchOk([]));
    const svc = new BcArtifactsService();
    const result = await svc.getLatestPerMajor('sandbox', 'w1');
    expect(result).toHaveLength(0);
  });
});

// ─── getLatest ────────────────────────────────────────────────────────────────

describe('BcArtifactsService.getLatest', () => {
  it('returns the overall newest version', async () => {
    const raw = [rawEntry('27.4.0.0'), rawEntry('28.1.0.0'), rawEntry('26.0.0.0')];
    vi.stubGlobal('fetch', mockFetchOk(raw));
    const svc = new BcArtifactsService();
    const result = await svc.getLatest('sandbox', 'w1');
    expect(result).toBeDefined();
    expect(result!.major).toBe(28);
  });

  it('returns undefined for empty index', async () => {
    vi.stubGlobal('fetch', mockFetchOk([]));
    const svc = new BcArtifactsService();
    const result = await svc.getLatest('sandbox', 'w1');
    expect(result).toBeUndefined();
  });
});

// ─── In-memory caching ────────────────────────────────────────────────────────

describe('BcArtifactsService - in-memory cache', () => {
  it('only calls fetch once for repeated getVersions with same key', async () => {
    const fetchMock = mockFetchOk([rawEntry('28.0.0.0')]);
    vi.stubGlobal('fetch', fetchMock);
    const svc = new BcArtifactsService();

    await svc.getVersions('sandbox', 'w1');
    await svc.getVersions('sandbox', 'w1');

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fetches separately for different countries', async () => {
    const fetchMock = mockFetchOk([rawEntry('28.0.0.0')]);
    vi.stubGlobal('fetch', fetchMock);
    const svc = new BcArtifactsService();

    await svc.getVersions('sandbox', 'w1');
    await svc.getVersions('sandbox', 'us');

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// ─── CDN error handling ───────────────────────────────────────────────────────

describe('BcArtifactsService - CDN error handling', () => {
  it('throws on 404 (non-retryable client error)', async () => {
    vi.stubGlobal('fetch', mockFetchError(404, 'Not Found'));
    const svc = new BcArtifactsService();
    await expect(svc.getVersions('sandbox', 'xx')).rejects.toThrow('404');
  });
});
