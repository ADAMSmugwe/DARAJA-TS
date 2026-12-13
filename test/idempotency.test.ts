/**
 * Tests for E5 Financial Idempotency (Memory + Redis) and Daraja B2C v3
 */

import MockAdapter from 'axios-mock-adapter';
import { AxiosInstance } from 'axios';
import Mpesa, {
  MemoryIdempotencyStore,
  RedisIdempotencyStore,
  IdempotencyConflictError,
  MpesaResponseError,
  TimeoutError,
} from '../src/index';
import { RedisClientLike } from '../src/core/token-storage';

describe('E5 Financial Idempotency & B2C v3', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createInMemoryRedisClient(mode: 'ioredis' | 'node-redis'): {
    client: RedisClientLike;
    store: Map<string, string>;
  } {
    const store = new Map<string, string>();
    const client: RedisClientLike = {
      get: jest.fn(async (key: string) => store.get(key) ?? null),
      del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
      set: jest.fn(async (key: string, value: string, ...args: unknown[]) => {
        const isNx =
          args.includes('NX') ||
          (typeof args[0] === 'object' && args[0] !== null && (args[0] as { NX?: boolean }).NX);
        if (isNx && store.has(key)) {
          return null;
        }
        store.set(key, value);
        return 'OK';
      }),
    };

    if (mode === 'ioredis') {
      client.setex = jest.fn(async (key: string, _seconds: number, value: string) => {
        store.set(key, value);
        return 'OK';
      });
    } else {
      client.setEx = jest.fn(async (key: string, _seconds: number, value: string) => {
        store.set(key, value);
        return 'OK';
      });
    }

    return { client, store };
  }

  describe('MemoryIdempotencyStore', () => {
    it('should track in-progress, completed, delete, and expire records by TTL', async () => {
      const store = new MemoryIdempotencyStore();

      expect(store.get('k1')).toBeNull();
      expect(store.setInProgress('k1', 50)).toBe(true);
      expect(store.setInProgress('k1', 50)).toBe(false);
      expect(store.get('k1')?.status).toBe('in_progress');

      store.setCompleted('k1', { ok: true }, 100);
      expect(store.get('k1')?.status).toBe('completed');
      expect(store.get<{ ok: boolean }>('k1')?.response).toEqual({ ok: true });

      store.delete('k1');
      expect(store.get('k1')).toBeNull();

      // Expires after TTL
      expect(store.setInProgress('k2', 20)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(store.get('k2')).toBeNull();
      expect(store.setInProgress('k2', 100)).toBe(true);
    });
  });

  describe('RedisIdempotencyStore', () => {
    it('should work atomically with ioredis client', async () => {
      const { client, store } = createInMemoryRedisClient('ioredis');
      const idem = new RedisIdempotencyStore(client, { keyPrefix: 'test:idem' });

      expect(await idem.setInProgress('order-1', 5000)).toBe(true);
      expect(await idem.setInProgress('order-1', 5000)).toBe(false);
      expect(client.set).toHaveBeenCalledWith(
        'test:idem:order-1',
        expect.any(String),
        'PX',
        5000,
        'NX',
      );

      await idem.setCompleted('order-1', { MerchantRequestID: 'mr_1' }, 60000);
      expect(client.setex).toHaveBeenCalledWith(
        'test:idem:order-1',
        60,
        expect.stringContaining('"completed"'),
      );

      const record = await idem.get<{ MerchantRequestID: string }>('order-1');
      expect(record?.status).toBe('completed');
      expect(record?.response?.MerchantRequestID).toBe('mr_1');

      // Handles corrupted JSON gracefully
      store.set('test:idem:broken', '{bad-json');
      expect(await idem.get('broken')).toBeNull();

      await idem.delete('order-1');
      expect(await idem.get('order-1')).toBeNull();
    });

    it('should work atomically with node-redis v4 client and evict expired JSON records', async () => {
      const { client, store } = createInMemoryRedisClient('node-redis');
      const idem = new RedisIdempotencyStore(client);

      expect(await idem.setInProgress('order-2', 5000)).toBe(true);
      expect(client.set).toHaveBeenCalledWith('mpesa:idempotency:order-2', expect.any(String), {
        PX: 5000,
        NX: true,
      });

      await idem.setCompleted('order-2', { done: true }, 10000);
      expect(client.setEx).toHaveBeenCalledWith(
        'mpesa:idempotency:order-2',
        10,
        expect.stringContaining('"done":true'),
      );

      // Expired record in Redis payload
      store.set(
        'mpesa:idempotency:stale',
        JSON.stringify({ status: 'completed', response: { ok: 1 }, createdAt: 1, expiresAt: 2 }),
      );
      expect(await idem.get('stale')).toBeNull();
      expect(client.del).toHaveBeenCalledWith('mpesa:idempotency:stale');
    });
  });

  describe('Mpesa money-moving idempotency integration', () => {
    function createClientWithIdempotency(
      store: MemoryIdempotencyStore,
      consumerKey = 'tenant_a_key',
    ) {
      const mpesa = new Mpesa({
        consumerKey,
        consumerSecret: 'secret',
        shortcode: '174379',
        passkey: 'passkey',
        environment: 'sandbox',
        callbackUrl: 'https://example.com/callback',
        resultUrl: 'https://example.com/result',
        timeoutUrl: 'https://example.com/timeout',
        initiatorName: 'init',
        securityCredential: 'cred',
        maxRetries: 0,
        idempotencyStore: store,
      });
      const httpClient = (mpesa as unknown as { httpClient: AxiosInstance }).httpClient;
      const mock = new MockAdapter(httpClient);
      mock.onGet('/oauth/v1/generate?grant_type=client_credentials').reply(200, {
        access_token: 'tok',
        expires_in: '3599',
      });
      return { mpesa, mock };
    }

    it('should deduplicate completed stkPush, b2c, b2b, and reverseTransaction calls', async () => {
      const store = new MemoryIdempotencyStore();
      const { mpesa, mock } = createClientWithIdempotency(store);

      mock.onPost('/mpesa/stkpush/v1/processrequest').reply(200, {
        MerchantRequestID: 'mr_1',
        CheckoutRequestID: 'cr_1',
        ResponseCode: '0',
        ResponseDescription: 'Success',
        CustomerMessage: 'Success',
      });
      mock.onPost('/mpesa/b2c/v1/paymentrequest').reply(200, {
        ConversationID: 'conv_b2c',
        OriginatorConversationID: 'orig_b2c',
        ResponseCode: '0',
        ResponseDescription: 'Success',
      });
      mock.onPost('/mpesa/b2b/v1/paymentrequest').reply(200, {
        ConversationID: 'conv_b2b',
        OriginatorConversationID: 'orig_b2b',
        ResponseCode: '0',
        ResponseDescription: 'Success',
      });
      mock.onPost('/mpesa/reversal/v1/request').reply(200, {
        ConversationID: 'conv_rev',
        OriginatorConversationID: 'orig_rev',
        ResponseCode: '0',
        ResponseDescription: 'Success',
      });

      const stk1 = await mpesa.stkPush(
        { amount: 100, phone: '0712345678', accountReference: 'INV-1' },
        { idempotencyKey: 'shared-key-1' },
      );
      const stk2 = await mpesa.stkPush(
        { amount: 100, phone: '0712345678', accountReference: 'INV-1' },
        { idempotencyKey: 'shared-key-1' },
      );
      expect(stk2).toEqual(stk1);

      const b2c1 = await mpesa.b2c(
        { amount: 500, phone: '0712345678' },
        { idempotencyKey: 'shared-key-1' },
      );
      const b2c2 = await mpesa.b2c(
        { amount: 500, phone: '0712345678' },
        { idempotencyKey: 'shared-key-1' },
      );
      expect(b2c2).toEqual(b2c1);

      const b2b1 = await mpesa.b2b(
        { amount: 500, partyB: '600000', accountReference: 'ACC1' },
        { idempotencyKey: 'shared-key-1' },
      );
      const b2b2 = await mpesa.b2b(
        { amount: 500, partyB: '600000', accountReference: 'ACC1' },
        { idempotencyKey: 'shared-key-1' },
      );
      expect(b2b2).toEqual(b2b1);

      const rev1 = await mpesa.reverseTransaction(
        { transactionId: 'TXN123', amount: 100 },
        { idempotencyKey: 'shared-key-1' },
      );
      const rev2 = await mpesa.reverseTransaction(
        { transactionId: 'TXN123', amount: 100 },
        { idempotencyKey: 'shared-key-1' },
      );
      expect(rev2).toEqual(rev1);

      // Each endpoint executed HTTP POST strictly once despite 2 calls each
      expect(mock.history.post.length).toBe(4);
    });

    it('should isolate identical idempotencyKeys across different tenants sharing a store', async () => {
      const sharedStore = new MemoryIdempotencyStore();
      const tenantA = createClientWithIdempotency(sharedStore, 'tenant_a_key');
      const tenantB = createClientWithIdempotency(sharedStore, 'tenant_b_key');

      tenantA.mock.onPost('/mpesa/stkpush/v1/processrequest').reply(200, {
        MerchantRequestID: 'mr_a',
        CheckoutRequestID: 'cr_a',
        ResponseCode: '0',
        ResponseDescription: 'A',
        CustomerMessage: 'A',
      });
      tenantB.mock.onPost('/mpesa/stkpush/v1/processrequest').reply(200, {
        MerchantRequestID: 'mr_b',
        CheckoutRequestID: 'cr_b',
        ResponseCode: '0',
        ResponseDescription: 'B',
        CustomerMessage: 'B',
      });

      const resA = await tenantA.mpesa.stkPush(
        { amount: 100, phone: '0712345678', accountReference: 'A' },
        { idempotencyKey: 'same-key' },
      );
      const resB = await tenantB.mpesa.stkPush(
        { amount: 100, phone: '0712345678', accountReference: 'B' },
        { idempotencyKey: 'same-key' },
      );

      expect(resA.MerchantRequestID).toBe('mr_a');
      expect(resB.MerchantRequestID).toBe('mr_b');
    });

    it('should throw IdempotencyConflictError for concurrent in-flight duplicates', async () => {
      const store = new MemoryIdempotencyStore();
      const { mpesa, mock } = createClientWithIdempotency(store);

      let releaseFirst!: () => void;
      const blocker = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      mock.onPost('/mpesa/stkpush/v1/processrequest').reply(async () => {
        await blocker;
        return [
          200,
          {
            MerchantRequestID: 'mr_1',
            CheckoutRequestID: 'cr_1',
            ResponseCode: '0',
            ResponseDescription: 'Success',
            CustomerMessage: 'Success',
          },
        ];
      });

      const firstPromise = mpesa.stkPush(
        { amount: 100, phone: '0712345678', accountReference: 'INV' },
        { idempotencyKey: 'inflight-key' },
      );

      // Give first call a tick to enter in_progress state
      await new Promise((resolve) => setTimeout(resolve, 10));

      await expect(
        mpesa.stkPush(
          { amount: 100, phone: '0712345678', accountReference: 'INV' },
          { idempotencyKey: 'inflight-key' },
        ),
      ).rejects.toThrow(IdempotencyConflictError);

      releaseFirst();
      await expect(firstPromise).resolves.toMatchObject({ CheckoutRequestID: 'cr_1' });
    });

    it('should delete idempotency key on definitive 4xx failure, but preserve on timeout/5xx', async () => {
      const store = new MemoryIdempotencyStore();
      const { mpesa, mock } = createClientWithIdempotency(store);

      // 400 Bad Request cleans up key so caller can fix request & retry with same key
      mock
        .onPost('/mpesa/stkpush/v1/processrequest')
        .replyOnce(400, { errorMessage: 'Invalid payload' })
        .onPost('/mpesa/stkpush/v1/processrequest')
        .replyOnce(200, {
          MerchantRequestID: 'mr_fixed',
          CheckoutRequestID: 'cr_fixed',
          ResponseCode: '0',
          ResponseDescription: 'Fixed',
          CustomerMessage: 'Fixed',
        });

      await expect(
        mpesa.stkPush(
          { amount: 100, phone: '0712345678', accountReference: 'INV' },
          { idempotencyKey: 'retry-after-400' },
        ),
      ).rejects.toThrow(MpesaResponseError);

      await expect(
        mpesa.stkPush(
          { amount: 100, phone: '0712345678', accountReference: 'INV' },
          { idempotencyKey: 'retry-after-400' },
        ),
      ).resolves.toMatchObject({ MerchantRequestID: 'mr_fixed' });

      // Ambiguous timeout preserves lock/record so blind immediate retry raises IdempotencyConflictError
      mock.onPost('/mpesa/b2c/v1/paymentrequest').timeout();
      await expect(
        mpesa.b2c({ amount: 500, phone: '0712345678' }, { idempotencyKey: 'ambiguous-b2c' }),
      ).rejects.toThrow(TimeoutError);

      await expect(
        mpesa.b2c({ amount: 500, phone: '0712345678' }, { idempotencyKey: 'ambiguous-b2c' }),
      ).rejects.toThrow(IdempotencyConflictError);
    });
  });

  describe('Daraja B2C v3', () => {
    it('should post to /mpesa/b2c/v3/paymentrequest and use idempotencyKey/UUID for OriginatorConversationID', async () => {
      const mpesa = new Mpesa({
        consumerKey: 'k',
        consumerSecret: 's',
        shortcode: '174379',
        passkey: 'p',
        environment: 'sandbox',
        initiatorName: 'init',
        securityCredential: 'cred',
        resultUrl: 'https://example.com/res',
        timeoutUrl: 'https://example.com/to',
      });
      const httpClient = (mpesa as unknown as { httpClient: AxiosInstance }).httpClient;
      const mock = new MockAdapter(httpClient);
      mock.onGet('/oauth/v1/generate?grant_type=client_credentials').reply(200, {
        access_token: 'tok',
        expires_in: '3599',
      });

      const sentIds: string[] = [];
      mock.onPost('/mpesa/b2c/v3/paymentrequest').reply((req) => {
        const body = JSON.parse(req.data as string);
        sentIds.push(body.OriginatorConversationID);
        return [
          200,
          {
            ConversationID: 'conv_v3',
            OriginatorConversationID: body.OriginatorConversationID,
            ResponseCode: '0',
            ResponseDescription: 'Success',
          },
        ];
      });

      // Precedence 1: explicit originatorConversationId
      const res1 = await mpesa.b2c(
        {
          amount: 500,
          phone: '0712345678',
          apiVersion: 'v3',
          originatorConversationId: 'explicit-orig-1',
        },
        { idempotencyKey: 'idem-ignored' },
      );
      expect(res1.OriginatorConversationID).toBe('explicit-orig-1');

      // Precedence 2: idempotencyKey when originatorConversationId is omitted
      const res2 = await mpesa.b2c(
        {
          amount: 500,
          phone: '0712345678',
          apiVersion: 'v3',
        },
        { idempotencyKey: 'idem-as-orig-2' },
      );
      expect(res2.OriginatorConversationID).toBe('idem-as-orig-2');

      // Precedence 3: auto-generated UUID
      const res3 = await mpesa.b2c({
        amount: 500,
        phone: '0712345678',
        apiVersion: 'v3',
      });
      expect(res3.OriginatorConversationID).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(sentIds.length).toBe(3);
    });
  });
});
