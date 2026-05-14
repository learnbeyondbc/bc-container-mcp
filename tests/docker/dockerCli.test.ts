import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DockerCli } from '../../src/docker/dockerCli.js';
import { ProcessManager } from '../../src/process/processManager.js';
import { ErrorCode } from '../../src/errors.js';
import pino from 'pino';

// Silent logger for tests
const logger = pino({ level: 'silent' });

function createMockPm() {
  return {
    exec: vi.fn(),
    spawn: vi.fn(),
    dispose: vi.fn(),
  } as unknown as ProcessManager;
}

describe('DockerCli.checkReadiness', () => {
  let pm: ReturnType<typeof createMockPm>;
  let docker: DockerCli;

  beforeEach(() => {
    pm = createMockPm();
    docker = new DockerCli('docker', pm, logger);
  });

  it('should return ok:true when Docker is running in Windows mode', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockResolvedValueOnce('windows\n');
    const result = await docker.checkReadiness();
    expect(result).toEqual({ ok: true });
  });

  it('should return DOCKER_NOT_WINDOWS_MODE when Docker is in Linux mode', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockResolvedValueOnce('linux\n');
    // isStandaloneDockerEngine: sc query docker
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('service not found'));
    const result = await docker.checkReadiness();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(ErrorCode.DOCKER_NOT_WINDOWS_MODE);
      expect(result.message).toContain('Linux container mode');
      expect(result.message).toContain('Windows containers');
    }
  });

  it('should return DOCKER_NOT_WINDOWS_MODE with daemon.json guidance for standalone engine', async () => {
    (pm.exec as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce('linux\n')   // docker info --format {{.OSType}}
      .mockResolvedValueOnce('RUNNING')   // sc query docker (standalone service)
      .mockRejectedValueOnce(new Error('not found'))  // sc query com.docker.service (no Desktop)
      .mockRejectedValueOnce(new Error('not found')); // hasDaemonJson: cmd /c type fails
    const result = await docker.checkReadiness();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(ErrorCode.DOCKER_NOT_WINDOWS_MODE);
      expect(result.message).toContain('daemon.json');
      expect(result.message).toContain('setup_environment');
    }
  });

  it('should return DOCKER_NOT_ACCESSIBLE on access denied errors', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('open //./pipe/docker_engine: Access is denied.'),
    );
    const result = await docker.checkReadiness();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(ErrorCode.DOCKER_NOT_ACCESSIBLE);
      expect(result.message).toContain('permission denied');
      expect(result.message).toContain('docker-users');
    }
  });

  it('should return DOCKER_NOT_ACCESSIBLE on permission denied errors', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('error during connect: permission denied while trying to connect to the Docker daemon'),
    );
    const result = await docker.checkReadiness();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(ErrorCode.DOCKER_NOT_ACCESSIBLE);
    }
  });

  it('should return DOCKER_UNAVAILABLE when docker binary not found', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('docker is not recognized as an internal or external command'),
    );
    const result = await docker.checkReadiness();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(ErrorCode.DOCKER_UNAVAILABLE);
      expect(result.message).toContain('not installed');
    }
  });

  it('should return DOCKER_UNAVAILABLE when daemon is not running', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Cannot connect to the Docker daemon. Is the docker daemon running?'),
    );
    const result = await docker.checkReadiness();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(ErrorCode.DOCKER_UNAVAILABLE);
      expect(result.message).toContain('not running');
    }
  });
});

describe('DockerCli.classifyDockerError', () => {
  it('should classify "not recognized" as not-installed', () => {
    expect(DockerCli.classifyDockerError(new Error('docker is not recognized as an internal or external command'))).toBe('not-installed');
  });

  it('should classify "Access is denied" as access-denied', () => {
    expect(DockerCli.classifyDockerError(new Error('open //./pipe/docker_engine: Access is denied.'))).toBe('access-denied');
  });

  it('should classify "permission denied" as access-denied', () => {
    expect(DockerCli.classifyDockerError(new Error('permission denied while trying to connect'))).toBe('access-denied');
  });

  it('should classify "Cannot connect" as not-running', () => {
    expect(DockerCli.classifyDockerError(new Error('Cannot connect to the Docker daemon'))).toBe('not-running');
  });

  it('should classify "timed out" as timeout', () => {
    expect(DockerCli.classifyDockerError(new Error('operation timed out'))).toBe('timeout');
  });

  it('should classify unknown errors as unknown', () => {
    expect(DockerCli.classifyDockerError(new Error('some other thing happened'))).toBe('unknown');
  });
});

