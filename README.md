# daraja-ts

[![npm version](https://img.shields.io/npm/v/daraja-ts.svg)](https://www.npmjs.com/package/daraja-ts)
[![CI](https://github.com/ADAMSmugwe/daraja-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/ADAMSmugwe/daraja-ts/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.3%2B-blue.svg)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Enterprise-grade, type-safe Node.js & TypeScript SDK for the **Safaricom M-Pesa Daraja API**.  
Built for production payment workloads with dual CommonJS/ESM support, financial idempotency, opt-in circuit breaking, distributed Redis OAuth locking, multi-tenant isolation, framework-agnostic webhook parsers, and an interactive CLI (`daraja` / `mpesa-cli`).

[Why daraja-ts](#why-daraja-ts) · [API Coverage](#daraja-api-coverage) · [Installation](#installation--requirements) · [Quick Start](#quick-start) · [Core APIs](#core-api-usage) · [Resilience](#high-availability--resilience) · [Idempotency](#financial-idempotency) · [Multi-Tenant & Token Locking](#token-storage-distributed-locking--multi-tenant-pool) · [Webhooks](#webhooks--callbacks) · [Configuration](#configuration-reference) · [CLI](#cli-daraja--mpesa-cli)

---

## Why `daraja-ts`

- **Financial Safety First:** Non-idempotent money-moving endpoints (`stkPush`, `b2c`, `b2b`, `reverseTransaction`) never auto-retry on ambiguous network timeouts and support scoped `IdempotencyStore` deduplication (`MemoryIdempotencyStore`, `RedisIdempotencyStore`).
- **High Availability & Resilience:** Full-jitter exponential backoff, clamped `Retry-After` header support, per-request `AbortSignal` cancellation, and an opt-in `CircuitBreaker` that trips strictly on transient infrastructure errors (`5xx`, `429`, timeouts, network errors).
- **Distributed & Multi-Tenant Ready:** `RedisTokenStorage` coordinates multi-pod OAuth refreshes via atomic `SET ... PX ... NX` locks with owner-verified Lua release; `MpesaClientPool` isolates tenants via one-way SHA-256 storage keys (`environment:sha256(consumerKey)`).
- **Framework-Agnostic Callbacks:** Zero-dependency webhook parsers and verification helpers work natively across Next.js App Router, Fastify, Hono, NestJS, AWS Lambda, and Express.
- **Enterprise Networking:** First-class `httpAgent`, `httpsAgent` (mTLS client certificates), and corporate `proxy` forwarding.
- **Security by Default:** Real `RSA_PKCS1_PADDING` security credential encryption, East Africa Time (`Africa/Nairobi`, UTC+3) timestamps, strict positive-integer amount validation, `0600` file token permissions, and automatic secret redaction in logs.
- **Minimal Runtime Footprint:** Only 3 runtime dependencies (`axios`, `commander`, `dotenv`); `express`, `ioredis`, and `bullmq` are strictly optional peer dependencies.

---

## Daraja API Coverage

| Daraja API | Endpoint | SDK Method | Retry & Idempotency Policy |
| :--- | :--- | :--- | :--- |
| **OAuth2 Token Generation** | `/oauth/v1/generate` | `getAccessToken()`, `refreshAccessToken()`, `clearTokenCache()`, `getTokenExpiry()` | Retries `5xx`/`429` & transient errors; never retries `401`/`4xx`; multi-pod Redis lock |
| **Lipa Na M-Pesa Online (STK Push)** | `/mpesa/stkpush/v1/processrequest` | `stkPush()` | Non-idempotent on timeouts (`idempotent: false`); supports `idempotencyKey`, PayBill & Buy Goods Till |
| **STK Push Status Query** | `/mpesa/stkpushquery/v1/query` | `stkQuery()` | Safe retry on `5xx`/`429`/timeout |
| **C2B Register URLs** | `/mpesa/c2b/v2/registerurl` (`v1` optional) | `c2bRegister()` | Safe retry on `5xx`/`429`/timeout |
| **C2B Simulate (Sandbox)** | `/mpesa/c2b/v1/simulate` | `c2bSimulate()` | Safe retry on `5xx`/`429`/timeout |
| **B2C Payment (`v1` & `v3`)** | `/mpesa/b2c/{v1\|v3}/paymentrequest` | `b2c()` | Non-idempotent on timeouts; supports `idempotencyKey` & `v3` `OriginatorConversationID` |
| **Business to Business (B2B)** | `/mpesa/b2b/v1/paymentrequest` | `b2b()` | Non-idempotent on timeouts; supports `idempotencyKey` |
| **Transaction Reversal** | `/mpesa/reversal/v1/request` | `reverseTransaction()` | Non-idempotent on timeouts; supports `idempotencyKey` |
| **Account Balance Query** | `/mpesa/accountbalance/v1/query` | `accountBalance()` | Safe retry on `5xx`/`429`/timeout |
| **Transaction Status Query** | `/mpesa/transactionstatus/v1/query` | `transactionStatus()` | Safe retry on `5xx`/`429`/timeout |
| **Dynamic QR Code** | `/mpesa/qrcode/v1/generate` | `generateQr()` | Safe retry on `5xx`/`429`/timeout |

---

## Installation & Requirements

- **Node.js:** `>= 18.0.0`

```bash
npm install daraja-ts
```

### Optional Peer Dependencies

Install only what your architecture uses:

| Package | Version | Used By |
| :--- | :--- | :--- |
| `express` | `>= 4.0.0` | `mpesaCallbackMiddleware`, `c2bCallbackMiddleware` |
| `ioredis` (or `redis` v4+) | `>= 5.0.0` | `RedisTokenStorage`, `RedisIdempotencyStore` |
| `bullmq` + `ioredis` | `>= 5.0.0` | Optional async webhook worker (`MpesaWebhookQueue`) |

---

## Quick Start

### Dual ESM / CommonJS Initialization

```typescript
// ESM / TypeScript
import Mpesa from 'daraja-ts';

const mpesa = new Mpesa({
  consumerKey: process.env.MPESA_CONSUMER_KEY!,
  consumerSecret: process.env.MPESA_CONSUMER_SECRET!,
  shortcode: process.env.MPESA_SHORTCODE!,
  passkey: process.env.MPESA_PASSKEY!,
  environment: 'sandbox', // 'sandbox' | 'production'
  callbackUrl: 'https://api.example.com/hooks/mpesa',
});
```

```javascript
// CommonJS
const { Mpesa } = require('daraja-ts');

const mpesa = new Mpesa({
  consumerKey: process.env.MPESA_CONSUMER_KEY,
  consumerSecret: process.env.MPESA_CONSUMER_SECRET,
  shortcode: process.env.MPESA_SHORTCODE,
  passkey: process.env.MPESA_PASSKEY,
  environment: 'sandbox',
  callbackUrl: 'https://api.example.com/hooks/mpesa',
});
```

> **Backward Compatibility:** Deprecated v2.0.0 config aliases `cKey`, `cSecret`, and `env` continue to work; canonical `consumerKey`, `consumerSecret`, and `environment` always take precedence when both are supplied.

### STK Push (PayBill & Buy Goods Till)

```typescript
// PayBill (default)
const stk = await mpesa.stkPush({
  amount: 100, // Whole numbers >= 1 (decimals throw InvalidAmountError)
  phone: '0712345678', // Normalizes 07x, 01x, 7x, 1x, 254x, +254x -> 254712345678
  accountReference: 'INV-2026-001',
  transactionDesc: 'Order Payment',
});
console.log(stk.CheckoutRequestID);

// Buy Goods (Till Number)
await mpesa.stkPush({
  amount: 250,
  phone: '0112345678',
  accountReference: 'TILL-42',
  transactionType: 'CustomerBuyGoodsOnline',
  partyB: '123456',
});
```

---

## Core API Usage

```typescript
// 1. Query STK Push status
const status = await mpesa.stkQuery({ checkoutRequestId: 'ws_CO_...' });

// 2. Register C2B URLs (defaults to /mpesa/c2b/v2/registerurl; pass apiVersion: 'v1' if needed)
await mpesa.c2bRegister({
  validationUrl: 'https://api.example.com/mpesa/validation',
  confirmationUrl: 'https://api.example.com/mpesa/confirmation',
  responseType: 'Completed',
});

// 3. Account Balance Query (requires initiatorName, securityCredential, resultUrl, timeoutUrl)
await mpesa.accountBalance({ remarks: 'Daily reconciliation' });

// 4. Business to Business (B2B)
await mpesa.b2b({
  amount: 2500,
  partyB: '600111',
  accountReference: 'INV-2026',
  commandId: 'BusinessPayBill',
});

// 5. Transaction Reversal
await mpesa.reverseTransaction({
  transactionId: 'OEI2AK4Q16',
  amount: 500,
  remarks: 'Customer refund',
});

// 6. Transaction Status Query
await mpesa.transactionStatus({
  transactionId: 'OEI2AK4Q16',
  remarks: 'Verify settlement',
});

// 7. Dynamic QR Code
const qr = await mpesa.generateQr({
  merchantName: 'Acme Store',
  refNo: 'INV-100',
  amount: 350,
  trxCode: 'PB', // 'BG' | 'WA' | 'PB' | 'SM' | 'SB'
});
```

---

## Security & RSA Credentials

### Generating Initiator `SecurityCredential`

B2C, B2B, Account Balance, Reversal, and Transaction Status requests require an RSA-encrypted initiator password using Safaricom's X.509 `.cer` PEM certificate (`RSA_PKCS1_PADDING`):

```typescript
import fs from 'fs';
import Mpesa, { generateSecurityCredential } from 'daraja-ts';

const publicKeyCert = fs.readFileSync('./certs/ProductionCertificate.cer', 'utf-8');
const securityCredential = generateSecurityCredential(
  process.env.MPESA_INITIATOR_PASSWORD!,
  publicKeyCert,
);

const mpesa = new Mpesa({
  consumerKey: process.env.MPESA_CONSUMER_KEY!,
  consumerSecret: process.env.MPESA_CONSUMER_SECRET!,
  shortcode: process.env.MPESA_SHORTCODE!,
  passkey: process.env.MPESA_PASSKEY!,
  environment: 'production',
  initiatorName: process.env.MPESA_INITIATOR_NAME!,
  securityCredential,
  resultUrl: 'https://api.example.com/mpesa/result',
  timeoutUrl: 'https://api.example.com/mpesa/timeout',
});
```

### Three-Layer Daraja Webhook Protection

Safaricom Daraja **does not sign webhook callbacks with HMAC headers**. Protect production callback endpoints with all three controls:

1. **`secretToken`:** Embed a high-entropy token in your registered callback URL (e.g. `?token=<secret>`) or `x-mpesa-token` header and verify in constant time.
2. **`allowedIps`:** Allow-list Safaricom's published callback IPs (`app.set('trust proxy', 1)` when behind Nginx/Cloudflare/ALB).
3. **Server-side verification:** Reconcile payment status directly with Daraja via `mpesa.stkQuery()` or `mpesa.transactionStatus()` before fulfilling orders.

---

## Webhooks & Callbacks

### Framework-Agnostic Parsers & `DARAJA_RESULT_CODES`

Use `verifyCallbackRequest`, `parseStkCallback`, `parseC2bCallback`, `parseDarajaResultCallback` (plus semantic aliases `parseB2cResult`, `parseB2bResult`, `parseReversalResult`, `parseAccountBalanceResult`, `parseTransactionStatusResult`), `parseQueueTimeoutCallback`, and result-code helpers (`describeResultCode`, `isSuccessResult`, `isUserCancelledResult`, `isRetryableResult`) in **Next.js App Router**, **Fastify**, **Hono**, **NestJS**, or **AWS Lambda** with zero Express dependency:

```typescript
// Next.js App Router: app/api/mpesa/callback/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { verifyCallbackRequest, parseStkCallback, describeResultCode } from 'daraja-ts';

export async function POST(request: NextRequest) {
  const body = await request.json();
  const check = verifyCallbackRequest(
    {
      headers: Object.fromEntries(request.headers.entries()),
      query: Object.fromEntries(request.nextUrl.searchParams.entries()),
      body,
    },
    { secretToken: process.env.MPESA_CALLBACK_SECRET_TOKEN },
  );

  if (!check.valid) {
    return NextResponse.json(
      { ResultCode: 1, ResultDesc: check.reason },
      { status: check.statusCode },
    );
  }

  const parsed = parseStkCallback(body);
  if (parsed.isSuccess) {
    // Fulfill after server-side stkQuery verification
    console.log('Paid:', parsed.amount, parsed.mpesaReceiptNumber);
  } else {
    console.log('Failed:', describeResultCode(parsed.resultCode));
  }

  return NextResponse.json({ ResultCode: 0, ResultDesc: 'Accepted' });
}
```

### Express Middleware

```typescript
import express from 'express';
import Mpesa, { mpesaCallbackMiddleware, MpesaRequest } from 'daraja-ts';

const app = express();
app.set('trust proxy', 1);
app.use(express.json());

app.post(
  '/hooks/mpesa',
  mpesaCallbackMiddleware({
    secretToken: process.env.MPESA_CALLBACK_SECRET_TOKEN,
    allowedIps: ['196.201.214.200'],
  }),
  async (req: MpesaRequest, res) => {
    const callback = req.mpesa;
    if (callback?.ResultCode === 0 && callback.CheckoutRequestID) {
      const status = await mpesa.stkQuery({ checkoutRequestId: callback.CheckoutRequestID });
      if (status.ResultCode === '0') {
        console.log(callback.metadata);
      }
    }
    res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
  },
);
```

> **Note:** `verifySignature`, `secretKey`, `signatureHeader`, and `verifyCallbackSignature()` are `@deprecated` and retained only for setups behind a custom HMAC-signing reverse proxy.

---

## High Availability & Resilience

Every `Mpesa` service method accepts `RequestOptions` (`signal`, `timeout`, `requestId`, `idempotencyKey`), and `MpesaConfig` supports:

- **Full-Jitter Backoff & `Retry-After`:** Retries on `429`/`5xx` honor `Retry-After` headers (delta-seconds or HTTP-date, safely capped) before falling back to full-jitter exponential backoff.
- **`AbortSignal` Cancellation:** Aborting `signal` cancels active HTTP calls and retry backoff timers cleanly (`RequestAbortedError`) with zero leaked handles.
- **Opt-In `CircuitBreaker`:** Trips only on transient infrastructure faults (`5xx`, `429`, timeouts, network errors)—never `4xx` client/validation/auth errors. Inspect live state via `mpesa.getCircuitBreakerState()`.
- **Custom Agents & Corporate Proxies:** Forward `httpAgent`, `httpsAgent` (e.g., mTLS certificates), or `proxy` directly to Axios.

```typescript
import https from 'https';
import Mpesa, { CircuitBreakerOpenError, RequestAbortedError } from 'daraja-ts';

const mpesa = new Mpesa({
  consumerKey: process.env.MPESA_CONSUMER_KEY!,
  consumerSecret: process.env.MPESA_CONSUMER_SECRET!,
  shortcode: '174379',
  passkey: process.env.MPESA_PASSKEY!,
  environment: 'production',
  circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 30000, halfOpenMaxAttempts: 1 },
  httpsAgent: new https.Agent({ keepAlive: true }),
  // proxy: { protocol: 'http', host: 'proxy.internal', port: 8080 },
  hooks: {
    onCircuitStateChange: ({ from, to, failureCount }) => {
      console.warn(`Daraja circuit ${from} -> ${to} (${failureCount} failures)`);
    },
  },
});

const controller = new AbortController();
setTimeout(() => controller.abort(), 5000);

try {
  await mpesa.stkQuery({ checkoutRequestId: 'ws_CO_...' }, { signal: controller.signal });
} catch (error) {
  if (error instanceof RequestAbortedError) {
    // Aborted before or during request/backoff
  } else if (error instanceof CircuitBreakerOpenError) {
    // Fast-failed while Daraja upstream is unhealthy
  }
}
```

---

## Financial Idempotency

Attach an `IdempotencyStore` (`MemoryIdempotencyStore` or `RedisIdempotencyStore`) and supply `idempotencyKey` on money-moving operations (`stkPush`, `b2c`, `b2b`, `reverseTransaction`):

- Keys are automatically scoped as `${endpoint}:${tenantScope}:${idempotencyKey}`.
- Completed requests return the cached Daraja response immediately without issuing duplicate HTTP calls.
- Concurrent in-flight duplicates fail fast with `IdempotencyConflictError` (`409`).
- Definitive `4xx` rejections (e.g., `400`/`403`) release the key so corrected payloads can retry; ambiguous `5xx`/timeouts retain the record until TTL expiry (`idempotencyTtlMs`, default 24 hours).

### B2C `v3` + Redis Idempotency Example

```typescript
import Redis from 'ioredis';
import Mpesa, { RedisIdempotencyStore, IdempotencyConflictError } from 'daraja-ts';

const redis = new Redis(process.env.REDIS_URL!);

const mpesa = new Mpesa({
  consumerKey: process.env.MPESA_CONSUMER_KEY!,
  consumerSecret: process.env.MPESA_CONSUMER_SECRET!,
  shortcode: '600000',
  passkey: process.env.MPESA_PASSKEY!,
  environment: 'production',
  initiatorName: process.env.MPESA_INITIATOR_NAME!,
  securityCredential: process.env.MPESA_SECURITY_CREDENTIAL!,
  resultUrl: 'https://api.example.com/mpesa/b2c/result',
  timeoutUrl: 'https://api.example.com/mpesa/b2c/timeout',
  idempotencyStore: new RedisIdempotencyStore(redis),
});

try {
  const payout = await mpesa.b2c(
    {
      amount: 1500,
      phone: '0712345678',
      apiVersion: 'v3', // Posts to /mpesa/b2c/v3/paymentrequest with OriginatorConversationID
    },
    { idempotencyKey: 'payout-invoice-2026-0042' },
  );
  console.log(payout.OriginatorConversationID);
} catch (error) {
  if (error instanceof IdempotencyConflictError) {
    // Another worker is currently executing this payout
  }
}
```

---

## Token Storage, Distributed Locking & Multi-Tenant Pool

Built-in token adapters (`MemoryTokenStorage`, `FileTokenStorage` with `0600` permissions, `RedisTokenStorage` for `ioredis` & `node-redis` v4+, and `MongoDBTokenStorage`) handle token caching automatically:

- **Multi-Pod Distributed Locking:** With `RedisTokenStorage`, `TokenManager` automatically acquires an atomic `SET ... PX ... NX` lock with a unique UUID owner token before refreshing an expired OAuth token, preventing multi-pod refresh storms and releasing via an owner-checked Lua script.
- **Multi-Tenant Isolation (`MpesaClientPool`):** Built-in adapters automatically scope keys to `environment:${sha256(consumerKey).slice(0, 16)}` so tenants sharing Redis/MongoDB never collide and plaintext consumer keys never appear in storage keys.

```typescript
import Redis from 'ioredis';
import { MpesaClientPool, RedisTokenStorage, RedisIdempotencyStore } from 'daraja-ts';

const redis = new Redis(process.env.REDIS_URL!);

const pool = new MpesaClientPool({
  tokenStorage: new RedisTokenStorage(redis),
  idempotencyStore: new RedisIdempotencyStore(redis),
  circuitBreaker: true,
});

pool.register('merchant-a', {
  consumerKey: process.env.MERCHANT_A_KEY!,
  consumerSecret: process.env.MERCHANT_A_SECRET!,
  shortcode: '600111',
  passkey: process.env.MERCHANT_A_PASSKEY!,
  environment: 'production',
});

const client = pool.get('merchant-a');
await client.stkPush(
  {
    amount: 500,
    phone: '0712345678',
    accountReference: 'INV-99',
    callbackUrl: 'https://api.example.com/hooks/merchant-a',
  },
  { idempotencyKey: 'merchant-a-inv-99' },
);
```

---

## Observability & Telemetry

Attach `logger` (`MpesaLogger`) and/or `hooks` (`MpesaHooks`) to `MpesaConfig`. Every logged payload runs through `sanitizeForLogging` (redacting secrets, tokens, keys, passwords, and `SecurityCredential` while handling circular references), every request emits an `X-Request-ID` correlation header, and errors thrown inside user hooks or loggers never abort payment calls.

```typescript
const mpesa = new Mpesa({
  consumerKey: process.env.MPESA_CONSUMER_KEY!,
  consumerSecret: process.env.MPESA_CONSUMER_SECRET!,
  shortcode: '174379',
  passkey: process.env.MPESA_PASSKEY!,
  environment: 'production',
  logger: {
    info: (msg, meta) => logger.info(meta, msg),
    warn: (msg, meta) => logger.warn(meta, msg),
    error: (msg, meta) => logger.error(meta, msg),
  },
  hooks: {
    onRequest: ({ requestId, endpoint, attempt }) => {
      metrics.increment('daraja.request', { endpoint, attempt, requestId });
    },
    onResponse: ({ endpoint, statusCode, durationMs }) => {
      metrics.timing('daraja.latency', durationMs, { endpoint, statusCode });
    },
    onError: ({ endpoint, statusCode, requestId }) => {
      metrics.increment('daraja.error', { endpoint, statusCode, requestId });
    },
    onRetry: ({ endpoint, attempt, delayMs }) => {
      metrics.increment('daraja.retry', { endpoint, attempt, delayMs });
    },
    onTokenRefresh: ({ environment, expiresInSeconds, durationMs }) => {
      metrics.timing('daraja.oauth_refresh', durationMs, { environment, expiresInSeconds });
    },
  },
});
```

---

## Error Handling Reference

All SDK errors extend `MpesaError` and expose `statusCode` and `details`:

| Error Class | HTTP / Status | Retried? | Trips Circuit Breaker? | Description |
| :--- | :--- | :--- | :--- | :--- |
| `MpesaResponseError` | Upstream status | `429` & `5xx` only | `429` & `5xx` only | Non-2xx Daraja API error (`responseCode`, `retryAfter`) |
| `MpesaAuthError` | `401` / varies | Never | Never | Invalid OAuth credentials or disabled auto-refresh |
| `TimeoutError` | `408` | Idempotent calls only | Yes | Request timeout exceeded |
| `MpesaNetworkError` | `undefined` | Idempotent calls only | Yes | Socket/DNS/connection failure without HTTP response |
| `MaxRetriesExceededError` | `503` | — | Unwraps `cause` | Retry budget exhausted (`cause` & `details` preserved) |
| `CircuitBreakerOpenError` | `503` | Never | — | Circuit breaker is `OPEN` (`nextAttemptAt`, `failureCount`) |
| `RequestAbortedError` | `499` | Never | Never | Request or backoff aborted via `AbortSignal` |
| `IdempotencyConflictError` | `409` | Never | Never | Concurrent request with same `idempotencyKey` in progress |
| `ValidationError` | `400` | Never | Never | Missing or malformed parameters / RSA encryption input |
| `InvalidPhoneNumberError` | `400` | Never | Never | Phone number cannot normalize to `254[17]XXXXXXXX` |
| `InvalidAmountError` | `400` | Never | Never | Amount is not a positive integer `>= 1` |
| `InvalidUrlError` | `400` | Never | Never | Callback/result/timeout URL is not valid HTTPS |
| `MissingConfigError` | `400` | Never | Never | Required `MpesaConfig` or tenant entry missing |
| `InvalidEnvironmentError` | `400` | Never | Never | Environment is neither `'sandbox'` nor `'production'` |

```typescript
import {
  MpesaAuthError,
  InvalidPhoneNumberError,
  InvalidAmountError,
  MpesaResponseError,
  CircuitBreakerOpenError,
  IdempotencyConflictError,
} from 'daraja-ts';

try {
  await mpesa.stkPush(
    { amount: 100, phone: '0712345678', accountReference: 'INV-001' },
    { idempotencyKey: 'inv-001' },
  );
} catch (error) {
  if (error instanceof MpesaAuthError) {
    // Check consumerKey / consumerSecret / environment
  } else if (error instanceof InvalidPhoneNumberError || error instanceof InvalidAmountError) {
    // Fail-fast input validation error (no HTTP call was made)
  } else if (error instanceof IdempotencyConflictError) {
    // Concurrent duplicate request already in progress
  } else if (error instanceof CircuitBreakerOpenError) {
    // Upstream Daraja circuit is open until error.nextAttemptAt
  } else if (error instanceof MpesaResponseError) {
    console.error(error.message, error.responseCode, error.statusCode);
  }
}
```

---

## Configuration Reference

### `MpesaConfig`

| Property | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `consumerKey` | `string` | Required* | Daraja Consumer Key (`cKey` deprecated alias supported). |
| `consumerSecret` | `string` | Required* | Daraja Consumer Secret (`cSecret` deprecated alias supported). |
| `environment` | `'sandbox' \| 'production'` | Required* | Target Daraja environment (`env` deprecated alias supported). |
| `shortcode` | `string` | Required | Business Shortcode (5–7 digits). |
| `passkey` | `string` | Required | Lipa Na M-Pesa Online Passkey. |
| `callbackUrl` | `string` | `undefined` | Default HTTPS callback URL for STK Push requests. |
| `resultUrl` | `string` | `undefined` | Default HTTPS result URL for B2C, B2B, Account Balance, Reversal & Status. |
| `timeoutUrl` | `string` | `undefined` | Default HTTPS timeout URL for B2C, B2B, Account Balance, Reversal & Status. |
| `initiatorName` | `string` | `undefined` | Daraja initiator username (B2C, B2B, Balance, Reversal, Status). |
| `securityCredential` | `string` | `undefined` | RSA-encrypted credential from `generateSecurityCredential()`. |
| `maxRetries` | `number` | `3` | Retry budget for `429`/`5xx` (and idempotent timeouts/network errors). Supports `0`. |
| `timeout` | `number` | `30000` | Default request timeout in milliseconds. |
| `autoRefreshToken` | `boolean` | `true` | Automatically refreshes expired OAuth tokens. |
| `tokenStorage` | `TokenStorage` | `MemoryTokenStorage` | Built-in or custom token persistence adapter. |
| `idempotencyStore` | `IdempotencyStore` | `undefined` | `MemoryIdempotencyStore` or `RedisIdempotencyStore` for money-moving endpoints. |
| `idempotencyTtlMs` | `number` | `86400000` | TTL (ms) for stored idempotency records (24 hours). |
| `circuitBreaker` | `CircuitBreakerConfig \| boolean` | `undefined` | Opt-in circuit breaker (`{ failureThreshold: 5, resetTimeoutMs: 30000, halfOpenMaxAttempts: 1 }`). |
| `httpAgent` | `http.Agent` | `undefined` | Custom HTTP agent (e.g., keep-alive pools). |
| `httpsAgent` | `https.Agent` | `undefined` | Custom HTTPS agent (e.g., mTLS client certificates). |
| `proxy` | `MpesaProxyConfig \| false` | `undefined` | Corporate HTTP/HTTPS proxy configuration forwarded to Axios. |
| `logger` | `MpesaLogger` | `undefined` | Structured logger (`debug`, `info`, `warn`, `error`) with automatic secret redaction. |
| `hooks` | `MpesaHooks` | `undefined` | Telemetry hooks (`onRequest`, `onResponse`, `onError`, `onRetry`, `onTokenRefresh`, `onCircuitStateChange`). |

### `RequestOptions` (Optional 2nd Argument on All `Mpesa` Service Methods)

| Property | Type | Description |
| :--- | :--- | :--- |
| `requestId` | `string` | Custom correlation ID forwarded via `X-Request-ID` header and telemetry events (defaults to `crypto.randomUUID()`). |
| `timeout` | `number` | Per-request timeout override in milliseconds. |
| `signal` | `AbortSignal` | Cancels in-flight HTTP requests and retry backoff timers cleanly. |
| `idempotencyKey` | `string` | Deduplication key for `stkPush`, `b2c`, `b2b`, and `reverseTransaction` (requires `idempotencyStore`). |

---

## CLI (`daraja` / `mpesa-cli`)

Test credentials, inspect configuration, and run Daraja operations directly from your terminal (reads `MPESA_*` variables from the environment or local `.env`):

```bash
npx daraja --help
npx daraja config
npx daraja token
npx daraja stk-push -p 254708374149 -a 10 -r INV-001
```

| Command | Description |
| :--- | :--- |
| `stk-push` | Initiate an STK Push payment |
| `stk-query` | Query STK Push transaction status |
| `c2b-register` | Register C2B validation and confirmation URLs |
| `b2c` | Send a Business-to-Customer (B2C) payment |
| `b2b` | Send a Business-to-Business (B2B) payment |
| `balance` | Query organization account balance |
| `reverse` | Reverse an M-Pesa transaction |
| `qr` | Generate a Dynamic M-Pesa QR code |
| `token` | Generate an OAuth access token |
| `config` | Display active non-secret configuration |

---

## Testing & Further Reading

```bash
npm test                 # Run unit test suite
npm run test:coverage    # Run tests with coverage report
npm run test:live        # Live sandbox check (requires .env from .env.example)
```

- [Quick Start Guide](QUICKSTART.md)
- [Advanced Features (Queue, Storage Adapters, Middleware)](ADVANCED_FEATURES.md)
- [Runnable Examples](examples/README.md)
- [Changelog](CHANGELOG.md)

---

## Community & License

- **Contributing:** Pull requests are welcome—please read [CONTRIBUTING.md](CONTRIBUTING.md) first.
- **Security:** Found a vulnerability? Report privately via [SECURITY.md](SECURITY.md).
- **License:** [MIT License](LICENSE)
