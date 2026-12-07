import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import redisService, {
  RedisService,
  type RedisClientFactoryOptions,
  type RedisClientLike,
} from '../config/redis';
import { createAppServer } from '../server';
import { TimerService } from '../services/timer.service';

class MockRedisClient extends EventEmitter implements RedisClientLike {
  public isOpen = false;
  public isReady = false;
  public connectCalls = 0;
  public quitCalls = 0;
  public disconnectCalls = 0;
  public pingCalls = 0;
  public store = new Map<string, string>();
  public zsets = new Map<string, Map<string, number>>();
  public failConnectTimes = 0;
  public connectDelayMs = 15;
  public autoConnectOnFactory = false;

  async connect(): Promise<void> {
    this.connectCalls += 1;
    if (this.connectDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.connectDelayMs));
    }
    if (this.failConnectTimes > 0) {
      this.failConnectTimes -= 1;
      throw new Error('ECONNREFUSED Mock Redis unavailable');
    }
    this.isOpen = true;
    this.isReady = true;
    this.emit('connect');
    this.emit('ready');
  }

  async quit(): Promise<void> {
    this.quitCalls += 1;
    this.isOpen = false;
    this.isReady = false;
    this.emit('end');
  }

  async disconnect(): Promise<void> {
    this.disconnectCalls += 1;
    this.isOpen = false;
    this.isReady = false;
    this.emit('end');
  }

  async ping(): Promise<string> {
    this.pingCalls += 1;
    if (!this.isReady) throw new Error('Client is closed');
    return 'PONG';
  }

  async set(
    key: string,
    value: string,
    options?: { NX?: boolean; PX?: number; EX?: number }
  ): Promise<string | null> {
    if (!this.isReady) throw new Error('Client is closed');
    if (options?.NX && this.store.has(key)) return null;
    this.store.set(key, value);
    return 'OK';
  }

  async setEx(key: string, _seconds: number, value: string): Promise<string> {
    if (!this.isReady) throw new Error('Client is closed');
    this.store.set(key, value);
    return 'OK';
  }

  async get(key: string): Promise<string | null> {
    if (!this.isReady) throw new Error('Client is closed');
    return this.store.get(key) ?? null;
  }

  async del(key: string): Promise<number> {
    if (!this.isReady) throw new Error('Client is closed');
    return this.store.delete(key) ? 1 : 0;
  }

  async exists(key: string): Promise<number> {
    if (!this.isReady) throw new Error('Client is closed');
    return this.store.has(key) ? 1 : 0;
  }

  async zAdd(key: string, members: { score: number; value: string }): Promise<number> {
    if (!this.isReady) throw new Error('Client is closed');
    let zset = this.zsets.get(key);
    if (!zset) {
      zset = new Map();
      this.zsets.set(key, zset);
    }
    const isNew = !zset.has(members.value);
    zset.set(members.value, members.score);
    return isNew ? 1 : 0;
  }

  async zRem(key: string, member: string): Promise<number> {
    if (!this.isReady) throw new Error('Client is closed');
    const zset = this.zsets.get(key);
    if (!zset) return 0;
    return zset.delete(member) ? 1 : 0;
  }

  async zRangeByScoreWithScores(
    key: string,
    min: number | '-inf',
    max: number | '+inf'
  ): Promise<Array<{ value: string; score: number }>> {
    if (!this.isReady) throw new Error('Client is closed');
    const zset = this.zsets.get(key);
    if (!zset) return [];
    const minVal = min === '-inf' ? -Infinity : min;
    const maxVal = max === '+inf' ? Infinity : max;
    const out: Array<{ value: string; score: number }> = [];
    for (const [value, score] of zset.entries()) {
      if (score >= minVal && score <= maxVal) out.push({ value, score });
    }
    return out.sort((a, b) => a.score - b.score);
  }

  async incr(key: string): Promise<number> {
    if (!this.isReady) throw new Error('Client is closed');
    const next = Number(this.store.get(key) || '0') + 1;
    this.store.set(key, String(next));
    return next;
  }

  async eval(): Promise<unknown> {
    return 1;
  }

  simulateConnectionDrop(): void {
    this.isOpen = false;
    this.isReady = false;
    this.emit('error', new Error('Connection reset by peer'));
    this.emit('end');
  }
}

