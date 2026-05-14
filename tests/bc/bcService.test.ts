/**
 * Unit tests for BcService focused on idempotency and error handling paths
 * introduced in the hardening pass.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BcService } from '../../src/bc/bcService.js';
import { ContainerExec } from '../../src/docker/containerExec.js';
import { FileTransfer } from '../../src/docker/fileTransfer.js';
import { DockerCli } from '../../src/docker/dockerCli.js';
import type { Logger } from '../../src/logger.js';

// ── Stubs ─────────────────────────────────────────────────────────────────────

function makeLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as unknown as Logger;
}

function makeContainerExec(overrides: Partial<InstanceType<typeof ContainerExec>> = {}): ContainerExec {
  return {
    exec: vi.fn().mockResolvedValue(''),
    execNav: vi.fn().mockResolvedValue(''),
    getServerInstance: vi.fn().mockResolvedValue('BC'),
    ...overrides,
  } as unknown as ContainerExec;
}

function makeDockerCli(): DockerCli {
  return {
    run: vi.fn().mockResolvedValue(''),
    isRunning: vi.fn().mockResolvedValue(true),
  } as unknown as DockerCli;
}

function makeFileTransfer(): FileTransfer {
  return {
    transferFile: vi.fn().mockResolvedValue(undefined),
  } as unknown as FileTransfer;
}

function makeService(execOverrides: Partial<InstanceType<typeof ContainerExec>> = {}): {
  service: BcService;
  containerExec: ContainerExec;
} {
  const containerExec = makeContainerExec(execOverrides);
  const service = new BcService(containerExec, makeFileTransfer(), makeDockerCli(), makeLogger());
  return { service, containerExec };
}

// ── addUser ───────────────────────────────────────────────────────────────────

describe('addUser', () => {
  it('returns success message when user is created', async () => {
    const { service } = makeService();
    const result = await service.addUser('bc-dev', 'alice', 'P@ss', 'SUPER');
    expect(result).toContain('alice');
    expect(result).toContain('SUPER');
  });

  it('returns idempotent message when user already exists', async () => {
    const { service } = makeService({
      execNav: vi.fn().mockRejectedValue(new Error('The user already exists in the system')),
    });
    const result = await service.addUser('bc-dev', 'alice', 'P@ss', 'SUPER');
    expect(result).toContain('already exists');
    expect(result).not.toThrowError;
  });

  it('returns idempotent message when permission already assigned', async () => {
    const { service } = makeService({
      execNav: vi.fn().mockRejectedValue(new Error('The permission has already been assigned to the user')),
    });
    const result = await service.addUser('bc-dev', 'alice', 'P@ss', 'SUPER');
    expect(result).toContain('already exists');
  });

  it('rethrows non-idempotent errors', async () => {
    const { service } = makeService({
      execNav: vi.fn().mockRejectedValue(new Error('Access denied')),
    });
    await expect(service.addUser('bc-dev', 'alice', 'P@ss', 'SUPER')).rejects.toThrow('Access denied');
  });
});

// ── installTestToolkit ────────────────────────────────────────────────────────

describe('installTestToolkit', () => {
  const frameworkApps = [
    { Name: 'Microsoft_Any.app', FullName: 'C:\\TestToolkit\\Microsoft_Any.app' },
    { Name: 'Microsoft_Library Assert.app', FullName: 'C:\\TestToolkit\\Microsoft_Library Assert.app' },
  ];

  it('counts "already published" apps as published (not errors)', async () => {
    const containerExec = makeContainerExec({
      exec: vi.fn().mockResolvedValue(JSON.stringify(frameworkApps)),
      execNav: vi.fn()
        .mockRejectedValueOnce(new Error('The extension is already published'))
        .mockRejectedValueOnce(new Error('already published in the tenant')),
    });
    const service = new BcService(containerExec, makeFileTransfer(), makeDockerCli(), makeLogger());
    const result = await service.installTestToolkit('bc-dev', 'framework');
    // Both apps counted as published (2/2), no failure section
    expect(result).toContain('2/2 apps');
    expect(result).not.toContain('Failed');
  });

  it('reports actual failures separately from already-published', async () => {
    const containerExec = makeContainerExec({
      exec: vi.fn().mockResolvedValue(JSON.stringify(frameworkApps)),
      execNav: vi.fn()
        .mockResolvedValueOnce('ok')
        .mockRejectedValueOnce(new Error('Some unexpected error')),
    });
    const service = new BcService(containerExec, makeFileTransfer(), makeDockerCli(), makeLogger());
    const result = await service.installTestToolkit('bc-dev', 'framework');
    // 1 published, 1 failed → "1/2 apps" with a Failed section
    expect(result).toContain('1/2 apps');
    expect(result).toContain('Failed');
  });

  it('succeeds when all apps install cleanly', async () => {
    const containerExec = makeContainerExec({
      exec: vi.fn().mockResolvedValue(JSON.stringify(frameworkApps)),
      execNav: vi.fn().mockResolvedValue('ok'),
    });
    const service = new BcService(containerExec, makeFileTransfer(), makeDockerCli(), makeLogger());
    const result = await service.installTestToolkit('bc-dev', 'framework');
    expect(result).toContain('2/2 apps');
    expect(result).not.toContain('Failed');
  });
});
