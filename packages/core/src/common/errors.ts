/**
 * Error hierarchy for the whole application.
 *
 * Every failure that crosses a layer boundary is converted into an `AppError`
 * so that the job state machine, the HTTP API and the UI all speak the same
 * language: a stable machine-readable `code`, a human message and optional
 * structured details.
 */

export type ErrorCode =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'CONFIGURATION'
  | 'PROVIDER'
  | 'MEDIA'
  | 'STORAGE'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'INTERNAL';

export interface SerializedError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code: ErrorCode = 'INTERNAL',
    details?: Record<string, unknown>,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }

  /** HTTP status code that best represents this error. */
  get httpStatus(): number {
    switch (this.code) {
      case 'VALIDATION':
        return 400;
      case 'NOT_FOUND':
        return 404;
      case 'CONFLICT':
        return 409;
      case 'CONFIGURATION':
        return 412;
      case 'PROVIDER':
      case 'STORAGE':
        return 502;
      case 'TIMEOUT':
        return 504;
      case 'CANCELLED':
        return 499;
      default:
        return 500;
    }
  }

  /** Whether repeating the same operation could reasonably succeed. */
  get retryable(): boolean {
    return false;
  }

  toJSON(): SerializedError {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }

  /** Normalises any thrown value into an `AppError`. */
  static from(error: unknown): AppError {
    if (error instanceof AppError) return error;
    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        return new CancelledError('Operation was cancelled', { cause: error });
      }
      if (error.name === 'TimeoutError') {
        return new TimeoutError(error.message, undefined, { cause: error });
      }
      return new AppError(error.message, 'INTERNAL', undefined, { cause: error });
    }
    return new AppError(String(error), 'INTERNAL');
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'VALIDATION', details);
  }
}

export class NotFoundError extends AppError {
  constructor(entity: string, id: string) {
    super(`${entity} "${id}" was not found`, 'NOT_FOUND', { entity, id });
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'CONFLICT', details);
  }
}

export class ConfigurationError extends AppError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'CONFIGURATION', details);
  }
}

export class MediaError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, options?: { cause?: unknown }) {
    super(message, 'MEDIA', details, options);
  }
}

export class StorageError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, options?: { cause?: unknown }) {
    super(message, 'STORAGE', details, options);
  }

  override get retryable(): boolean {
    return true;
  }
}

export class CancelledError extends AppError {
  constructor(message = 'Operation was cancelled', options?: { cause?: unknown }) {
    super(message, 'CANCELLED', undefined, options);
  }
}

export class TimeoutError extends AppError {
  constructor(message: string, details?: Record<string, unknown>, options?: { cause?: unknown }) {
    super(message, 'TIMEOUT', details, options);
  }

  override get retryable(): boolean {
    return true;
  }
}

export type ProviderName = 'kling' | 'meshy';

export class ProviderError extends AppError {
  readonly provider: ProviderName;
  readonly status?: number;
  readonly providerCode?: string | number;

  constructor(
    provider: ProviderName,
    message: string,
    init: {
      status?: number;
      providerCode?: string | number;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {},
  ) {
    super(
      message,
      'PROVIDER',
      {
        provider,
        ...(init.status !== undefined ? { status: init.status } : {}),
        ...(init.providerCode !== undefined ? { providerCode: init.providerCode } : {}),
        ...init.details,
      },
      { cause: init.cause },
    );
    this.provider = provider;
    this.status = init.status;
    this.providerCode = init.providerCode;
  }

  /** Network failures (no status), rate limits and 5xx responses are transient. */
  override get retryable(): boolean {
    return this.status === undefined || this.status === 429 || this.status >= 500;
  }
}
