/**
 * Shared utilities for MCP tool handlers.
 *
 * Centralises container name sanitization, error response formatting,
 * and password redaction for safe log output.
 */

import { AppError } from '../errors.js';
import type { Logger } from '../logger.js';

// ── Name sanitization ─────────────────────────────────────────────────────────

/**
 * Sanitize a container name: keep only alphanumeric, dash, and underscore;
 * enforce lowercase for DNS compatibility and consistent BC operations.
 */
export function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
}

// ── Response helpers ──────────────────────────────────────────────────────────

/** Build a plain success tool response. */
export function toolOk(text: string): { content: [{ type: 'text'; text: string }] } {
  return { content: [{ type: 'text', text }] };
}

/**
 * Log the error with full context and return a structured MCP error response.
 * The error code is appended when available so callers can branch on it.
 */
export function toolError(
  operation: string,
  err: unknown,
  logger: Logger,
  context?: Record<string, unknown>,
): { content: [{ type: 'text'; text: string }]; isError: true } {
  const message = err instanceof Error ? err.message : String(err);
  const code = err instanceof AppError ? err.code : undefined;
  logger.error({ ...context, errorCode: code, errorMessage: message }, `${operation} failed`);
  const suffix = code ? ` [${code}]` : '';
  return {
    content: [{ type: 'text', text: `${operation} failed: ${message}${suffix}` }],
    isError: true,
  };
}

// ── Log-safe argument redaction ───────────────────────────────────────────────

/**
 * Redact password values from docker "-e key=value" arguments for safe log output.
 * Replaces the value of any env pair whose key contains "password" (case-insensitive).
 */
export function redactDockerEnvArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-e' && i + 1 < args.length) {
      const kv = args[i + 1];
      const eqIdx = kv.indexOf('=');
      if (eqIdx !== -1 && kv.substring(0, eqIdx).toLowerCase().includes('password')) {
        result.push('-e', `${kv.substring(0, eqIdx + 1)}[REDACTED]`);
        i++;
        continue;
      }
    }
    result.push(args[i]);
  }
  return result;
}

// ── PowerShell window launcher ────────────────────────────────────────────────

/**
 * Spawn a detached PowerShell window running the given script.
 * Uses -EncodedCommand to avoid all quoting/escaping issues.
 * Returns true if the window was launched, false on failure.
 */
export async function spawnPowerShellWindow(
  pm: { exec: (cmd: string, args: readonly string[], opts?: { timeoutMs?: number }) => Promise<string> },
  script: string,
  options: { noExit?: boolean } = {},
): Promise<boolean> {
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const childArgs = options.noExit
      ? `@('-NoExit','-NoProfile','-EncodedCommand','${encoded}')`
      : `@('-NoProfile','-EncodedCommand','${encoded}')`;
    const launchCmd = `Start-Process -FilePath powershell.exe -ArgumentList ${childArgs}`;
    await pm.exec('powershell.exe', ['-NoProfile', '-Command', launchCmd], { timeoutMs: 5000 });
    return true;
  } catch {
    return false;
  }
}