describe('Lazy Redis Initialization, Concurrency, Reconnection & Health Isolation', () => {
  it('defers Redis client creation and connection until first Redis-dependent operation and reuses it', async () => {
    let factoryCalls = 0;
    const sharedStore = new Map<string, string>();
    const createdClients: MockRedisClient[] = [];

    const service = new RedisService(
      { NODE_ENV: 'production', REDIS_URL: 'redis://prod-redis:6379' },
      {
        clientFactory: (_opts: RedisClientFactoryOptions) => {
          factoryCalls += 1;
          const client = new MockRedisClient();
          client.store = sharedStore;
          createdClients.push(client);
          return client;
        },
        maxConnectAttempts: 2,
        retryBaseDelayMs: 5,
      }
    );

    // No connection on construction!
    assert.equal(factoryCalls, 0);
    assert.equal(service.hasClientInstance(), false);
    assert.equal(service.hasActiveConnection(), false);
    assert.equal(service.isReady(), false);

    // First operation triggers lazy connect
    await service.set('room:ABC', '{"roomId":"ABC"}');
    assert.equal(factoryCalls, 1);
    assert.equal(createdClients[0].connectCalls, 1);
    assert.equal(service.hasActiveConnection(), true);
    assert.equal(service.isReady(), true);

    // Subsequent operations reuse the same connection
    const val = await service.get('room:ABC');
    assert.equal(val, '{"roomId":"ABC"}');
    assert.equal(await service.exists('room:ABC'), true);
    assert.equal(await service.ping(), true);
    await service.getClient();

    assert.equal(factoryCalls, 1);
    assert.equal(createdClients[0].connectCalls, 1);

    await service.disconnect();
    assert.equal(service.hasActiveConnection(), false);
  });

  it('coalesces concurrent lazy connection attempts into a single connection', async () => {
    let factoryCalls = 0;
    const sharedStore = new Map<string, string>();
    const createdClients: MockRedisClient[] = [];

    const service = new RedisService(
      { NODE_ENV: 'production', REDIS_URL: 'redis://prod-redis:6379' },
      {
        clientFactory: () => {
          factoryCalls += 1;
          const client = new MockRedisClient();
          client.connectDelayMs = 30;
          client.store = sharedStore;
          createdClients.push(client);
          return client;
        },
      }
    );

    const results = await Promise.all([
      service.set('k1', 'v1'),
      service.set('k2', 'v2'),
      service.get('k1'),
      service.getClient(),
      service.zAdd('blunder:deadlines', Date.now() + 1000, 'R1'),
      service.ping(),
      service.exists('k2'),
      service.setIfNotExists('k3', 'v3'),
    ]);

    assert.equal(factoryCalls, 1);
    assert.equal(createdClients.length, 1);
    assert.equal(createdClients[0].connectCalls, 1);
    assert.equal(results[5], true);
    assert.equal(results[7], true);

    await service.disconnect();
  });

  it('NEVER falls back to in-memory storage in production and recovers cleanly when Redis returns', async () => {
    let shouldFail = true;
    const sharedStore = new Map<string, string>();
    const createdClients: MockRedisClient[] = [];

    const service = new RedisService(
      { NODE_ENV: 'production', REDIS_URL: 'redis://prod-redis:6379' },
      {
        clientFactory: () => {
          const client = new MockRedisClient();
          client.connectDelayMs = 5;
          client.failConnectTimes = shouldFail ? 10 : 0;
          client.store = sharedStore;
          createdClients.push(client);
          return client;
        },
        maxConnectAttempts: 2,
        retryBaseDelayMs: 5,
        retryMaxDelayMs: 10,
      }
    );

    await assert.rejects(
      () => service.get('room:MISSING'),
      /Failed to connect to Redis after maximum attempts/
    );
    // Must stay in redis mode and never fall back to memory!
    assert.equal(service.getMode(), 'redis');
    assert.equal(service.isReady(), false);
    assert.equal(await service.ping(), false);
    assert.equal(service.getMode(), 'redis');

    // Once Redis recovers, next lazy operation succeeds cleanly
    shouldFail = false;
    await service.set('room:RECOVERED', 'ok');
    assert.equal(await service.get('room:RECOVERED'), 'ok');
    assert.equal(service.hasActiveConnection(), true);

    await service.disconnect();
  });

  it('reconnects lazily after an unexpected connection drop or disconnect', async () => {
    const sharedStore = new Map<string, string>();
    const createdClients: MockRedisClient[] = [];

    const service = new RedisService(
      { NODE_ENV: 'production', REDIS_URL: 'redis://prod-redis:6379' },
      {
        clientFactory: () => {
          const client = new MockRedisClient();
          client.connectDelayMs = 5;
          client.store = sharedStore;
          createdClients.push(client);
          return client;
        },
        maxConnectAttempts: 2,
        retryBaseDelayMs: 5,
      }
    );

    await service.set('room:123456', '{"active":true}');
    assert.equal(createdClients.length, 1);

    // Simulate network drop -> client emits error + end
    createdClients[0].simulateConnectionDrop();
    assert.equal(service.hasActiveConnection(), false);

    // Next operation lazily opens a fresh client and preserves data on Redis
    const value = await service.get('room:123456');
    assert.equal(value, '{"active":true}');
    assert.equal(createdClients.length, 2);
    assert.equal(service.hasActiveConnection(), true);

    // Wait for in-flight internal reconnect (isOpen=true, isReady=false)
    createdClients[1].isReady = false;
    setTimeout(() => {
      createdClients[1].isReady = true;
      createdClients[1].emit('ready');
    }, 20);
    assert.equal(await service.ping(), true);
    assert.equal(createdClients.length, 2);

    await service.disconnect();
  });

  it('keeps /health and /health/live free of Redis commands while /health/ready checks Redis readiness', async () => {
    const { httpServer, io } = createAppServer();
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    let pingCalls = 0;
    let zRangeCalls = 0;
    let pingHealthy = true;

    const origPing = redisService.ping.bind(redisService);
    const origZRange = redisService.zRangeByScoreWithScores.bind(redisService);

    redisService.ping = async () => {
      pingCalls += 1;
      if (!pingHealthy) return false;
      return await origPing();
    };
    redisService.zRangeByScoreWithScores = async (...args) => {
      zRangeCalls += 1;
      return await origZRange(...args);
    };

    try {
      // Frequent liveness checks MUST NOT hit Redis
      for (let i = 0; i < 5; i++) {
        const resA = await fetch(`${baseUrl}/health`);
        assert.equal(resA.status, 200);
        const resB = await fetch(`${baseUrl}/health/live`);
        assert.equal(resB.status, 200);
      }
      assert.equal(pingCalls, 0);
      assert.equal(zRangeCalls, 0);

      // Readiness check pings Redis once without querying blunder ZSET
      const readyRes = await fetch(`${baseUrl}/health/ready`);
      assert.equal(readyRes.status, 200);
      const readyBody = (await readyRes.json()) as {
        status: string;
        pendingBlunderTimers: number;
      };
      assert.equal(readyBody.status, 'ready');
      assert.equal(typeof readyBody.pendingBlunderTimers, 'number');
      assert.equal(pingCalls, 1);
      assert.equal(zRangeCalls, 0);

      // When Redis is unhealthy, liveness remains 200 OK while readiness returns 503
      pingHealthy = false;
      const liveWhileDown = await fetch(`${baseUrl}/health/live`);
      assert.equal(liveWhileDown.status, 200);

      const readyWhileDown = await fetch(`${baseUrl}/health/ready`);
      assert.equal(readyWhileDown.status, 503);
      const downBody = (await readyWhileDown.json()) as { status: string };
      assert.equal(downBody.status, 'not_ready');
    } finally {
      redisService.ping = origPing;
      redisService.zRangeByScoreWithScores = origZRange;
      TimerService.clearAllTimers();
      io.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
