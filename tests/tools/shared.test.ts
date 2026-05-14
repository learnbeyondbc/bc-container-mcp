import { describe, it, expect, vi } from 'vitest';
import { sanitizeName, toolOk, toolError, redactDockerEnvArgs, spawnPowerShellWindow } from '../../src/tools/shared.js';
import { AppError, ErrorCode } from '../../src/errors.js';
import type { Logger } from '../../src/logger.js';

// ── Minimal Logger stub ───────────────────────────────────────────────────────

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
  } as unknown as Logger;
}

// ── sanitizeName ──────────────────────────────────────────────────────────────

describe('sanitizeName', () => {
  it('removes characters that are not alphanumeric, dash, or underscore', () => {
    expect(sanitizeName('my.container!')).toBe('mycontainer');
  });

  it('converts uppercase to lowercase', () => {
    expect(sanitizeName('MyContainer')).toBe('mycontainer');
  });

  it('preserves dashes and underscores', () => {
    expect(sanitizeName('my-container_1')).toBe('my-container_1');
  });

  it('returns empty string for all-invalid input', () => {
    expect(sanitizeName('!@#$%')).toBe('');
  });

  it('handles already-clean lowercase name unchanged', () => {
    expect(sanitizeName('bc-sandbox')).toBe('bc-sandbox');
  });

  it('removes spaces', () => {
    expect(sanitizeName('my container')).toBe('mycontainer');
  });
});

// ── toolOk ────────────────────────────────────────────────────────────────────

describe('toolOk', () => {
  it('returns content array with type text', () => {
    const result = toolOk('all good');
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    expect(result.content[0].text).toBe('all good');
  });

  it('does not set isError', () => {
    const result = toolOk('ok') as Record<string, unknown>;
    expect(result['isError']).toBeUndefined();
  });

  it('preserves multiline text', () => {
    const text = 'line1\nline2\nline3';
    expect(toolOk(text).content[0].text).toBe(text);
  });
});

// ── toolError ─────────────────────────────────────────────────────────────────

describe('toolError', () => {
  it('returns isError: true', () => {
    const logger = makeLogger();
    const result = toolError('my_op', new Error('boom'), logger);
    expect(result.isError).toBe(true);
  });

  it('includes operation name and message in text', () => {
    const logger = makeLogger();
    const result = toolError('my_op', new Error('boom'), logger);
    expect(result.content[0].text).toContain('my_op');
    expect(result.content[0].text).toContain('boom');
  });

  it('appends error code when AppError is passed', () => {
    const logger = makeLogger();
    const err = new AppError(ErrorCode.CONTAINER_NOT_FOUND, 'not found');
    const result = toolError('my_op', err, logger);
    expect(result.content[0].text).toContain(ErrorCode.CONTAINER_NOT_FOUND);
  });

  it('calls logger.error with context and message', () => {
    const logger = makeLogger();
    toolError('my_op', new Error('oops'), logger, { container: 'abc' });
    expect(logger.error).toHaveBeenCalledOnce();
    const [ctx, msg] = (logger.error as ReturnType<typeof vi.fn>).mock.calls[0] as [Record<string, unknown>, string];
    expect(ctx['container']).toBe('abc');
    expect(ctx['errorMessage']).toBe('oops');
    expect(msg).toContain('my_op');
  });

  it('handles non-Error thrown values', () => {
    const logger = makeLogger();
    const result = toolError('my_op', 'string thrown', logger);
    expect(result.content[0].text).toContain('string thrown');
    expect(result.isError).toBe(true);
  });
});

// ── redactDockerEnvArgs ───────────────────────────────────────────────────────

describe('redactDockerEnvArgs', () => {
  it('redacts the value of a password env arg', () => {
    const args = ['-e', 'password=s3cr3t', '--name', 'bc'];
    const result = redactDockerEnvArgs(args);
    expect(result).toContain('-e');
    const pwEntry = result.find((a) => a.startsWith('password='));
    expect(pwEntry).toBe('password=[REDACTED]');
  });

  it('is case-insensitive for the key', () => {
    const args = ['-e', 'Password=abc123'];
    const result = redactDockerEnvArgs(args);
    expect(result).toContain('Password=[REDACTED]');
  });

  it('leaves non-password env args intact', () => {
    const args = ['-e', 'username=admin', '-e', 'password=x'];
    const result = redactDockerEnvArgs(args);
    expect(result).toContain('username=admin');
    expect(result).toContain('password=[REDACTED]');
  });

  it('leaves non-env args intact', () => {
    const args = ['run', '--name', 'mycontainer', '--isolation', 'process'];
    const result = redactDockerEnvArgs(args);
    expect(result).toEqual(args);
  });

  it('handles -e at the end of the array without throwing', () => {
    const args = ['run', '-e'];
    const result = redactDockerEnvArgs(args);
    expect(result).toEqual(['run', '-e']);
  });

  it('does not modify the original array', () => {
    const args = ['-e', 'password=secret'];
    const original = [...args];
    redactDockerEnvArgs(args);
    expect(args).toEqual(original);
  });
});

// ── spawnPowerShellWindow ─────────────────────────────────────────────────────

describe('spawnPowerShellWindow', () => {
  it('returns true when exec succeeds', async () => {
    const pm = { exec: vi.fn().mockResolvedValue('') };
    const result = await spawnPowerShellWindow(pm, 'Write-Host "hello"');
    expect(result).toBe(true);
    expect(pm.exec).toHaveBeenCalledOnce();
    // Should use powershell.exe and -EncodedCommand in the launched command
    const [cmd, args] = pm.exec.mock.calls[0];
    expect(cmd).toBe('powershell.exe');
    expect(args[2]).toContain('-EncodedCommand');
  });

  it('returns false when exec throws', async () => {
    const pm = { exec: vi.fn().mockRejectedValue(new Error('fail')) };
    const result = await spawnPowerShellWindow(pm, 'Write-Host "hello"');
    expect(result).toBe(false);
  });

  it('includes -NoExit when option is set', async () => {
    const pm = { exec: vi.fn().mockResolvedValue('') };
    await spawnPowerShellWindow(pm, 'Write-Host "hi"', { noExit: true });
    const launchCmd = pm.exec.mock.calls[0][1][2];
    expect(launchCmd).toContain('-NoExit');
  });

  it('encodes script as base64 UTF-16LE', async () => {
    const pm = { exec: vi.fn().mockResolvedValue('') };
    const script = 'docker logs test -f';
    await spawnPowerShellWindow(pm, script);
    const launchCmd = pm.exec.mock.calls[0][1][2] as string;
    // Extract the base64 part and decode
    const b64Match = launchCmd.match(/-EncodedCommand','([^']+)'/);
    expect(b64Match).not.toBeNull();
    const decoded = Buffer.from(b64Match![1], 'base64').toString('utf16le');
    expect(decoded).toBe(script);
  });
});
