import { EXIT, type ExitCode } from './types.ts';

/** A handled failure with a stable code. Configuration and execution problems exit 2. */
export class AuditError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(code: string, message: string, exitCode: ExitCode = EXIT.error) {
    super(message);
    this.name = 'AuditError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function isAuditError(error: unknown): error is AuditError {
  return error instanceof AuditError;
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