describe('DockerCli.getApiStatus', () => {
  let pm: ReturnType<typeof createMockPm>;
  let docker: DockerCli;

  beforeEach(() => {
    pm = createMockPm();
    docker = new DockerCli('docker', pm, logger);
  });

  it('should return accessible:true when docker info succeeds', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockResolvedValueOnce('some info output');
    const result = await docker.getApiStatus();
    expect(result.accessible).toBe(true);
  });

  it('should return accessible:false with reason access-denied on pipe error', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('open //./pipe/docker_engine: Access is denied.'),
    );
    const result = await docker.getApiStatus();
    expect(result.accessible).toBe(false);
    if (!result.accessible) {
      expect(result.reason).toBe('access-denied');
    }
  });

  it('should return accessible:false with reason not-running on connection error', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Cannot connect to the Docker daemon. Is the docker daemon running?'),
    );
    const result = await docker.getApiStatus();
    expect(result.accessible).toBe(false);
    if (!result.accessible) {
      expect(result.reason).toBe('not-running');
    }
  });
});

describe('DockerCli.hasImage', () => {
  let pm: ReturnType<typeof createMockPm>;
  let docker: DockerCli;

  beforeEach(() => {
    pm = createMockPm();
    docker = new DockerCli('docker', pm, logger);
  });

  it('should return true when image exists locally', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockResolvedValueOnce('[{"Id":"sha256:abc123"}]');
    const result = await docker.hasImage('mcr.microsoft.com/businesscentral:ltsc2022');
    expect(result).toBe(true);
  });

  it('should return false when image does not exist', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Error: No such image: mcr.microsoft.com/businesscentral:ltsc2022'),
    );
    const result = await docker.hasImage('mcr.microsoft.com/businesscentral:ltsc2022');
    expect(result).toBe(false);
  });

  it('should return false on timeout', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Process "docker" timed out after 10000ms'),
    );
    const result = await docker.hasImage('some-image');
    expect(result).toBe(false);
  });
});

describe('DockerCli.pullImageWithRetry', () => {
  let pm: ReturnType<typeof createMockPm>;
  let docker: DockerCli;

  beforeEach(() => {
    pm = createMockPm();
    docker = new DockerCli('docker', pm, logger);
  });

  it('should succeed on first attempt', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockResolvedValueOnce('Pull complete\n');
    await docker.pullImageWithRetry('test-image', 10_000, 2);
    expect(pm.exec).toHaveBeenCalledTimes(1);
  });

  it('should throw IMAGE_PULL_TIMEOUT on timeout error without retrying', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Process "docker" timed out after 900000ms'),
    );
    try {
      await docker.pullImageWithRetry('test-image', 900_000, 2);
      expect.fail('Should have thrown');
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe(ErrorCode.IMAGE_PULL_TIMEOUT);
      // Should NOT retry on timeout: only 1 call
      expect(pm.exec).toHaveBeenCalledTimes(1);
    }
  });

  it('should throw IMAGE_PULL_FAILED on non-timeout error', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('unauthorized: authentication required'),
    );
    try {
      await docker.pullImageWithRetry('test-image', 10_000, 1);
      expect.fail('Should have thrown');
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe(ErrorCode.IMAGE_PULL_FAILED);
    }
  });

  it('should retry on transient socket error then succeed', async () => {
    const execMock = pm.exec as ReturnType<typeof vi.fn>;
    execMock
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce('Pull complete\n');

    await docker.pullImageWithRetry('test-image', 10_000, 2);
    expect(pm.exec).toHaveBeenCalledTimes(2);
  });

  it('should not retry on non-transient errors', async () => {
    (pm.exec as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('manifest unknown: manifest unknown'),
    );
    try {
      await docker.pullImageWithRetry('bad-image:nonexistent', 10_000, 2);
      expect.fail('Should have thrown');
    } catch (err: unknown) {
      expect((err as { code: string }).code).toBe(ErrorCode.IMAGE_PULL_FAILED);
      // Only 1 call because the error is not transient
      expect(pm.exec).toHaveBeenCalledTimes(1);
    }
  });
});
