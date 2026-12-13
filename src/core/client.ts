import axios, { AxiosInstance, AxiosError, AxiosRequestConfig } from 'axios';
import * as crypto from 'crypto';
import {
  IdempotencyStore,
  MpesaConfig,
  MpesaEnvironment,
  MpesaHooks,
  MpesaLogger,
  RequestOptions,
} from './types';
import {
  MpesaError,
  MpesaAuthError,
  MpesaNetworkError,
  MpesaResponseError,
  TimeoutError,
  MaxRetriesExceededError,
  CircuitBreakerOpenError,
  RequestAbortedError,
  IdempotencyConflictError,
} from './errors';
import { calculateJitteredBackoff, parseRetryAfter, sanitizeForLogging, sleep } from './utils';
import { resolveCredentials } from './config';
import { CircuitBreaker, CircuitBreakerConfig } from './circuit-breaker';
import { createTokenStorageScope } from './token-storage';

const BASE_URLS = {
  sandbox: 'https://sandbox.safaricom.co.ke',
  production: 'https://api.safaricom.co.ke',
} as const;

interface TelemetryContext {
  environment: MpesaEnvironment;
  logger?: MpesaLogger;
  hooks?: MpesaHooks;
  circuitBreaker?: CircuitBreaker;
  idempotencyStore?: IdempotencyStore;
  idempotencyTtlMs?: number;
  tenantScope?: string;
}

const clientTelemetry = new WeakMap<AxiosInstance, TelemetryContext>();

export function getClientCircuitBreaker(httpClient: AxiosInstance): CircuitBreaker | null {
  return clientTelemetry.get(httpClient)?.circuitBreaker ?? null;
}

export function safeInvokeHook<T>(hook: ((event: T) => void) | undefined, event: T): void {
  if (typeof hook !== 'function') {
    return;
  }
  try {
    hook(event);
  } catch {
    // Telemetry hook errors must never abort payment or token flows
  }
}

export function safeLog(
  logger: MpesaLogger | undefined,
  level: keyof MpesaLogger,
  message: string,
  meta?: Record<string, unknown>,
): void {
  const fn = logger?.[level];
  if (typeof fn !== 'function') {
    return;
  }
  try {
    const safeMeta = meta ? sanitizeForLogging(meta) : undefined;
    fn.call(logger, message, safeMeta);
  } catch {
    // Logger errors must never abort payment or token flows
  }
}

export function getBaseUrl(env: MpesaEnvironment): string {
  return BASE_URLS[env];
}

export function createHttpClient(config: MpesaConfig): AxiosInstance {
  const { consumerKey, environment: rawEnv } = resolveCredentials(config);
  const environment = rawEnv ?? 'sandbox';
  const baseURL = getBaseUrl(environment);
  const timeout = config.timeout ?? 30000;

  const axiosConfig: AxiosRequestConfig = {
    baseURL,
    timeout,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
  };

  if (config.httpAgent !== undefined) {
    axiosConfig.httpAgent = config.httpAgent;
  }
  if (config.httpsAgent !== undefined) {
    axiosConfig.httpsAgent = config.httpsAgent;
  }
  if (config.proxy !== undefined) {
    axiosConfig.proxy = config.proxy;
  }

  const instance = axios.create(axiosConfig);

  let circuitBreaker: CircuitBreaker | undefined;
  if (config.circuitBreaker) {
    const breakerConfig: CircuitBreakerConfig =
      config.circuitBreaker === true ? {} : config.circuitBreaker;
    circuitBreaker = new CircuitBreaker(breakerConfig, config.hooks?.onCircuitStateChange);
  }

  const tenantScope = consumerKey
    ? createTokenStorageScope(environment, consumerKey)
    : `${environment}:default`;

  clientTelemetry.set(instance, {
    environment,
    logger: config.logger,
    hooks: config.hooks,
    circuitBreaker,
    idempotencyStore: config.idempotencyStore,
    idempotencyTtlMs: config.idempotencyTtlMs,
    tenantScope,
  });

  instance.interceptors.request.use(
    (requestConfig) => requestConfig,
    (error) => Promise.reject(error),
  );

  instance.interceptors.response.use(
    (response) => response,
    (error: AxiosError) => Promise.reject(transformAxiosError(error)),
  );

  return instance;
}

