import { createClient } from 'redis';
import type { RedisClientType } from 'redis';
import { logger } from '../utils/logger';

export interface LockClient {
  set(
    key: string,
    value: string,
    options?: { NX?: boolean; PX?: number; EX?: number }
  ): Promise<string | null>;
  incr(key: string): Promise<number>;
  eval(script: string, config: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

export interface RedisClientLike extends LockClient {
  readonly isOpen: boolean;
  readonly isReady: boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  connect(): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): Promise<unknown>;
  ping(): Promise<string>;
  setEx(key: string, seconds: number, value: string): Promise<string>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
  exists(key: string): Promise<number>;
  zAdd(key: string, members: { score: number; value: string }): Promise<number>;
  zRem(key: string, member: string): Promise<number>;
  zRangeByScoreWithScores(
    key: string,
    min: number | '-inf',
    max: number | '+inf'
  ): Promise<Array<{ value: string; score: number }>>;
}

export interface RedisClientFactoryOptions {
  url: string;
  tls: boolean;
  connectTimeout: number;
  reconnectStrategy: (retries: number) => number | Error;
}

export type RedisClientFactory = (options: RedisClientFactoryOptions) => RedisClientLike;

export interface RedisServiceOptions {
  clientFactory?: RedisClientFactory;
  maxConnectAttempts?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  connectTimeoutMs?: number;
}

interface MemoryItem {
  value: string;
  expiry?: number;
}

/**
 * Determine whether in-memory fallback is permitted under the current environment policy.
 * - Production (`NODE_ENV === 'production'`): Redis is ALWAYS mandatory; memory fallback is NEVER allowed.
 * - Test (`NODE_ENV === 'test'`): allowed when no REDIS_URL is configured or explicitly opted in.
 * - Development: allowed ONLY when explicitly opted in via ALLOW_MEMORY_STORE=true (or REDIS_USE_MEMORY=true).
 */
export function resolveRedisPolicy(env: NodeJS.ProcessEnv = process.env): {
  redisMandatory: boolean;
  explicitMemoryOnly: boolean;
} {
  const isProduction = env.NODE_ENV === 'production';
  const isTest = env.NODE_ENV === 'test';
  const memoryOptIn = env.ALLOW_MEMORY_STORE === 'true' || env.REDIS_USE_MEMORY === 'true';

  if (isProduction) {
    if (memoryOptIn) {
      throw new Error(
        'In-memory store fallback (ALLOW_MEMORY_STORE / REDIS_USE_MEMORY) is forbidden when NODE_ENV=production'
      );
    }
    if (env.REDIS_REQUIRED === 'false') {
      throw new Error('REDIS_REQUIRED=false is forbidden when NODE_ENV=production');
    }
    return { redisMandatory: true, explicitMemoryOnly: false };
  }

  if (isTest) {
    const explicitMemoryOnly = memoryOptIn || !env.REDIS_URL;
    return {
      redisMandatory: env.REDIS_REQUIRED === 'true' && !explicitMemoryOnly,
      explicitMemoryOnly,
    };
  }

  // Development: Redis is required by default unless explicitly opted into memory mode
  if (memoryOptIn) {
    return { redisMandatory: false, explicitMemoryOnly: true };
  }
  return {
    redisMandatory: env.REDIS_REQUIRED !== 'false',
    explicitMemoryOnly: false,
  };
}

function defaultClientFactory(options: RedisClientFactoryOptions): RedisClientLike {
  return createClient({
    url: options.url,
    socket: {
      tls: options.tls,
      connectTimeout: options.connectTimeout,
      reconnectStrategy: options.reconnectStrategy,
    },
  }) as unknown as RedisClientType as unknown as RedisClientLike;
}

export class RedisService {
  private client: RedisClientLike | null = null;
  private isConnected = false;
  private mode: 'redis' | 'memory' = 'redis';
  private connectingPromise: Promise<void> | null = null;
  private disconnectEpoch = 0;
  private activeRedisUrl: string | null = null;
  private readonly env: NodeJS.ProcessEnv;
  private clientFactory: RedisClientFactory;
  private readonly maxConnectAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly connectTimeoutMs: number;
  private memoryStore: Map<string, MemoryItem> = new Map();
  private memorySortedSets: Map<string, Map<string, number>> = new Map();
  private customLockClientOverride: LockClient | null = null;

