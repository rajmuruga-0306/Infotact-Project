import { Server as HttpServer } from 'node:http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { Redis } from 'ioredis';
import {
  SOCKET_EVENTS,
  TransactionSucceededPayload,
  TransactionFailedPayload,
  LimitWarningPayload,
  SecurityAlertPayload,
  UsageUpdatedPayload,
  ServerToClientEvents,
  ClientToServerEvents,
} from '@ledgerguard/shared';
import { env } from '../config/env.js';
import { JwtService, jwtService as defaultJwtService, DecodedAccessToken } from '../gateway/jwt/jwtService.js';
import { getRedisClient, isFamilyRevoked } from '../redis/client.js';
import { sanitizeErrorMessage } from '../utils/sanitizeError.js';

export interface SocketData {
  user: {
    userId: string;
    orgId: string;
    role: string;
    email: string;
    familyId: string;
  };
}

export type TypedSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
export type TypedSocketServer = SocketIOServer<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

export interface SocketServerOptions {
  jwtService?: JwtService;
  redisClient?: Redis;
  corsOrigins?: string[];
}

let ioInstance: TypedSocketServer | null = null;

/**
 * Initializes and configures the Socket.IO server on top of an existing Node HTTP server.
 */
export function initSocketServer(httpServer: HttpServer, options: SocketServerOptions = {}): TypedSocketServer {
  const jwt = options.jwtService || defaultJwtService;
  const redis = options.redisClient || getRedisClient();
  const allowedOrigins = options.corsOrigins || env.CORS_ORIGINS;

  const io: TypedSocketServer = new SocketIOServer(httpServer, {
    cors: {
      origin: (origin, callback) => {
        const allowWildcard = process.env.NODE_ENV !== 'production' && allowedOrigins.includes('*');
        if (!origin || allowedOrigins.includes(origin) || allowWildcard) {
          return callback(null, true);
        }
        return callback(new Error(`WebSocket origin '${origin}' not allowed by CORS`));
      },
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  // Sanitized engine-level transport/handshake connection error logging
  if (io.engine) {
    io.engine.on('connection_error', (err: { code?: number; message?: string }) => {
      if (process.env.NODE_ENV !== 'test') {
        // eslint-disable-next-line no-console
        console.warn('[Socket.IO Engine Error]:', sanitizeErrorMessage(err?.message, 'Transport connection failed'));
      }
    });
  }

  // Handshake Authentication Middleware
  io.use(async (socket: TypedSocket, next) => {
    try {
      let token: string | undefined;

      // 1. Extract from auth payload
      if (socket.handshake.auth && typeof socket.handshake.auth.token === 'string') {
        token = socket.handshake.auth.token.trim();
      }

      // 2. Extract from Authorization header
      if (!token && socket.handshake.headers.authorization) {
        const parts = socket.handshake.headers.authorization.trim().split(/\s+/);
        if (parts.length === 2 && parts[0]?.toLowerCase() === 'bearer') {
          token = parts[1]?.trim();
        }
      }

      // 3. Extract from cookie
      if (!token && socket.handshake.headers.cookie) {
        const cookies = socket.handshake.headers.cookie.split(';').map((c) => c.trim());
        for (const cookie of cookies) {
          if (cookie.startsWith('access_token=')) {
            token = cookie.substring('access_token='.length).trim();
            break;
          }
        }
      }

      if (!token) {
        return next(new Error('AUTHENTICATION_REQUIRED: Valid access token must be provided'));
      }

      // Verify RS256 JWT
      let decoded: DecodedAccessToken;
      try {
        decoded = jwt.verifyAccessToken(token);
      } catch (err: unknown) {
        const safeMsg = sanitizeErrorMessage(err, 'Invalid access token');
        return next(new Error(`UNAUTHORIZED: ${safeMsg}`));
      }

      // Check for revoked token family in Redis (matches revokeFamily key prefix)
      try {
        const isRevoked = await isFamilyRevoked(decoded.familyId, redis);
        if (isRevoked) {
          return next(new Error('SESSION_REVOKED: Token family has been revoked'));
        }
      } catch {
        // Fail closed if Redis is down
        return next(new Error('SERVICE_UNAVAILABLE: Authentication verification unavailable'));
      }

      // Verify required tenant and user claims exist
      if (!decoded.orgId || !decoded.userId || !isValidTenantScope(decoded.orgId)) {
        return next(new Error('UNAUTHORIZED: Token missing required organization or user claims'));
      }

      // Attach user context to socket
      socket.data.user = {
        userId: decoded.userId,
        orgId: decoded.orgId,
        role: decoded.role,
        email: decoded.email,
        familyId: decoded.familyId,
      };

      next();
    } catch (err: unknown) {
      const safeMsg = sanitizeErrorMessage(err, 'Authentication failure');
      next(new Error(`AUTHENTICATION_ERROR: ${safeMsg}`));
    }
  });

  io.on('connection', (socket: TypedSocket) => {
    const orgId = socket.data.user.orgId;
    const userId = socket.data.user.userId;

    // Join tenant-isolated private room and user room
    const tenantRoom = `tenant:${orgId}`;
    const userRoom = `user:${userId}`;
    socket.join(tenantRoom);
    socket.join(userRoom);

    socket.on('ping', () => {
      socket.emit('ping' as any);
    });

    socket.on('error', (err: unknown) => {
      if (process.env.NODE_ENV !== 'test') {
        // eslint-disable-next-line no-console
        console.warn(`[Socket.IO Client Error] org=${orgId}:`, sanitizeErrorMessage(err, 'Socket error'));
      }
    });

    socket.on('disconnect', () => {
      socket.leave(tenantRoom);
      socket.leave(userRoom);
    });
  });

  ioInstance = io;
  return io;
}

/**
 * Validates that an orgId represents a single safe tenant identifier (no wildcards or room delimiters)
 * and, when payloadOrgId is present, guarantees strict tenant-scope equality.
 */
function isValidTenantScope(orgId: string, payloadOrgId?: string): boolean {
  if (!orgId || typeof orgId !== 'string') return false;
  const trimmed = orgId.trim();
  if (!trimmed || trimmed !== orgId || trimmed.includes(':') || trimmed.includes('*')) {
    return false;
  }
  if (payloadOrgId !== undefined && payloadOrgId !== trimmed) {
    return false;
  }
  return true;
}

/**
 * Returns the active Socket.IO server instance if initialized.
 */
export function getSocketServer(): TypedSocketServer | null {
  return ioInstance;
}

/**
 * Sets or mocks the active Socket.IO server instance (useful for testing).
 */
export function setSocketServer(io: TypedSocketServer | null): void {
  ioInstance = io;
}

/**
 * Broadcasts a successful posted transaction event to the tenant room.
 */
export function broadcastTransactionPosted(orgId: string, payload: TransactionSucceededPayload): void {
  if (!ioInstance || !isValidTenantScope(orgId)) return;
  ioInstance.to(`tenant:${orgId}`).emit(SOCKET_EVENTS.TRANSACTION_POSTED, payload);
  ioInstance.to(`tenant:${orgId}`).emit(SOCKET_EVENTS.TRANSACTION_SUCCEEDED, payload);
}

/**
 * Broadcasts a failed transaction event strictly to the validated tenant room.
 */
export function broadcastTransactionFailed(orgId: string, payload: TransactionFailedPayload): void {
  if (!ioInstance || !isValidTenantScope(orgId)) return;
  ioInstance.to(`tenant:${orgId}`).emit(SOCKET_EVENTS.TRANSACTION_FAILED, payload);
}

/**
 * Broadcasts a monthly limit threshold warning strictly to the validated tenant room.
 */
export function broadcastLimitWarning(orgId: string, payload: LimitWarningPayload): void {
  if (!ioInstance || !isValidTenantScope(orgId, payload.orgId)) return;
  ioInstance.to(`tenant:${orgId}`).emit(SOCKET_EVENTS.LIMIT_WARNING, payload);
}

/**
 * Broadcasts a security alert (replay attack, signature failure, etc.) to the tenant room.
 */
export function broadcastSecurityAlert(orgId: string, payload: SecurityAlertPayload): void {
  if (!ioInstance || !isValidTenantScope(orgId)) return;
  ioInstance.to(`tenant:${orgId}`).emit(SOCKET_EVENTS.SECURITY_ALERT, payload);
}

/**
 * Broadcasts metered usage updates to the tenant room.
 */
export function broadcastUsageUpdated(orgId: string, payload: UsageUpdatedPayload): void {
  if (!ioInstance || !isValidTenantScope(orgId)) return;
  ioInstance.to(`tenant:${orgId}`).emit(SOCKET_EVENTS.USAGE_UPDATED, payload);
}