function extractRetryAfterHeader(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }

  const headerObj = headers as { get?: (name: string) => unknown } & Record<string, unknown>;
  if (typeof headerObj.get === 'function') {
    const val = headerObj.get('retry-after');
    if (typeof val === 'string' || typeof val === 'number') {
      return String(val);
    }
  }

  for (const [key, value] of Object.entries(headerObj)) {
    if (key.toLowerCase() === 'retry-after' && value !== undefined && value !== null) {
      return Array.isArray(value) ? String(value[0]) : String(value);
    }
  }

  return undefined;
}

function transformAxiosError(error: AxiosError): Error {
  if (
    axios.isCancel(error) ||
    error.code === 'ERR_CANCELED' ||
    error.name === 'CanceledError' ||
    error.name === 'AbortError'
  ) {
    return new RequestAbortedError(error.message || 'Request was aborted');
  }

  if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
    return new TimeoutError('Request timed out');
  }

  if (!error.response) {
    const details = typeof error.toJSON === 'function' ? error.toJSON() : undefined;
    return new MpesaNetworkError(error.message || 'Network error occurred', details);
  }

  const { status, data, headers } = error.response;
  const responseData = (data ?? {}) as Record<string, unknown>;
  const retryAfter = extractRetryAfterHeader(headers);

  const errorMessage =
    (typeof responseData.errorMessage === 'string' && responseData.errorMessage) ||
    (typeof responseData.ResponseDescription === 'string' && responseData.ResponseDescription) ||
    (typeof responseData.message === 'string' && responseData.message) ||
    error.message ||
    'Unknown error occurred';

  const responseCode =
    (typeof responseData.errorCode === 'string' && responseData.errorCode) ||
    (typeof responseData.ResponseCode === 'string' && responseData.ResponseCode) ||
    String(status);

  return new MpesaResponseError(errorMessage, responseCode, status, responseData, retryAfter);
}

const DEFAULT_RETRY_CONFIG = {
  maxRetries: 3,
  initialDelay: 1000,
  maxDelay: 10000,
  backoffMultiplier: 2,
};

export interface RetryOptions {
  idempotent?: boolean;
  signal?: AbortSignal;
  maxRetryAfterMs?: number;
  onRetry?: (attempt: number, delayMs: number, error: unknown) => void;
}

export async function executeWithRetry<T>(
  requestFn: (attempt: number) => Promise<T>,
  maxRetries: number = DEFAULT_RETRY_CONFIG.maxRetries,
  options: RetryOptions = {},
): Promise<T> {
  const idempotent = options.idempotent ?? true;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? 60000;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted) {
      throw new RequestAbortedError();
    }

    try {
      return await requestFn(attempt);
    } catch (error) {
      lastError = error;

      if (
        error instanceof RequestAbortedError ||
        error instanceof CircuitBreakerOpenError ||
        error instanceof IdempotencyConflictError ||
        error instanceof MpesaAuthError
      ) {
        throw error;
      }

      if (error instanceof TimeoutError || error instanceof MpesaNetworkError) {
        if (!idempotent) {
          throw error;
        }
      } else if (error instanceof MpesaResponseError) {
        if (!shouldRetry(error.statusCode)) {
          throw error;
        }
      } else if (
        error instanceof MpesaError &&
        error.statusCode !== undefined &&
        !shouldRetry(error.statusCode)
      ) {
        throw error;
      }

      if (attempt === maxRetries) {
        throw new MaxRetriesExceededError(maxRetries + 1, lastError);
      }

      let delay: number | null = null;
      if (
        error instanceof MpesaResponseError &&
        (error.statusCode === 429 || error.statusCode === 503) &&
        error.retryAfter !== undefined
      ) {
        delay = parseRetryAfter(error.retryAfter, maxRetryAfterMs);
      }

      if (delay === null) {
        delay = calculateJitteredBackoff(
          attempt,
          DEFAULT_RETRY_CONFIG.initialDelay,
          DEFAULT_RETRY_CONFIG.maxDelay,
          DEFAULT_RETRY_CONFIG.backoffMultiplier,
        );
      }

      options.onRetry?.(attempt + 1, delay, error);
      await sleep(delay, options.signal);
    }
  }

  throw new MaxRetriesExceededError(maxRetries + 1, lastError);
}

