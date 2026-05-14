import { describe, it, expect } from 'vitest';
import { ContainerExec } from '../../src/docker/containerExec.js';

describe('ContainerExec.cleanPsError', () => {
  it('should strip ANSI escape sequences', () => {
    const raw = '\x1b[31mError\x1b[0m: something broke';
    expect(ContainerExec.cleanPsError(raw)).toBe('Error: something broke');
  });

  it('should extract structured PS error value from pipe-prefixed lines', () => {
    const raw = [
      'Publish-NAVApp : The app could not be published.',
      '     | The app "MyApp" has already been published.',
      '     | ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~',
    ].join('\n');
    expect(ContainerExec.cleanPsError(raw)).toBe(
      'Publish-NAVApp: The app "MyApp" has already been published.',
    );
  });

  it('should return first non-empty line when no structured format', () => {
    expect(ContainerExec.cleanPsError('simple error message')).toBe('simple error message');
  });

  it('should handle empty input', () => {
    expect(ContainerExec.cleanPsError('')).toBe('');
    expect(ContainerExec.cleanPsError('   ')).toBe('');
  });

  it('should handle multi-line with only whitespace lines', () => {
    expect(ContainerExec.cleanPsError('\n\n  \n')).toBe('');
  });

  it('should skip tilde underline lines', () => {
    const raw = [
      'Get-NAVAppInfo : Cannot find the app.',
      '     | ~~~~~~~~~~~~~~~~~~~~~~~~',
    ].join('\n');
    // No value line (only tilde), falls back to first non-empty
    expect(ContainerExec.cleanPsError(raw)).toBe('Get-NAVAppInfo : Cannot find the app.');
  });
});

describe('ContainerExec.escapePsPath', () => {
  it('should escape single quotes', () => {
    expect(ContainerExec.escapePsPath("C:\\test's folder")).toBe("C:\\test''s folder");
  });

  it('should handle paths without quotes', () => {
    expect(ContainerExec.escapePsPath('C:\\temp\\file.app')).toBe('C:\\temp\\file.app');
  });

  it('should handle multiple quotes', () => {
    expect(ContainerExec.escapePsPath("it's a 'test'")).toBe("it''s a ''test''");
  });
});
