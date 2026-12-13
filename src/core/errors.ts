export class MpesaError extends Error {
  public readonly statusCode?: number;
  public readonly details?: unknown;

  constructor(message: string, statusCode?: number, details?: unknown) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.details = details;

    if (typeof Error.captureStackTrace === 'function') {
      Error.captureStackTrace(this, this.constructor);
    }
  }
}

export class MpesaNetworkError extends MpesaError {
  constructor(message: string, details?: unknown) {
    super(`Network Error: ${message}`, undefined, details);
  }
}

export class MpesaAuthError extends MpesaError {
  constructor(message: string, statusCode?: number, details?: unknown) {
    super(`Authentication Error: ${message}`, statusCode, details);
  }
}

export class InvalidPhoneNumberError extends MpesaError {
  constructor(phone: string) {
    super(
      `Invalid phone number: ${phone}. Phone number must be in format 2547XXXXXXXX (12 digits starting with 254)`,
      400,
    );
  }
}

export class MissingConfigError extends MpesaError {
  constructor(field: string) {
    super(`Missing required configuration: ${field}`, 400);
  }
}

export class MpesaResponseError extends MpesaError {
  public readonly responseCode?: string;
  public readonly retryAfter?: string;

  constructor(
    message: string,
    responseCode?: string,
    statusCode?: number,
    details?: unknown,
    retryAfter?: string,
  ) {
    super(`MPesa API Error: ${message}`, statusCode, details);
    this.responseCode = responseCode;
    this.retryAfter = retryAfter;
  }
}

export class ValidationError extends MpesaError {
  constructor(message: string, details?: unknown) {
    super(`Validation Error: ${message}`, 400, details);
  }
}

export class TimeoutError extends MpesaError {
  constructor(message: string = 'Request timed out') {
    super(message, 408);
  }
}

export class MaxRetriesExceededError extends MpesaError {
  public readonly cause?: unknown;

  constructor(attempts: number, lastError?: unknown) {
    super(`Maximum retry attempts (${attempts}) exceeded`, 503, lastError);
    this.cause = lastError;
  }
}

// TODO: move this somewhere else
export class InvalidUrlError extends MpesaError {
  constructor(url: string, field: string) {
    super(`Invalid URL for ${field}: ${url}. Must be a valid HTTPS URL`, 400);
  }
}

export class InvalidAmountError extends MpesaError {
  constructor(amount: unknown) {
    super(`Invalid amount: ${amount}. Amount must be a positive number greater than 0`, 400);
  }
}

export class InvalidEnvironmentError extends MpesaError {
  constructor(env: string) {
    super(`Invalid env: ${env}. Must be either 'sandbox' or 'production'`, 400);
  }
}

export class CircuitBreakerOpenError extends MpesaError {
  public readonly nextAttemptAt: number;
  public readonly failureCount: number;

  constructor(nextAttemptAt: number, failureCount: number) {
    super(
      `Circuit breaker is OPEN until ${new Date(nextAttemptAt).toISOString()} (${failureCount} recent failures)`,
      503,
      { nextAttemptAt, failureCount },
    );
    this.nextAttemptAt = nextAttemptAt;
    this.failureCount = failureCount;
  }
}

export class RequestAbortedError extends MpesaError {
  constructor(message: string = 'Request was aborted') {
    super(message, 499);
  }
}

export class IdempotencyConflictError extends MpesaError {
  public readonly idempotencyKey: string;

  constructor(idempotencyKey: string) {
    super(`A request with idempotency key "${idempotencyKey}" is already in progress`, 409, {
      idempotencyKey,
    });
    this.idempotencyKey = idempotencyKey;
  }
}