  constructor(env: NodeJS.ProcessEnv = process.env, options: RedisServiceOptions = {}) {
    this.env = env;
    this.clientFactory = options.clientFactory ?? defaultClientFactory;
    this.maxConnectAttempts = options.maxConnectAttempts ?? 5;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 1500;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3000;

    // Validate environment policy at startup, but defer opening any Redis socket until needed.
    const policy = resolveRedisPolicy(this.env);
    this.mode = policy.explicitMemoryOnly ? 'memory' : 'redis';
    this.client = null;
  }

  private initClient(redisUrl: string): void {
    try {
      const createdClient = this.clientFactory({
        url: redisUrl,
        tls: redisUrl.startsWith('rediss://'),
        connectTimeout: this.connectTimeoutMs,
        reconnectStrategy: (retries) => {
          if (retries > 10) {
            return new Error('Max reconnection attempts reached');
          }
          return Math.min(retries * 500, 3000);
        },
      });

      this.client = createdClient;

      createdClient.on('error', (err: unknown) => {
        if (this.client !== createdClient) return;
        this.isConnected = false;
        logger.warn('Redis client error', { error: err instanceof Error ? err : String(err) });
      });

      createdClient.on('connect', () => {
        if (this.client !== createdClient) return;
        logger.info('Redis socket connected');
      });

      createdClient.on('ready', () => {
        if (this.client !== createdClient) return;
        this.isConnected = true;
        this.mode = 'redis';
        logger.info('Redis client ready');
      });

      createdClient.on('end', () => {
        if (this.client !== createdClient) return;
        this.isConnected = false;
        this.client = null;
      });
    } catch (err) {
      logger.error('Failed to initialize Redis client', {
        error: err instanceof Error ? err : String(err),
      });
      this.client = null;
    }
  }

  private async safeTeardownClient(preferQuit = false): Promise<void> {
    const client = this.client;
    this.client = null;
    this.isConnected = false;
    if (!client) return;

    try {
      if (preferQuit && client.isOpen) {
        await client.quit();
      } else if (client.isOpen) {
        await client.disconnect();
      }
    } catch {
      try {
        await client.disconnect();
      } catch {
        // Ignore disconnect errors on shutdown/teardown
      }
    }
  }

  private waitForExistingReconnect(client: RedisClientLike): Promise<boolean> {
    if (client.isReady) {
      return Promise.resolve(true);
    }
    if (!client.isOpen) {
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        const off = client.off?.bind(client) ?? client.removeListener?.bind(client);
        if (off) {
          off('ready', onReady);
          off('end', onEnd);
        }
      };

      const finish = (ready: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ready);
      };

      const onReady = () => finish(true);
      const onEnd = () => finish(false);

