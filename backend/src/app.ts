import express, { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { randomUUID } from 'node:crypto';
import { env } from './config/env.js';
import { authRoutes } from './modules/auth/index.js';
import { ledgerRouter } from './modules/ledger/index.js';
import { usageRouter } from './modules/usage/index.js';
import { generalRateLimiter } from './gateway/rateLimit.js';
import { sanitizeErrorMessage } from './utils/sanitizeError.js';
import { getControlDbHealthStatus } from './models/control/db.js';
import { getRedisHealthStatus } from './redis/client.js';
import { tenantConnectionManager } from './tenancy/tenantConnectionManager.js';

// Extend Express Request type to include rawBody and requestId
declare global {
  namespace Express {
    interface Request {
      rawBody?: Buffer;
      requestId?: string;
    }
  }
}

export const app = express();

// Trust reverse proxy headers in production (Render/Nginx/Cloudflare) for accurate req.ip & Secure cookies
if (env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

// Security headers via Helmet
app.use(
  helmet({
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

// Disable caching on API responses to prevent sensitive financial data from lingering in proxies/browsers
app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Strict CORS allowlist
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow server-to-server or curl/mobile requests without Origin header
      if (!origin) {
        return callback(null, true);
      }
      if (env.CORS_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      const corsErr = new Error(`Origin '${origin}' not allowed by CORS policy`) as Error & { status?: number; code?: string };
      corsErr.status = 403;
      corsErr.code = 'CORS_ORIGIN_FORBIDDEN';
      return callback(corsErr);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'X-Idempotency-Key',
      'X-Signature',
      'X-Key-Id',
      'X-Timestamp',
      'X-Nonce',
      'X-Requested-With',
      'X-CSRF-Protection',
      'X-Simulate-Failure',
    ],
  })
);

// Assign unique requestId to every request
app.use((req: Request, _res: Response, next: NextFunction) => {
  req.requestId = randomUUID();
  next();
});

// JSON body parser with raw body buffer preservation for cryptographic signature verification
app.use(
  express.json({
    limit: '1mb',
    verify: (req: Request, _res: Response, buf: Buffer) => {
      req.rawBody = buf;
    },
  })
);

// Cookie parser for HttpOnly session and refresh token management
app.use(cookieParser());

// Mount API routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/ledger', generalRateLimiter, ledgerRouter);
app.use('/api/v1/usage', generalRateLimiter, usageRouter);

let serverShuttingDown = false;

export function setServerShuttingDown(value: boolean): void {
  serverShuttingDown = value;
}

export function isServerShuttingDown(): boolean {
  return serverShuttingDown;
}

// Basic liveness health check route
app.get('/health', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    status: 'ok',
    service: 'ledgerguard-api',
    environment: env.NODE_ENV,
    demoMode: env.DEMO_MODE,
    nodeVersion: process.version,
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// Readiness probe verifying Control MongoDB and Redis connectivity without exposing secrets
app.get('/ready', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const [mongodb, redis] = await Promise.all([getControlDbHealthStatus(), getRedisHealthStatus()]);
  const poolStats = tenantConnectionManager.getPoolStats();

  const degradedReasons: string[] = [];
  if (serverShuttingDown) {
    degradedReasons.push('server_shutting_down');
  }
  if (mongodb.status !== 'ok') {
    degradedReasons.push('control_db_unavailable');
  }
  if (redis.status !== 'ok') {
    degradedReasons.push('redis_unavailable');
  }

  const allReady = !serverShuttingDown && mongodb.status === 'ok' && redis.status === 'ok';
  const status = serverShuttingDown ? 'shutting_down' : allReady ? 'ready' : 'degraded';

  res.status(allReady ? 200 : 503).json({
    status,
    service: 'ledgerguard-api',
    demoMode: env.DEMO_MODE,
    degradedReasons,
    checks: {
      mongodb: mongodb.status,
      redis: redis.status,
      latenciesMs: {
        mongodb: mongodb.latencyMs,
        redis: redis.latencyMs,
      },
    },
    tenantPool: {
      activeConnections: poolStats.size,
      maxConnections: poolStats.maxConnections,
      busyConnections: poolStats.busyConnections,
    },
    timestamp: new Date().toISOString(),
  });
});

// Standard Error Handler conforming to API contract
app.use((err: Error & { status?: number; code?: string; type?: string }, req: Request, res: Response, _next: NextFunction) => {
  const requestId = req.requestId || 'unknown';

  if (err.code === 'CORS_ORIGIN_FORBIDDEN' || err.status === 403) {
    res.status(403).json({
      error: {
        code: 'CORS_ORIGIN_FORBIDDEN',
        message: 'Cross-origin request blocked by CORS policy',
        requestId,
      },
    });
    return;
  }

  if (err instanceof SyntaxError && (err.status === 400 || err.type === 'entity.parse.failed')) {
    res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request payload',
        requestId,
      },
    });
    return;
  }

  res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: sanitizeErrorMessage(err, 'An unexpected error occurred'),
      requestId,
    },
  });
});
