/**
 * Structured error codes with retryable flag.
 * Agents can use the code to decide whether to retry, ask for credentials, or abort.
 */

export enum ErrorCode {
  CONTAINER_NOT_FOUND = 'CONTAINER_NOT_FOUND',
  CONTAINER_NOT_RUNNING = 'CONTAINER_NOT_RUNNING',
  CONTAINER_EXISTS = 'CONTAINER_EXISTS',
  DOCKER_UNAVAILABLE = 'DOCKER_UNAVAILABLE',
  DOCKER_NOT_ACCESSIBLE = 'DOCKER_NOT_ACCESSIBLE',
  DOCKER_NOT_WINDOWS_MODE = 'DOCKER_NOT_WINDOWS_MODE',
  IMAGE_PULL_FAILED = 'IMAGE_PULL_FAILED',
  IMAGE_PULL_TIMEOUT = 'IMAGE_PULL_TIMEOUT',
  POWERSHELL_UNAVAILABLE = 'POWERSHELL_UNAVAILABLE',
  COMMAND_FAILED = 'COMMAND_FAILED',
  COMMAND_TIMEOUT = 'COMMAND_TIMEOUT',
  FILE_TRANSFER_FAILED = 'FILE_TRANSFER_FAILED',
  PUBLISH_FAILED = 'PUBLISH_FAILED',
  TEST_FAILED = 'TEST_FAILED',
  LICENSE_IMPORT_FAILED = 'LICENSE_IMPORT_FAILED',
  DATABASE_OPERATION_FAILED = 'DATABASE_OPERATION_FAILED',
  INVALID_INPUT = 'INVALID_INPUT',
  PATH_VALIDATION_FAILED = 'PATH_VALIDATION_FAILED',
  CONFIRMATION_REQUIRED = 'CONFIRMATION_REQUIRED',
}

export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly retryable: boolean = false,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }

  static wrap(code: ErrorCode, err: unknown, retryable = false): AppError {
    if (err instanceof AppError) return err;
    const message = err instanceof Error ? err.message : String(err);
    return new AppError(code, message, retryable, err);
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