function shouldRetry(statusCode?: number): boolean {
  if (statusCode === undefined) {
    return true;
  }

  if (statusCode >= 500 || statusCode === 429) {
    return true;
  }

  return false;
}

export function addAuthHeader(config: AxiosRequestConfig, token: string): AxiosRequestConfig {
  return {
    ...config,
    headers: {
      ...config.headers,
      Authorization: `Bearer ${token}`,
    },
  };
}

export interface TokenProvider {
  getToken(): Promise<string>;
  clearCache(): Promise<void> | void;
  refreshToken(): Promise<string>;
}

export interface AuthenticatedPostOptions {
  maxRetries?: number;
  idempotent?: boolean;
  supportsIdempotency?: boolean;
  requestId?: string;
  timeout?: number;
  signal?: AbortSignal;
  environment?: MpesaEnvironment;
  logger?: MpesaLogger;
  hooks?: MpesaHooks;
  circuitBreaker?: CircuitBreaker;
  idempotencyStore?: IdempotencyStore;
  idempotencyTtlMs?: number;
  tenantScope?: string;
}

const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

function isDefinitiveClientRejection(error: unknown): boolean {
  if (error instanceof CircuitBreakerOpenError) {
    return true;
  }
  if (error instanceof MpesaError && error.statusCode !== undefined) {
    return (
      error.statusCode >= 400 &&
      error.statusCode < 500 &&
      error.statusCode !== 429 &&
      error.statusCode !== 408 &&
      error.statusCode !== 499
    );
  }
  return false;
}

