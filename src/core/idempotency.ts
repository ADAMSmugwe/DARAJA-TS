import { RedisClientLike, redisSetNxPx } from './token-storage';
import type { IdempotencyRecord, IdempotencyStatus, IdempotencyStore } from './types';

export type { IdempotencyRecord, IdempotencyStatus, IdempotencyStore };

export interface RedisIdempotencyStoreOptions {
  keyPrefix?: string;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord<unknown>>();

  get<T = unknown>(key: string): IdempotencyRecord<T> | null {
    const record = this.records.get(key);
    if (!record) {
      return null;
    }
    if (Date.now() >= record.expiresAt) {
      this.records.delete(key);
      return null;
    }
    return record as IdempotencyRecord<T>;
  }

  setInProgress(key: string, ttlMs: number): boolean {
    const existing = this.get(key);
    if (existing) {
      return false;
    }

    const now = Date.now();
    const safeTtlMs = Math.max(1, Math.floor(ttlMs));
    this.records.set(key, {
      status: 'in_progress',
      createdAt: now,
      expiresAt: now + safeTtlMs,
    });
    return true;
  }

  setCompleted<T = unknown>(key: string, response: T, ttlMs: number): void {
    const now = Date.now();
    const safeTtlMs = Math.max(1, Math.floor(ttlMs));
    const existing = this.records.get(key);

    this.records.set(key, {
      status: 'completed',
      response,
      createdAt: existing?.createdAt ?? now,
      expiresAt: now + safeTtlMs,
    });
  }

  delete(key: string): void {
    this.records.delete(key);
  }
}

export class RedisIdempotencyStore implements IdempotencyStore {
  private readonly client: RedisClientLike;
  private readonly keyPrefix: string;

  constructor(redisClient: RedisClientLike, options: RedisIdempotencyStoreOptions = {}) {
    this.client = redisClient;
    this.keyPrefix = options.keyPrefix || 'mpesa:idempotency';
  }

  private getRedisKey(key: string): string {
    return `${this.keyPrefix}:${key}`;
  }

  async get<T = unknown>(key: string): Promise<IdempotencyRecord<T> | null> {
    const raw = await this.client.get(this.getRedisKey(key));
    if (!raw) {
      return null;
    }

    try {
      const parsed = JSON.parse(raw) as IdempotencyRecord<T>;
      if (parsed.expiresAt !== undefined && Date.now() >= parsed.expiresAt) {
        await this.delete(key);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async setInProgress(key: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const safeTtlMs = Math.max(1, Math.floor(ttlMs));
    const record: IdempotencyRecord<never> = {
      status: 'in_progress',
      createdAt: now,
      expiresAt: now + safeTtlMs,
    };

    return redisSetNxPx(this.client, this.getRedisKey(key), JSON.stringify(record), safeTtlMs);
  }

  async setCompleted<T = unknown>(key: string, response: T, ttlMs: number): Promise<void> {
    const now = Date.now();
    const safeTtlMs = Math.max(1, Math.floor(ttlMs));
    const ttlSeconds = Math.max(1, Math.ceil(safeTtlMs / 1000));
    const record: IdempotencyRecord<T> = {
      status: 'completed',
      response,
      createdAt: now,
      expiresAt: now + safeTtlMs,
    };

    const redisKey = this.getRedisKey(key);
    const payload = JSON.stringify(record);

    if (typeof this.client.setex === 'function') {
      await this.client.setex(redisKey, ttlSeconds, payload);
    } else if (typeof this.client.setEx === 'function') {
      await this.client.setEx(redisKey, ttlSeconds, payload);
    } else if (typeof this.client.set === 'function') {
      await this.client.set(redisKey, payload, { EX: ttlSeconds });
    } else {
      throw new Error('Redis client does not implement setex, setEx, or set');
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.del(this.getRedisKey(key));
  }
}
