/**
 * Tests for Token Storage adapters
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MemoryTokenStorage,
  FileTokenStorage,
  RedisTokenStorage,
  MongoDBTokenStorage,
} from '../src/core/token-storage';

describe('Token Storage Adapters', () => {
  describe('MemoryTokenStorage', () => {
    it('should store, retrieve, and clear tokens', () => {
      const storage = new MemoryTokenStorage();
      expect(storage.get()).toBeNull();
      expect(storage.isValid()).toBe(false);

      storage.set('mem_token', 3600);
      expect(storage.get()).toBe('mem_token');
      expect(storage.isValid()).toBe(true);
      expect(storage.getExpiry()).toBeGreaterThan(Date.now());

      storage.clear();
      expect(storage.get()).toBeNull();
      expect(storage.getExpiry()).toBeNull();
    });

    it('should clamp short TTLs without immediately expiring', () => {
      const storage = new MemoryTokenStorage();
      storage.set('short_token', 10);
      expect(storage.isValid()).toBe(true);
      expect(storage.get()).toBe('short_token');
    });
  });

  describe('FileTokenStorage', () => {
    let tempDir: string;
    let tokenFile: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpesa-token-test-'));
      tokenFile = path.join(tempDir, '.mpesa-token.json');
    });

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('should persist token with 0600 permissions, retrieve, and clear it', () => {
      const storage = new FileTokenStorage(tokenFile);
      expect(storage.get()).toBeNull();

      storage.set('file_token', 3600);
      expect(storage.get()).toBe('file_token');
      expect(storage.isValid()).toBe(true);

      const stat = fs.statSync(tokenFile);
      expect(stat.mode & 0o777).toBe(0o600);

      storage.clear();
      expect(storage.get()).toBeNull();
      expect(fs.existsSync(tokenFile)).toBe(false);
    });

    it('should return null for corrupted JSON file', () => {
      fs.writeFileSync(tokenFile, '{not-json', 'utf-8');
      const storage = new FileTokenStorage(tokenFile);
      expect(storage.get()).toBeNull();
    });
  });

  describe('RedisTokenStorage', () => {
    it('should support ioredis setex and clamp short TTLs', async () => {
      const mockClient = {
        setex: jest.fn().mockResolvedValue('OK'),
        get: jest.fn().mockResolvedValue('redis_token'),
        del: jest.fn().mockResolvedValue(1),
      };

      const storage = new RedisTokenStorage(mockClient, { keyPrefix: 'custom' });
      await storage.set('redis_token', 30);
      expect(mockClient.setex).toHaveBeenCalledWith('custom:access_token', 1, 'redis_token');

      await storage.set('redis_token_2', 3600);
      expect(mockClient.setex).toHaveBeenCalledWith('custom:access_token', 3540, 'redis_token_2');

      expect(await storage.get()).toBe('redis_token');
      expect(await storage.isValid()).toBe(true);

      await storage.clear();
      expect(mockClient.del).toHaveBeenCalledWith('custom:access_token');
    });

    it('should support node-redis v4 setEx', async () => {
      const mockClient = {
        setEx: jest.fn().mockResolvedValue('OK'),
        get: jest.fn().mockResolvedValue(null),
        del: jest.fn().mockResolvedValue(0),
      };

      const storage = new RedisTokenStorage(mockClient);
      await storage.set('v4_token', 120);

      expect(mockClient.setEx).toHaveBeenCalledWith('mpesa:token:access_token', 60, 'v4_token');
      expect(await storage.isValid()).toBe(false);
    });

    it('should acquire and safely release distributed locks on ioredis', async () => {
      const kv = new Map<string, string>();
      const mockClient = {
        setex: jest.fn().mockResolvedValue('OK'),
        set: jest.fn(async (key: string, value: string, ...args: unknown[]) => {
          if (args.includes('NX') && kv.has(key)) return null;
          kv.set(key, value);
          return 'OK';
        }),
        get: jest.fn(async (key: string) => kv.get(key) ?? null),
        del: jest.fn(async (key: string) => (kv.delete(key) ? 1 : 0)),
        eval: jest.fn(async (_script: string, _numKeys: number, key: string, token: string) => {
          if (kv.get(key) === token) {
            kv.delete(key);
            return 1;
          }
          return 0;
        }),
      };

      const storage = new RedisTokenStorage(mockClient, {
        keyPrefix: 'dist',
        scope: 'sandbox:abc',
      });
      const tokenA = await storage.acquireLock(5000);
      expect(typeof tokenA).toBe('string');
      expect(mockClient.set).toHaveBeenCalledWith(
        'dist:sandbox:abc:lock',
        tokenA,
        'PX',
        5000,
        'NX',
      );

      // Second pod cannot acquire while locked
      expect(await storage.acquireLock(5000)).toBeNull();

      // Wrong token cannot unlock Pod A's lock
      await storage.releaseLock('wrong-token');
      expect(kv.get('dist:sandbox:abc:lock')).toBe(tokenA);

      // Correct token unlocks
      await storage.releaseLock(tokenA!);
      expect(kv.has('dist:sandbox:abc:lock')).toBe(false);
    });

    it('should acquire/release locks on node-redis v4 and support fallback without eval', async () => {
      const kv = new Map<string, string>();
      const v4Client = {
        setEx: jest.fn().mockResolvedValue('OK'),
        set: jest.fn(async (key: string, value: string, opts?: { NX?: boolean }) => {
          if (opts?.NX && kv.has(key)) return null;
          kv.set(key, value);
          return 'OK';
        }),
        get: jest.fn(async (key: string) => kv.get(key) ?? null),
        del: jest.fn(async (key: string) => (kv.delete(key) ? 1 : 0)),
        eval: jest.fn(async (_script: string, options: { keys: string[]; arguments: string[] }) => {
          if (kv.get(options.keys[0]) === options.arguments[0]) {
            kv.delete(options.keys[0]);
            return 1;
          }
          return 0;
        }),
      };

      const v4Storage = new RedisTokenStorage(v4Client);
      const token = await v4Storage.acquireLock(4000);
      expect(token).toBeTruthy();
      expect(v4Client.set).toHaveBeenCalledWith('mpesa:token:default:lock', token, {
        PX: 4000,
        NX: true,
      });
      await v4Storage.releaseLock(token!);
      expect(kv.has('mpesa:token:default:lock')).toBe(false);

      // Fallback when eval is missing
      const noEvalClient = {
        set: jest.fn(async (key: string, value: string) => {
          kv.set(key, value);
          return 'OK';
        }),
        get: jest.fn(async (key: string) => kv.get(key) ?? null),
        del: jest.fn(async (key: string) => (kv.delete(key) ? 1 : 0)),
      };
      const noEvalStorage = new RedisTokenStorage(noEvalClient);
      const fallbackToken = await noEvalStorage.acquireLock(2000);
      await noEvalStorage.releaseLock('wrong-token');
      expect(noEvalClient.del).not.toHaveBeenCalled();
      await noEvalStorage.releaseLock(fallbackToken!);
      expect(noEvalClient.del).toHaveBeenCalledWith('mpesa:token:default:lock');
    });
  });

  describe('MongoDBTokenStorage', () => {
    it('should store, query, and delete token in Mongo collection', async () => {
      const collection = {
        updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
        findOne: jest.fn().mockResolvedValue({ token: 'mongo_token' }),
        deleteOne: jest.fn().mockResolvedValue({ deletedCount: 1 }),
      };

      const storage = new MongoDBTokenStorage(collection);
      await storage.set('mongo_token', 3600);
      expect(collection.updateOne).toHaveBeenCalledTimes(1);

      expect(await storage.get()).toBe('mongo_token');
      expect(await storage.isValid()).toBe(true);

      await storage.clear();
      expect(collection.deleteOne).toHaveBeenCalledWith({ _id: 'mpesa_access_token' });
    });
  });
});