export async function authenticatedPost<T>(
  httpClient: AxiosInstance,
  tokenManager: TokenProvider,
  url: string,
  data: unknown,
  options: AuthenticatedPostOptions = {},
  requestOptions?: RequestOptions,
): Promise<T> {
  const registeredTelemetry = clientTelemetry.get(httpClient);
  const environment = options.environment ?? registeredTelemetry?.environment ?? 'sandbox';
  const logger = options.logger ?? registeredTelemetry?.logger;
  const hooks = options.hooks ?? registeredTelemetry?.hooks;
  const circuitBreaker = options.circuitBreaker ?? registeredTelemetry?.circuitBreaker;
  const idempotencyStore = options.idempotencyStore ?? registeredTelemetry?.idempotencyStore;
  const idempotencyTtlMs =
    options.idempotencyTtlMs ?? registeredTelemetry?.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
  const tenantScope =
    options.tenantScope ?? registeredTelemetry?.tenantScope ?? `${environment}:default`;
  const requestId = requestOptions?.requestId ?? options.requestId ?? crypto.randomUUID();
  const timeout = requestOptions?.timeout ?? options.timeout;
  const signal = requestOptions?.signal ?? options.signal;
  const idempotencyKey = requestOptions?.idempotencyKey;

  if (signal?.aborted) {
    throw new RequestAbortedError();
  }

  let scopedIdempotencyKey: string | null = null;
  if (options.supportsIdempotency && idempotencyStore && idempotencyKey) {
    scopedIdempotencyKey = `${url}:${tenantScope}:${idempotencyKey}`;
    const existing = await idempotencyStore.get<T>(scopedIdempotencyKey);
    if (existing) {
      if (existing.status === 'completed') {
        safeLog(logger, 'debug', `Idempotency cache hit for ${url}`, {
          requestId,
          endpoint: url,
          environment,
        });
        return existing.response as T;
      }
      throw new IdempotencyConflictError(idempotencyKey);
    }

    const acquired = await idempotencyStore.setInProgress(scopedIdempotencyKey, idempotencyTtlMs);
    if (!acquired) {
      const current = await idempotencyStore.get<T>(scopedIdempotencyKey);
      if (current?.status === 'completed') {
        return current.response as T;
      }
      throw new IdempotencyConflictError(idempotencyKey);
    }
  }

  const executePost = async (): Promise<T> => {
    if (circuitBreaker && circuitBreaker.getState() === 'OPEN') {
      throw new CircuitBreakerOpenError(
        circuitBreaker.getNextAttemptAt(),
        circuitBreaker.getFailureCount(),
      );
    }

    let token = await tokenManager.getToken();
    if (signal?.aborted) {
      throw new RequestAbortedError();
    }

    let hasRefreshedOn401 = false;
    const maxRetries = options.maxRetries ?? DEFAULT_RETRY_CONFIG.maxRetries;

    return executeWithRetry(
      async (attempt) => {
        const attemptStart = performance.now();
        const baseConfig: AxiosRequestConfig = {
          ...(timeout !== undefined ? { timeout } : {}),
          ...(signal !== undefined ? { signal } : {}),
          headers: { 'X-Request-ID': requestId },
        };

        safeInvokeHook(hooks?.onRequest, {
          requestId,
          method: 'POST',
          endpoint: url,
          environment,
          attempt,
        });

        safeLog(logger, 'debug', `Daraja POST ${url}`, {
          requestId,
          endpoint: url,
          environment,
          attempt,
          payload: data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined,
        });

        const runAttempt = async (): Promise<T> => {
          try {
            const res = await httpClient.post<T>(url, data, addAuthHeader(baseConfig, token));
            const durationMs = Math.round((performance.now() - attemptStart) * 100) / 100;
            const statusCode = res.status ?? 200;

            safeInvokeHook(hooks?.onResponse, {
              requestId,
              method: 'POST',
              endpoint: url,
              environment,
              durationMs,
              statusCode,
              attempt,
            });

            safeLog(logger, 'info', `Daraja POST ${url} completed`, {
              requestId,
              endpoint: url,
              environment,
              statusCode,
              durationMs,
              attempt,
            });

            return res.data;
          } catch (error) {
            if (
              error instanceof MpesaResponseError &&
              error.statusCode === 401 &&
              !hasRefreshedOn401
            ) {
              hasRefreshedOn401 = true;
              await tokenManager.clearCache();
              token = await tokenManager.refreshToken();
              if (signal?.aborted) {
                throw new RequestAbortedError();
              }
              const retryRes = await httpClient.post<T>(
                url,
                data,
                addAuthHeader(baseConfig, token),
              );
              const durationMs = Math.round((performance.now() - attemptStart) * 100) / 100;
              const statusCode = retryRes.status ?? 200;

              safeInvokeHook(hooks?.onResponse, {
                requestId,
                method: 'POST',
                endpoint: url,
                environment,
                durationMs,
                statusCode,
                attempt,
              });

              safeLog(logger, 'info', `Daraja POST ${url} completed after token refresh`, {
                requestId,
                endpoint: url,
                environment,
                statusCode,
                durationMs,
                attempt,
              });

              return retryRes.data;
            }

            const durationMs = Math.round((performance.now() - attemptStart) * 100) / 100;
            const statusCode = error instanceof MpesaError ? error.statusCode : undefined;

            safeInvokeHook(hooks?.onError, {
              requestId,
              method: 'POST',
              endpoint: url,
              environment,
              durationMs,
              statusCode,
              attempt,
              error,
            });

            safeLog(logger, 'error', `Daraja POST ${url} failed`, {
              requestId,
              endpoint: url,
              environment,
              statusCode,
              durationMs,
              attempt,
              errorMessage: error instanceof Error ? error.message : String(error),
            });

            throw error;
          }
        };

        return circuitBreaker ? circuitBreaker.execute(runAttempt) : runAttempt();
      },
      maxRetries,
      {
        idempotent: options.idempotent ?? true,
        signal,
        onRetry: (retryAttempt, delayMs, error) => {
          safeInvokeHook(hooks?.onRetry, {
            requestId,
            method: 'POST',
            endpoint: url,
            environment,
            attempt: retryAttempt,
            delayMs,
            error,
          });

          safeLog(logger, 'warn', `Retrying Daraja POST ${url}`, {
            requestId,
            endpoint: url,
            environment,
            attempt: retryAttempt,
            delayMs,
          });
        },
      },
    );
  };

  try {
    const result = await executePost();
    if (scopedIdempotencyKey && idempotencyStore) {
      await idempotencyStore.setCompleted(scopedIdempotencyKey, result, idempotencyTtlMs);
    }
    return result;
  } catch (error) {
    if (scopedIdempotencyKey && idempotencyStore && isDefinitiveClientRejection(error)) {
      await idempotencyStore.delete(scopedIdempotencyKey);
    }
    throw error;
  }
}
