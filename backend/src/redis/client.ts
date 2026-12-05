import { Redis } from 'ioredis';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../config/env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function loadLuaScript(filename: string): string {
  const directPath = resolve(__dirname, 'lua', filename);
  if (existsSync(directPath)) {
    return readFileSync(directPath, 'utf-8');
  }
  const fallbackPath = resolve(__dirname, '../../src/redis/lua', filename);
  if (existsSync(fallbackPath)) {
    return readFileSync(fallbackPath, 'utf-8');
  }
  return readFileSync(directPath, 'utf-8');
}

// Load Lua script contents
const rateLimiterLua = loadLuaScript('rateLimiter.lua');
const refreshTokenRotateLua = loadLuaScript('refreshTokenRotate.lua');
const revokeFamilyLua = loadLuaScript('revokeFamily.lua');

let redisInstance: Redis | null = null;

export function setRedisClient(client: Redis | null): void {
  redisInstance = client;
}

/**
 * Returns the singleton Redis client or connects to a custom URL (e.g. for testing).
 */
export function getRedisClient(customUrl?: string): Redis {
  if (customUrl) {
    const client = new Redis(customUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: false,
    });
    registerLuaCommands(client);
    return client;
  }

  if (!redisInstance) {
    redisInstance = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: false,
      connectTimeout: 10000,
      retryStrategy: (times) => {
        // Exponential backoff, capped at 3 seconds
        return Math.min(times * 150, 3000);
      },
    });

    redisInstance.on('error', (err) => {
      if (process.env.NODE_ENV !== 'test') {
        // eslint-disable-next-line no-console
        console.error('[Redis Client Error]:', err.message);
      }
    });

    redisInstance.on('reconnecting', (delayMs: number) => {
      if (process.env.NODE_ENV !== 'test') {
        // eslint-disable-next-line no-console
        console.warn(`[Redis Client]: Reconnecting in ${delayMs}ms...`);
      }
    });

    registerLuaCommands(redisInstance);
  }

  return redisInstance;
}

/**
 * Registers custom Lua scripts on the ioredis instance.
 */
function registerLuaCommands(redis: Redis): void {
  redis.defineCommand('rateLimitSlidingWindow', {
    numberOfKeys: 1,
    lua: rateLimiterLua,
  });

  redis.defineCommand('rotateRefreshTokenLua', {
    numberOfKeys: 3,
    lua: refreshTokenRotateLua,
  });

  redis.defineCommand('revokeFamilyLua', {
    numberOfKeys: 2,
    lua: revokeFamilyLua,
  });
}

/**
 * Executes atomic sliding-window rate limit check.
 */
export async function checkRateLimit(
  key: string,
  windowMs: number,
  maxLimit: number,
  requestId: string = Date.now().toString(),
  client: Redis = getRedisClient()
): Promise<{ allowed: boolean; remaining: number }> {
  const now = Date.now();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (await (client as any).rateLimitSlidingWindow(
    key,
    now.toString(),
    windowMs.toString(),
    maxLimit.toString(),
    requestId
  )) as [number, number];

  return {
    allowed: result[0] === 1,
    remaining: result[1],
  };
}

/**
 * Registers a newly issued refresh token into its family set.
 */
export async function storeInitialRefreshToken(
  tokenHash: string,
  familyId: string,
  data: Record<string, unknown>,
  ttlSeconds: number = 604800, // 7 days default
  client: Redis = getRedisClient()
): Promise<void> {
  const pipeline = client.pipeline();
  const tokenKey = `refresh_token:${tokenHash}`;
  const familyKey = `refresh_family:${familyId}`;

  const payloadWithFamily = { ...data, familyId };
  pipeline.set(tokenKey, JSON.stringify(payloadWithFamily), 'EX', ttlSeconds);
  pipeline.sadd(familyKey, tokenHash);
  pipeline.expire(familyKey, ttlSeconds);

  await pipeline.exec();
}

export type RotateTokenResult =
  | { status: 'OK'; data: Record<string, unknown> }
  | { status: 'REUSE_DETECTED'; familyId: string }
  | { status: 'INVALID_TOKEN' };

/**
 * Atomically rotates a refresh token with tripwire reuse detection.
 */
export async function rotateRefreshToken(
  oldTokenHash: string,
  newTokenHash: string,
  newData: Record<string, unknown>,
  ttlSeconds: number = 604800,
  markerTtlSeconds: number = 300,
  accessRevokeTtlSeconds: number = 900,
  client: Redis = getRedisClient()
): Promise<RotateTokenResult> {
  const oldKey = `refresh_token:${oldTokenHash}`;
  const markerKey = `rotated_token:${oldTokenHash}`;
  const newKey = `refresh_token:${newTokenHash}`;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = (await (client as any).rotateRefreshTokenLua(
    oldKey,
    markerKey,
    newKey,
    oldTokenHash,
    newTokenHash,
    JSON.stringify(newData),
    ttlSeconds.toString(),
    markerTtlSeconds.toString(),
    accessRevokeTtlSeconds.toString()
  )) as [string, string?];

  const code = result[0];
  if (code === 'OK' && result[1]) {
    return { status: 'OK', data: JSON.parse(result[1]) };
  } else if (code === 'REUSE_DETECTED' && result[1]) {
    return { status: 'REUSE_DETECTED', familyId: result[1] };
  } else {
    return { status: 'INVALID_TOKEN' };
  }
}

/**
 * Atomically revokes an entire refresh token family and marks its access tokens as revoked via Lua.
 */
export async function revokeFamily(
  familyId: string,
  revokeTTLSeconds: number = 900,
  client: Redis = getRedisClient()
): Promise<void> {
  const familyKey = `refresh_family:${familyId}`;
  const revokedKey = `revoked_family:${familyId}`;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (client as any).revokeFamilyLua(
    familyKey,
    revokedKey,
    'refresh_token:',
    revokeTTLSeconds.toString()
  );
}

/**
 * Checks whether an access token family is revoked (Immediate Logout / Revocation Check).
 * Throws on network/connection failure so authenticate middleware can return a controlled 503.
 */
export async function isFamilyRevoked(
  familyId: string,
  client: Redis = getRedisClient()
): Promise<boolean> {
  const exists = await client.exists(`revoked_family:${familyId}`);
  return exists === 1;
}

/**
 * Returns Redis readiness status and PING latency (bounded by timeoutMs),
 * without exposing connection URLs or passwords.
 */
export async function getRedisHealthStatus(
  client: Redis = getRedisClient(),
  timeoutMs: number = 2000
): Promise<{ status: 'ok' | 'unavailable'; latencyMs: number | null }> {
  const start = Date.now();
  try {
    const res = await Promise.race([
      client.ping(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('REDIS_PING_TIMEOUT')), timeoutMs)),
    ]);
    return res === 'PONG'
      ? { status: 'ok', latencyMs: Date.now() - start }
      : { status: 'unavailable', latencyMs: null };
  } catch {
    return { status: 'unavailable', latencyMs: null };
  }
}

/**
 * Verifies Redis connectivity via PING with bounded timeout.
 */
export async function checkRedisHealth(client: Redis = getRedisClient()): Promise<boolean> {
  const health = await getRedisHealthStatus(client);
  return health.status === 'ok';
}

/**
 * Closes the singleton Redis client connection.
 */
export async function closeRedisClient(): Promise<void> {
  if (redisInstance) {
    await redisInstance.quit();
    redisInstance = null;
  }
}
