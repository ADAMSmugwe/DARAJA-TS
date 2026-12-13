/**
 * Tests for E4 Resilience Controls:
 * - Full-jitter exponential backoff
 * - Retry-After header parsing & clamping
 * - AbortSignal cancellation in sleep & requests
 * - Opt-in CircuitBreaker & Mpesa.getCircuitBreakerState()
 * - Custom httpAgent / httpsAgent / proxy configuration
 */

import * as http from 'http';
import * as https from 'https';
import MockAdapter from 'axios-mock-adapter';
import { AxiosInstance } from 'axios';
import Mpesa, {
  calculateJitteredBackoff,
  parseRetryAfter,
  sleep,
  CircuitBreaker,
  CircuitState,
  CircuitBreakerOpenError,
  RequestAbortedError,
  MpesaResponseError,
  MpesaAuthError,
  ValidationError,
  TimeoutError,
} from '../src/index';
import { createHttpClient, executeWithRetry } from '../src/core/client';
import * as utils from '../src/core/utils';

describe('E4 Resilience Controls', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('calculateJitteredBackoff', () => {
    it('should stay bounded within [0, min(maxDelay, initialDelay * multiplier^attempt)]', () => {
      for (let i = 0; i < 50; i++) {
        const delay0 = calculateJitteredBackoff(0, 1000, 10000, 2);
        expect(delay0).toBeGreaterThanOrEqual(0);
        expect(delay0).toBeLessThan(1000);

        const delay4 = calculateJitteredBackoff(4, 1000, 5000, 2);
        expect(delay4).toBeGreaterThanOrEqual(0);
        expect(delay4).toBeLessThan(5000);
      }
    });
  });

  describe('parseRetryAfter', () => {
    it('should parse numeric and string delta-seconds and clamp to maxDelayMs', () => {
      expect(parseRetryAfter(5, 60000)).toBe(5000);
      expect(parseRetryAfter('12', 60000)).toBe(12000);
      expect(parseRetryAfter('999', 30000)).toBe(30000);
      expect(parseRetryAfter(-5, 60000)).toBe(0);
      expect(parseRetryAfter('0', 60000)).toBe(0);
    });

    it('should parse HTTP-date strings and clamp past/distant dates', () => {
      const futureIso = new Date(Date.now() + 8000).toUTCString();
      const parsedFuture = parseRetryAfter(futureIso, 60000);
      expect(parsedFuture).not.toBeNull();
      expect(parsedFuture!).toBeGreaterThan(4000);
      expect(parsedFuture!).toBeLessThanOrEqual(9000);

      const farFutureIso = new Date(Date.now() + 300000).toUTCString();
      expect(parseRetryAfter(farFutureIso, 15000)).toBe(15000);

      const pastIso = new Date(Date.now() - 10000).toUTCString();
      expect(parseRetryAfter(pastIso, 60000)).toBe(0);
    });

    it('should return null for missing or invalid values', () => {
      expect(parseRetryAfter(undefined)).toBeNull();
      expect(parseRetryAfter('')).toBeNull();
      expect(parseRetryAfter('not-a-date')).toBeNull();
      expect(parseRetryAfter(NaN)).toBeNull();
      expect(parseRetryAfter(Infinity)).toBeNull();
    });
  });

  describe('sleep with AbortSignal', () => {
    it('should reject immediately if signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(sleep(5000, controller.signal)).rejects.toThrow(RequestAbortedError);
    });

    it('should clear timeout and reject with RequestAbortedError when aborted mid-sleep', async () => {
      const controller = new AbortController();
      const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
      const removeListenerSpy = jest.spyOn(controller.signal, 'removeEventListener');

      const promise = sleep(10000, controller.signal);
      setTimeout(() => controller.abort(), 15);

      await expect(promise).rejects.toThrow(RequestAbortedError);
      expect(clearTimeoutSpy).toHaveBeenCalled();

      // Normal completion removes abort listener cleanly
      const controller2 = new AbortController();
      const removeSpy2 = jest.spyOn(controller2.signal, 'removeEventListener');
      await sleep(5, controller2.signal);
      expect(removeSpy2).toHaveBeenCalled();
      void removeListenerSpy;
    });
  });

  describe('Retry-After & AbortSignal in executeWithRetry and Mpesa', () => {
    it('should honor Retry-After header on 429 and 503 responses', async () => {
      const delays: number[] = [];
      jest.spyOn(utils, 'sleep').mockImplementation(async (ms: number) => {
        delays.push(ms);
      });

      const futureDate = new Date(Date.now() + 7000).toUTCString();
      const fn = jest
        .fn()
        .mockRejectedValueOnce(new MpesaResponseError('Too Many', '429', 429, {}, '3'))
        .mockRejectedValueOnce(new MpesaResponseError('Busy', '503', 503, {}, futureDate))
        .mockResolvedValue('ok');

      await expect(executeWithRetry(fn, 3, { maxRetryAfterMs: 10000 })).resolves.toBe('ok');
      expect(delays[0]).toBe(3000);
      expect(delays[1]).toBeGreaterThan(3000);
      expect(delays[1]).toBeLessThanOrEqual(10000);
    });

    it('should abort mid-backoff without firing additional attempts', async () => {
      const controller = new AbortController();
      const fn = jest
        .fn()
        .mockRejectedValue(new MpesaResponseError('Server error', '503', 503, {}, '5'));

      const promise = executeWithRetry(fn, 3, { signal: controller.signal });
      setTimeout(() => controller.abort(), 20);

      await expect(promise).rejects.toThrow(RequestAbortedError);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('should fail fast on pre-aborted signal and forward signal on Mpesa methods', async () => {
      const mpesa = new Mpesa({
        consumerKey: 'test_key',
        consumerSecret: 'test_secret',
        shortcode: '174379',
        passkey: 'test_passkey',
        environment: 'sandbox',
        callbackUrl: 'https://example.com/callback',
      });
      const httpClient = (mpesa as unknown as { httpClient: AxiosInstance }).httpClient;
      const mock = new MockAdapter(httpClient);
      mock.onGet('/oauth/v1/generate?grant_type=client_credentials').reply(200, {
        access_token: 'tok',
        expires_in: '3599',
      });

      const controller = new AbortController();
      controller.abort();

      await expect(
        mpesa.stkQuery({ checkoutRequestId: 'cr_1' }, { signal: controller.signal }),
      ).rejects.toThrow(RequestAbortedError);
      expect(mock.history.post.length).toBe(0);

      // Axios ERR_CANCELED mapped to RequestAbortedError and never retried
      mock.onPost('/mpesa/stkpushquery/v1/query').reply(() => {
        const err = new Error('canceled') as Error & { code: string };
        err.code = 'ERR_CANCELED';
        return Promise.reject(err);
      });

      const liveController = new AbortController();
      await expect(
        mpesa.stkQuery({ checkoutRequestId: 'cr_1' }, { signal: liveController.signal }),
      ).rejects.toThrow(RequestAbortedError);
      expect(mock.history.post.length).toBe(1);
    });
  });

  describe('CircuitBreaker & Mpesa integration', () => {
    it('should transition CLOSED -> OPEN -> HALF_OPEN -> CLOSED and ignore 4xx errors', async () => {
      const transitions: Array<{ from: CircuitState; to: CircuitState }> = [];
      const breaker = new CircuitBreaker(
        { failureThreshold: 2, resetTimeoutMs: 40, halfOpenMaxAttempts: 1 },
        (e) => transitions.push({ from: e.from, to: e.to }),
      );

      expect(breaker.getState()).toBe('CLOSED');

      // 4xx validation and auth errors must not trip breaker
      await expect(
        breaker.execute(async () => {
          throw new ValidationError('bad input');
        }),
      ).rejects.toThrow(ValidationError);
      await expect(
        breaker.execute(async () => {
          throw new MpesaAuthError('bad creds', 401);
        }),
      ).rejects.toThrow(MpesaAuthError);
      await expect(
        breaker.execute(async () => {
          throw new MpesaResponseError('bad req', '400', 400);
        }),
      ).rejects.toThrow(MpesaResponseError);
      expect(breaker.getFailureCount()).toBe(0);
      expect(breaker.getState()).toBe('CLOSED');

      // 2 consecutive transient 5xx/timeout failures trip CLOSED -> OPEN
      await expect(
        breaker.execute(async () => {
          throw new MpesaResponseError('down', '500', 500);
        }),
      ).rejects.toThrow(MpesaResponseError);
      expect(breaker.getState()).toBe('CLOSED');
      await expect(
        breaker.execute(async () => {
          throw new TimeoutError('timeout');
        }),
      ).rejects.toThrow(TimeoutError);
      expect(breaker.getState()).toBe('OPEN');

      // Calls while OPEN fail fast with CircuitBreakerOpenError
      await expect(breaker.execute(async () => 'never')).rejects.toThrow(CircuitBreakerOpenError);

      // Wait for resetTimeoutMs -> HALF_OPEN
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(breaker.getState()).toBe('HALF_OPEN');

      // Failing probe in HALF_OPEN -> OPEN again
      await expect(
        breaker.execute(async () => {
          throw new MpesaResponseError('still down', '503', 503);
        }),
      ).rejects.toThrow(MpesaResponseError);
      expect(breaker.getState()).toBe('OPEN');

      // Wait again and succeed probe -> CLOSED
      await new Promise((resolve) => setTimeout(resolve, 50));
      await expect(breaker.execute(async () => 'recovered')).resolves.toBe('recovered');
      expect(breaker.getState()).toBe('CLOSED');
      expect(breaker.getFailureCount()).toBe(0);

      expect(transitions).toEqual([
        { from: 'CLOSED', to: 'OPEN' },
        { from: 'OPEN', to: 'HALF_OPEN' },
        { from: 'HALF_OPEN', to: 'OPEN' },
        { from: 'OPEN', to: 'HALF_OPEN' },
        { from: 'HALF_OPEN', to: 'CLOSED' },
      ]);
    });

    it('should expose null when disabled and live CircuitState on Mpesa when enabled', async () => {
      const disabled = new Mpesa({
        consumerKey: 'k',
        consumerSecret: 's',
        shortcode: '174379',
        passkey: 'p',
        environment: 'sandbox',
      });
      expect(disabled.getCircuitBreakerState()).toBeNull();

      const mpesa = new Mpesa({
        consumerKey: 'k',
        consumerSecret: 's',
        shortcode: '174379',
        passkey: 'p',
        environment: 'sandbox',
        maxRetries: 0,
        circuitBreaker: { failureThreshold: 2, resetTimeoutMs: 5000 },
      });
      expect(mpesa.getCircuitBreakerState()).toBe('CLOSED');

      const httpClient = (mpesa as unknown as { httpClient: AxiosInstance }).httpClient;
      const mock = new MockAdapter(httpClient);
      mock.onGet('/oauth/v1/generate?grant_type=client_credentials').reply(200, {
        access_token: 'tok',
        expires_in: '3599',
      });
      mock.onPost('/mpesa/stkpushquery/v1/query').reply(503, { errorMessage: 'Down' });

      await expect(mpesa.stkQuery({ checkoutRequestId: 'cr_1' })).rejects.toThrow();
      expect(mpesa.getCircuitBreakerState()).toBe('CLOSED');

      await expect(mpesa.stkQuery({ checkoutRequestId: 'cr_2' })).rejects.toThrow();
      expect(mpesa.getCircuitBreakerState()).toBe('OPEN');

      await expect(mpesa.stkQuery({ checkoutRequestId: 'cr_3' })).rejects.toThrow(
        CircuitBreakerOpenError,
      );
      // Fast-failed without issuing a 3rd HTTP POST
      expect(mock.history.post.length).toBe(2);
    });
  });

  describe('Corporate proxy & custom httpAgent/httpsAgent support', () => {
    it('should forward httpAgent, httpsAgent, and proxy to axios client defaults', () => {
      const httpAgent = new http.Agent({ keepAlive: true });
      const httpsAgent = new https.Agent({ keepAlive: true, rejectUnauthorized: true });
      const proxy = {
        protocol: 'http',
        host: 'proxy.corp.local',
        port: 8080,
      };

      const client = createHttpClient({
        consumerKey: 'k',
        consumerSecret: 's',
        shortcode: '174379',
        passkey: 'p',
        environment: 'sandbox',
        httpAgent,
        httpsAgent,
        proxy,
      });

      expect(client.defaults.httpAgent).toBe(httpAgent);
      expect(client.defaults.httpsAgent).toBe(httpsAgent);
      expect(client.defaults.proxy).toEqual(proxy);

      httpAgent.destroy();
      httpsAgent.destroy();
    });
  });
});