      const timer = setTimeout(() => finish(false), this.connectTimeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      if (client.once) {
        client.once('ready', onReady);
        client.once('end', onEnd);
      } else {
        client.on('ready', onReady);
        client.on('end', onEnd);
      }
    });
  }

  private async performConnect(
    targetUrl: string,
    policy: { redisMandatory: boolean; explicitMemoryOnly: boolean },
    epoch: number
  ): Promise<void> {
    if (this.client && this.client.isOpen && !this.client.isReady) {
      const reconnected = await this.waitForExistingReconnect(this.client);
      if (epoch !== this.disconnectEpoch) {
        throw new Error('Redis connection aborted due to disconnect');
      }
      if (reconnected) {
        this.isConnected = true;
        this.mode = 'redis';
        this.activeRedisUrl = targetUrl;
        return;
      }
      await this.safeTeardownClient(false);
    }

    for (let attempt = 1; attempt <= this.maxConnectAttempts; attempt++) {
      if (epoch !== this.disconnectEpoch) {
        throw new Error('Redis connection aborted due to disconnect');
      }

      if (!this.client || !this.client.isOpen) {
        this.initClient(targetUrl);
      }

      if (!this.client) {
        throw new Error('Redis client could not be initialized');
      }

      try {
        logger.info('Connecting to Redis', {
          attempt,
          maxAttempts: this.maxConnectAttempts,
        });
        await this.client.connect();

        if (epoch !== this.disconnectEpoch) {
          await this.safeTeardownClient(false);
          throw new Error('Redis connection aborted due to disconnect');
        }

        this.isConnected = true;
        this.mode = 'redis';
        this.activeRedisUrl = targetUrl;
        logger.info('Connected to Redis');
        return;
      } catch (error) {
        this.isConnected = false;
        await this.safeTeardownClient(false);

        if (epoch !== this.disconnectEpoch) {
          throw new Error('Redis connection aborted due to disconnect');
        }

        logger.warn('Redis connection attempt failed', {
          attempt,
          error: error instanceof Error ? error : String(error),
        });

        if (attempt >= this.maxConnectAttempts) {
          if (policy.redisMandatory) {
            throw new Error(
              'Failed to connect to Redis after maximum attempts (Redis is mandatory in this environment)'
            );
          }
          logger.warn('Redis unavailable; using explicitly permitted non-production memory store');
          this.mode = 'memory';
          return;
        }

        const delayMs = Math.min(attempt * this.retryBaseDelayMs, this.retryMaxDelayMs);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  private getMemoryItem(key: string): MemoryItem | undefined {
    const item = this.memoryStore.get(key);
    if (!item) return undefined;
    if (item.expiry && Date.now() > item.expiry) {
      this.memoryStore.delete(key);
      return undefined;
    }
    return item;
  }

  isRedisMandatory(): boolean {
    return resolveRedisPolicy(this.env).redisMandatory;
  }

  hasActiveConnection(): boolean {
    return this.isConnected && Boolean(this.client?.isOpen) && Boolean(this.client?.isReady);
  }

  hasClientInstance(): boolean {
    return this.client !== null;
  }

  /**
   * Lazily establish a Redis connection when needed and coalesce concurrent connection attempts.
   * Reuses the active connection if already open and ready.
   */
  async ensureConnected(redisUrlOverride?: string): Promise<void> {
    const policy = resolveRedisPolicy(this.env);

    if (redisUrlOverride) {
      if (
        this.mode === 'redis' &&
        this.activeRedisUrl === redisUrlOverride &&
        this.hasActiveConnection()
      ) {
        return;
      }

      if (this.connectingPromise && this.activeRedisUrl === redisUrlOverride) {
        await this.connectingPromise;
        return;
      }

      if (this.connectingPromise) {
        await this.connectingPromise.catch(() => undefined);
      }

      if (this.client && this.activeRedisUrl !== redisUrlOverride) {
        await this.disconnect();
      }

      this.mode = 'redis';
      this.activeRedisUrl = redisUrlOverride;
    } else {
      if (this.mode === 'memory') {
        if (policy.redisMandatory) {
          throw new Error(
            'In-memory store fallback is forbidden when Redis is mandatory in this environment'
          );
        }
        return;
      }

      if (this.hasActiveConnection()) {
        return;
      }
    }

    if (this.connectingPromise) {
      await this.connectingPromise;
      return;
    }

    const targetUrl = redisUrlOverride || this.activeRedisUrl || this.env.REDIS_URL || 'redis://localhost:6379';
    const effectivePolicy = redisUrlOverride
      ? { redisMandatory: policy.redisMandatory, explicitMemoryOnly: false }
      : policy;
    const epoch = this.disconnectEpoch;

    this.connectingPromise = this.performConnect(targetUrl, effectivePolicy, epoch).finally(() => {
      this.connectingPromise = null;
    });

    await this.connectingPromise;
  }

  async connect(redisUrlOverride?: string): Promise<void> {
    await this.ensureConnected(redisUrlOverride);
  }

  async disconnect(): Promise<void> {
    this.disconnectEpoch += 1;
    if (this.connectingPromise) {
      await this.connectingPromise.catch(() => undefined);
    }
    await this.safeTeardownClient(true);
  }

  async ping(): Promise<boolean> {
    if (this.mode === 'memory') {
      return !this.isRedisMandatory();
    }
    try {
      await this.ensureConnected();
      if (this.getMode() === 'memory') {
        return !this.isRedisMandatory();
      }
      if (!this.client) {
        return false;
      }
      const pong = await this.client.ping();
      return pong === 'PONG';
    } catch {
      return false;
    }
  }

  getMode(): 'redis' | 'memory' {
    return this.mode;
  }

  isReady(): boolean {
    if (this.mode === 'redis') {
      return this.hasActiveConnection();
    }
    return !this.isRedisMandatory();
  }

  private async getConnectedRedisClient(): Promise<RedisClientLike | null> {
    if (this.mode === 'redis') {
      await this.ensureConnected();
    }
    if (this.getMode() !== 'redis') {
      return null;
    }
    if (!this.client || !this.isConnected) {
      throw new Error('Redis is disconnected');
    }
    return this.client;
  }

  async set(key: string, value: string, expirySeconds?: number): Promise<void> {
    const client = await this.getConnectedRedisClient();
    if (client) {
      if (expirySeconds) {
        await client.setEx(key, expirySeconds, value);
      } else {
        await client.set(key, value);
      }
      return;
    }

    const expiry = expirySeconds ? Date.now() + expirySeconds * 1000 : undefined;
    this.memoryStore.set(key, { value, expiry });
  }

  /**
   * Atomic create-only set (`SET key value NX EX expirySeconds`). Returns true if created, false if key already exists.
   */
  async setIfNotExists(key: string, value: string, expirySeconds?: number): Promise<boolean> {
    const client = await this.getConnectedRedisClient();
    if (client) {
      const result = await client.set(key, value, {
        NX: true,
        ...(expirySeconds ? { EX: expirySeconds } : {}),
      });
      return result === 'OK';
    }

    const existing = this.getMemoryItem(key);
    if (existing) {
      return false;
    }
    const expiry = expirySeconds ? Date.now() + expirySeconds * 1000 : undefined;
    this.memoryStore.set(key, { value, expiry });
    return true;
  }

  async get(key: string): Promise<string | null> {
    const client = await this.getConnectedRedisClient();
    if (client) {
      return await client.get(key);
    }

    return this.getMemoryItem(key)?.value ?? null;
  }

  async delete(key: string): Promise<void> {
    const client = await this.getConnectedRedisClient();
    if (client) {
      await client.del(key);
      return;
    }

    this.memoryStore.delete(key);
  }

  async exists(key: string): Promise<boolean> {
    const client = await this.getConnectedRedisClient();
    if (client) {
      const result = await client.exists(key);
      return result === 1;
    }

    return this.getMemoryItem(key) !== undefined;
  }

  // ============ SORTED SET HELPERS (FOR DURABLE TIMERS) ============

  async zAdd(key: string, score: number, member: string): Promise<void> {
    const client = await this.getConnectedRedisClient();
    if (client) {
      await client.zAdd(key, { score, value: member });
      return;
    }

    let zset = this.memorySortedSets.get(key);
    if (!zset) {
      zset = new Map();
      this.memorySortedSets.set(key, zset);
    }
    zset.set(member, score);
  }

  async zRem(key: string, member: string): Promise<void> {
    const client = await this.getConnectedRedisClient();
    if (client) {
      await client.zRem(key, member);
      return;
    }

    const zset = this.memorySortedSets.get(key);
    if (zset) {
      zset.delete(member);
      if (zset.size === 0) {
        this.memorySortedSets.delete(key);
      }
    }
  }

  async zRangeByScoreWithScores(
    key: string,
    min: number | '-inf',
    max: number | '+inf'
  ): Promise<Array<{ value: string; score: number }>> {
    const client = await this.getConnectedRedisClient();
    if (client) {
      const entries = await client.zRangeByScoreWithScores(key, min, max);
      return entries.map((entry) => ({ value: entry.value, score: entry.score }));
    }

    const zset = this.memorySortedSets.get(key);
    if (!zset) return [];

    const minVal = min === '-inf' ? -Infinity : min;
    const maxVal = max === '+inf' ? Infinity : max;
    const results: Array<{ value: string; score: number }> = [];

    for (const [value, score] of zset.entries()) {
      if (score >= minVal && score <= maxVal) {
        results.push({ value, score });
      }
    }

    return results.sort((a, b) => a.score - b.score);
  }

  /**
   * Returns the low-level lock/script client, lazily connecting in Redis mode.
   * In Redis mode, NEVER silently falls back to memory if Redis is down.
   */
  async getClient(): Promise<LockClient> {
    if (this.customLockClientOverride) {
      return this.customLockClientOverride;
    }

    const client = await this.getConnectedRedisClient();
    if (client) {
      return client;
    }

    // Explicit non-production in-memory atomic client mirroring Redis Lua script semantics
    return {
      set: async (
        key: string,
        token: string,
        options?: { NX?: boolean; PX?: number; EX?: number }
      ) => {
        const existing = this.getMemoryItem(key);
        if (options?.NX && existing) {
          return null;
        }
        const ttlMs =
          options?.PX !== undefined
            ? options.PX
            : options?.EX !== undefined
            ? options.EX * 1000
            : undefined;
        const expiry = ttlMs !== undefined ? Date.now() + ttlMs : undefined;
        this.memoryStore.set(key, { value: token, expiry });
        return 'OK';
      },
      incr: async (key: string) => {
        const existing = this.getMemoryItem(key);
        const nextVal = (existing ? Number(existing.value) : 0) + 1;
        this.memoryStore.set(key, { value: String(nextVal), expiry: existing?.expiry });
        return nextVal;
      },
      eval: async (script: string, config: { keys: string[]; arguments: string[] }) => {
        // 1. Atomic fixed-window rate limiter script
        if (script.includes('RATE_LIMIT_INCR')) {
          const key = config.keys[0];
          const windowMs = Number(config.arguments[0]);
          const existing = this.getMemoryItem(key);
          const count = (existing ? Number(existing.value) : 0) + 1;
          const expiry = existing?.expiry ?? Date.now() + windowMs;
          this.memoryStore.set(key, { value: String(count), expiry });
          const remainingMs = Math.max(0, expiry - Date.now());
          return [count, remainingMs];
        }

        // 2. Atomic conditional room save with lock + monotonic fencing token
        if (script.includes('SAVE_ROOM_FENCED')) {
          const [lockKey, roomKey, fenceKey] = config.keys;
          const [lockToken, payload, ttlSecondsStr, myFenceStr] = config.arguments;
          const lockItem = this.getMemoryItem(lockKey);
          if (!lockItem || lockItem.value !== lockToken) {
            return 0;
          }
          const fenceItem = this.getMemoryItem(fenceKey);
          const currentFence = fenceItem ? Number(fenceItem.value) : 0;
          const myFence = Number(myFenceStr);
          if (myFence < currentFence) {
            return -1;
          }
          const expiry = Date.now() + Number(ttlSecondsStr) * 1000;
          this.memoryStore.set(roomKey, { value: payload, expiry });
          this.memoryStore.set(fenceKey, { value: String(myFence), expiry });
          return 1;
        }

        // 3. Atomic conditional room delete with lock + fencing token
        if (script.includes('DELETE_ROOM_FENCED')) {
          const [lockKey, roomKey, fenceKey] = config.keys;
          const [lockToken, myFenceStr] = config.arguments;
          const lockItem = this.getMemoryItem(lockKey);
          if (!lockItem || lockItem.value !== lockToken) {
            return 0;
          }
          const fenceItem = this.getMemoryItem(fenceKey);
          const currentFence = fenceItem ? Number(fenceItem.value) : 0;
          const myFence = Number(myFenceStr);
          if (myFence < currentFence) {
            return -1;
          }
          this.memoryStore.delete(roomKey);
          this.memoryStore.delete(fenceKey);
          return 1;
        }

        // 4. Lock renew (pexpire) or release (del)
        const key = config.keys[0];
        const token = config.arguments[0];
        const existing = this.getMemoryItem(key);
        if (!existing || existing.value !== token) {
          return 0;
        }
        if (script.includes('pexpire')) {
          const ttlMs = Number(config.arguments[1]);
          this.memoryStore.set(key, { value: token, expiry: Date.now() + ttlMs });
          return 1;
        }
        this.memoryStore.delete(key);
        return 1;
      },
    };
  }

  /**
   * Test helper to inject a custom/failing lock client for lock failure regression tests.
   */
  setLockClientOverride(client: LockClient | null): void {
    this.customLockClientOverride = client;
  }

  clearMemoryStore(): void {
    this.memoryStore.clear();
    this.memorySortedSets.clear();
  }
}

export default new RedisService();
