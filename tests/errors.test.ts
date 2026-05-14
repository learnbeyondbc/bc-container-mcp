import { describe, it, expect } from 'vitest';
import { AppError, ErrorCode, isAppError } from '../src/errors.js';

describe('AppError', () => {
  it('should create with code and message', () => {
    const err = new AppError(ErrorCode.CONTAINER_NOT_FOUND, 'not found');
    expect(err.code).toBe('CONTAINER_NOT_FOUND');
    expect(err.message).toBe('not found');
    expect(err.retryable).toBe(false);
    expect(err.name).toBe('AppError');
  });

  it('should create with retryable flag', () => {
    const err = new AppError(ErrorCode.COMMAND_FAILED, 'timeout', true);
    expect(err.retryable).toBe(true);
  });

  it('should preserve cause', () => {
    const cause = new Error('original');
    const err = new AppError(ErrorCode.COMMAND_FAILED, 'wrapped', false, cause);
    expect(err.cause).toBe(cause);
  });

  describe('wrap', () => {
    it('should return existing AppError unchanged', () => {
      const original = new AppError(ErrorCode.CONTAINER_NOT_FOUND, 'test');
      expect(AppError.wrap(ErrorCode.COMMAND_FAILED, original)).toBe(original);
    });

    it('should wrap Error into AppError', () => {
      const wrapped = AppError.wrap(ErrorCode.COMMAND_FAILED, new Error('boom'));
      expect(wrapped.code).toBe('COMMAND_FAILED');
      expect(wrapped.message).toBe('boom');
    });

    it('should wrap string into AppError', () => {
      const wrapped = AppError.wrap(ErrorCode.INVALID_INPUT, 'bad input');
      expect(wrapped.message).toBe('bad input');
    });

    it('should set retryable flag', () => {
      const wrapped = AppError.wrap(ErrorCode.COMMAND_FAILED, new Error('fail'), true);
      expect(wrapped.retryable).toBe(true);
    });
  });
});

describe('isAppError', () => {
  it('should return true for AppError', () => {
    expect(isAppError(new AppError(ErrorCode.COMMAND_FAILED, 'test'))).toBe(true);
  });

  it('should return false for regular Error', () => {
    expect(isAppError(new Error('test'))).toBe(false);
  });

  it('should return false for non-errors', () => {
    expect(isAppError('string')).toBe(false);
    expect(isAppError(null)).toBe(false);
    expect(isAppError(undefined)).toBe(false);
  });
});

describe('ErrorCode', () => {
  it('should have all expected codes', () => {
    expect(ErrorCode.CONTAINER_NOT_FOUND).toBe('CONTAINER_NOT_FOUND');
    expect(ErrorCode.CONTAINER_NOT_RUNNING).toBe('CONTAINER_NOT_RUNNING');
    expect(ErrorCode.FILE_TRANSFER_FAILED).toBe('FILE_TRANSFER_FAILED');
    expect(ErrorCode.PATH_VALIDATION_FAILED).toBe('PATH_VALIDATION_FAILED');
    expect(ErrorCode.CONFIRMATION_REQUIRED).toBe('CONFIRMATION_REQUIRED');
    expect(ErrorCode.DATABASE_OPERATION_FAILED).toBe('DATABASE_OPERATION_FAILED');
  });
});
