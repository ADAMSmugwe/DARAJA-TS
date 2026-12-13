import {
  CircuitBreakerOpenError,
  IdempotencyConflictError,
  InvalidAmountError,
  InvalidEnvironmentError,
  InvalidPhoneNumberError,
  InvalidUrlError,
  MaxRetriesExceededError,
  MissingConfigError,
  MpesaAuthError,
  MpesaError,
  MpesaNetworkError,
  RequestAbortedError,
  TimeoutError,
  ValidationError,
} from './errors';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerConfig {
  failureThreshold?: number;
  resetTimeoutMs?: number;
  halfOpenMaxAttempts?: number;
}

export interface CircuitStateChangeEvent {
  from: CircuitState;
  to: CircuitState;
  failureCount: number;
}

export function isTransientCircuitError(error: unknown): boolean {
  if (
    error instanceof RequestAbortedError ||
    error instanceof CircuitBreakerOpenError ||
    error instanceof IdempotencyConflictError ||
    error instanceof MpesaAuthError ||
    error instanceof ValidationError ||
    error instanceof InvalidAmountError ||
    error instanceof InvalidPhoneNumberError ||
    error instanceof InvalidUrlError ||
    error instanceof MissingConfigError ||
    error instanceof InvalidEnvironmentError
  ) {
    return false;
  }

  if (error instanceof TimeoutError || error instanceof MpesaNetworkError) {
    return true;
  }

  if (error instanceof MaxRetriesExceededError) {
    const root = error.cause ?? error.details;
    return root !== undefined ? isTransientCircuitError(root) : true;
  }

  if (error instanceof MpesaError) {
    if (error.statusCode === undefined) {
      return true;
    }
    return error.statusCode >= 500 || error.statusCode === 429;
  }

  return false;
}

export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenMaxAttempts: number;
  private readonly onStateChange?: (event: CircuitStateChangeEvent) => void;

  private state: CircuitState = 'CLOSED';
  private failureCount = 0;
  private nextAttemptAt = 0;
  private halfOpenSuccesses = 0;
  private halfOpenInFlight = 0;

  constructor(
    config: CircuitBreakerConfig = {},
    onStateChange?: (event: CircuitStateChangeEvent) => void,
  ) {
    this.failureThreshold = Math.max(1, config.failureThreshold ?? 5);
    this.resetTimeoutMs = Math.max(1, config.resetTimeoutMs ?? 30000);
    this.halfOpenMaxAttempts = Math.max(1, config.halfOpenMaxAttempts ?? 1);
    this.onStateChange = onStateChange;
  }

  public getState(): CircuitState {
    if (this.state === 'OPEN' && Date.now() >= this.nextAttemptAt) {
      return 'HALF_OPEN';
    }
    return this.state;
  }

  public getFailureCount(): number {
    return this.failureCount;
  }

  public getNextAttemptAt(): number {
    return this.nextAttemptAt;
  }

  public beforeRequest(): void {
    const now = Date.now();

    if (this.state === 'OPEN') {
      if (now < this.nextAttemptAt) {
        throw new CircuitBreakerOpenError(this.nextAttemptAt, this.failureCount);
      }
      this.transitionTo('HALF_OPEN');
      this.halfOpenSuccesses = 0;
      this.halfOpenInFlight = 0;
    }

    if (this.state === 'HALF_OPEN') {
      if (this.halfOpenInFlight >= this.halfOpenMaxAttempts) {
        throw new CircuitBreakerOpenError(this.nextAttemptAt, this.failureCount);
      }
      this.halfOpenInFlight += 1;
    }
  }

  public recordSuccess(): void {
    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.halfOpenMaxAttempts) {
        this.failureCount = 0;
        this.nextAttemptAt = 0;
        this.halfOpenSuccesses = 0;
        this.transitionTo('CLOSED');
      }
      return;
    }

    this.failureCount = 0;
    this.nextAttemptAt = 0;
  }

  public recordFailure(error: unknown): void {
    if (!isTransientCircuitError(error)) {
      if (this.state === 'HALF_OPEN') {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      }
      return;
    }

    this.failureCount += 1;

    if (this.state === 'HALF_OPEN') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      this.halfOpenSuccesses = 0;
      this.nextAttemptAt = Date.now() + this.resetTimeoutMs;
      this.transitionTo('OPEN');
      return;
    }

    if (this.state === 'CLOSED' && this.failureCount >= this.failureThreshold) {
      this.nextAttemptAt = Date.now() + this.resetTimeoutMs;
      this.transitionTo('OPEN');
    }
  }

  public async execute<T>(fn: () => Promise<T>): Promise<T> {
    this.beforeRequest();

    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  public reset(): void {
    const previousState = this.state;
    this.state = 'CLOSED';
    this.failureCount = 0;
    this.nextAttemptAt = 0;
    this.halfOpenSuccesses = 0;
    this.halfOpenInFlight = 0;
    if (previousState !== 'CLOSED') {
      this.emitStateChange(previousState, 'CLOSED', 0);
    }
  }

  private transitionTo(nextState: CircuitState): void {
    if (this.state === nextState) {
      return;
    }
    const previousState = this.state;
    this.state = nextState;
    this.emitStateChange(previousState, nextState, this.failureCount);
  }

  private emitStateChange(from: CircuitState, to: CircuitState, failureCount: number): void {
    if (typeof this.onStateChange !== 'function') {
      return;
    }
    try {
      this.onStateChange({ from, to, failureCount });
    } catch {
      // Telemetry/state hooks must never crash payment requests
    }
  }
}
