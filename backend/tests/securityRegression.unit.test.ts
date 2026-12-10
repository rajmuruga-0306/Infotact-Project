import { describe, it, expect, vi } from 'vitest';
import express, { Request, Response, NextFunction } from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createHash, generateKeyPairSync } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { Connection } from 'mongoose';
import { JwtService } from '../src/gateway/jwt/jwtService.js';
import { createAuthenticateMiddleware } from '../src/gateway/authenticate.js';
import { requireRole } from '../src/gateway/rbac.js';
import {
  createVerifyTenantSignatureMiddleware,
  signTenantRequest,
} from '../src/gateway/verifyTenantSignature.js';
import { AuthService } from '../src/modules/auth/authService.js';
import { LedgerService } from '../src/modules/ledger/ledgerService.js';
import { LedgerController } from '../src/modules/ledger/ledgerController.js';
import { sanitizeErrorMessage } from '../src/utils/sanitizeError.js';

/**
 * In-memory Redis mock supporting EXISTS, SET ... EX/PX ... NX, and custom Lua rotation commands.
 * Allows pure isolated testing without external Redis binaries.
 */
function createMockRedis() {
  const store = new Map<string, string>();
  const revokedFamilies = new Set<string>();
  const rotatedMarkers = new Map<string, string>();

  const mock = {
    exists: vi.fn(async (key: string) => {
      if (key.startsWith('revoked_family:')) {
        const familyId = key.slice('revoked_family:'.length);
        return revokedFamilies.has(familyId) ? 1 : 0;
      }
      return store.has(key) ? 1 : 0;
    }),
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
      const hasNx = args.includes('NX');
      if (hasNx && store.has(key)) {
        return null;
      }
      store.set(key, value);
      return 'OK';
    }),
    eval: vi.fn(async () => 1),
    rotateRefreshTokenLua: vi.fn(
      async (
        oldKey: string,
        _markerKey: string,
        newKey: string,
        oldTokenHash: string,
        newTokenHash: string,
        _newDataJson: string
      ) => {
        const existing = store.get(oldKey);
        if (existing) {
          const parsed = JSON.parse(existing) as Record<string, unknown>;
          store.delete(oldKey);
          rotatedMarkers.set(oldTokenHash, String(parsed.familyId));
          store.set(newKey, JSON.stringify({ ...parsed, rotatedFrom: oldTokenHash, currentHash: newTokenHash }));
          return ['OK', existing];
        }
        const compromisedFamily = rotatedMarkers.get(oldTokenHash);
        if (compromisedFamily) {
          revokedFamilies.add(compromisedFamily);
          return ['REUSE_DETECTED', compromisedFamily];
        }
        return ['INVALID_TOKEN'];
      }
    ),
    revokeFamilyLua: vi.fn(async (_familyKey: string, revokedKey: string) => {
      const familyId = revokedKey.slice('revoked_family:'.length);
      revokedFamilies.add(familyId);
      return 1;
    }),
    pipeline: vi.fn(() => ({
      set: vi.fn().mockReturnThis(),
      sadd: vi.fn().mockReturnThis(),
      expire: vi.fn().mockReturnThis(),
      exec: vi.fn(async () => []),
    })),
    seedRefreshSession(tokenHash: string, familyId: string, data: Record<string, unknown>) {
      store.set(`refresh_token:${tokenHash}`, JSON.stringify({ ...data, familyId }));
    },
    revokeFamilyDirect(familyId: string) {
      revokedFamilies.add(familyId);
    },
  };

  return mock as unknown as Redis & {
    seedRefreshSession: (tokenHash: string, familyId: string, data: Record<string, unknown>) => void;
    revokeFamilyDirect: (familyId: string) => void;
  };
}

describe('Isolated Security & Billing Regression Unit Suite (Mocked Dependencies)', () => {
  const gatewayKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const tenantAlphaKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const attackerKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const jwtService = new JwtService({
    keyId: 'unit-gw-1',
    privateKeyPem: gatewayKeys.privateKey,
    publicKeys: { 'unit-gw-1': gatewayKeys.publicKey },
  });

  const alphaOrgId = '507f1f77bcf86cd799439011';
  const betaOrgId = '507f1f77bcf86cd799439022';

  it('rejects missing, malformed, expired, wrong-kid, and revoked RS256 access tokens', async () => {
    const mockRedis = createMockRedis();
    mockRedis.revokeFamilyDirect('fam_revoked_unit');

    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.requestId = 'req_unit_auth';
      next();
    });
    app.get('/protected', createAuthenticateMiddleware(jwtService, mockRedis), (req, res) => {
      res.json({ auth: req.auth });
    });

    // Missing & empty Bearer
    expect((await request(app).get('/protected')).status).toBe(401);
    expect((await request(app).get('/protected').set('Authorization', 'Bearer   ')).status).toBe(401);

    // Expired token
    const expiredToken = jwt.sign(
      { orgId: alphaOrgId, role: 'ORG_ADMIN', email: 'a@alpha.io', familyId: 'fam_1' },
      gatewayKeys.privateKey,
      { algorithm: 'RS256', keyid: 'unit-gw-1', issuer: 'ledgerguard-gateway', audience: 'ledgerguard-api', subject: 'u1', expiresIn: -30 }
    );
    const resExpired = await request(app).get('/protected').set('Authorization', `Bearer ${expiredToken}`);
    expect(resExpired.status).toBe(401);
    expect(resExpired.body.error.code).toBe('UNAUTHORIZED');

    // Unknown kid
    const unknownKid = jwt.sign(
      { orgId: alphaOrgId, role: 'ORG_ADMIN', email: 'a@alpha.io', familyId: 'fam_1' },
      gatewayKeys.privateKey,
      { algorithm: 'RS256', keyid: 'unknown-kid', issuer: 'ledgerguard-gateway', audience: 'ledgerguard-api', subject: 'u1', expiresIn: 300 }
    );
    expect((await request(app).get('/protected').set('Authorization', `Bearer ${unknownKid}`)).status).toBe(401);

    // Revoked family
    const revokedToken = jwtService.signAccessToken({
      userId: 'u1',
      orgId: alphaOrgId,
      role: 'ORG_ADMIN',
      email: 'a@alpha.io',
      familyId: 'fam_revoked_unit',
    });
    const resRevoked = await request(app).get('/protected').set('Authorization', `Bearer ${revokedToken}`);
    expect(resRevoked.status).toBe(401);
    expect(resRevoked.body.error.code).toBe('TOKEN_REVOKED');
  });

  it('enforces refresh-token rotation and triggers family revocation on replay (mocked Redis)', async () => {
    const mockRedis = createMockRedis();
    const auditLogs: Array<{ action: string }> = [];

    const mockConn = {
      models: {},
      model: vi.fn((name: string) => {
        if (name === 'PlatformAuditLog') {
          return { create: vi.fn(async (doc) => { auditLogs.push(doc); return doc; }) };
        }
        return {};
      }),
    } as unknown as Connection;

    const authService = new AuthService({
      dbConn: mockConn,
      redisClient: mockRedis,
      jwtService,
    });

    const initialRefresh = jwtService.generateRefreshToken();
    const initialHash = jwtService.hashToken(initialRefresh);
    mockRedis.seedRefreshSession(initialHash, 'fam_rot_unit', {
      userId: 'usr_rot_1',
      orgId: alphaOrgId,
      role: 'ORG_ADMIN',
      email: 'rot@alpha.io',
    });

    // 1. Valid rotation issues new access + refresh token
    const rotated = await authService.refresh(initialRefresh, '127.0.0.1', 'req_rot_1');
    expect(rotated.accessToken).toBeTruthy();
    expect(rotated.newRefreshToken).not.toBe(initialRefresh);

    // 2. Replaying old token triggers TOKEN_REUSE_DETECTED and revokes family
    await expect(authService.refresh(initialRefresh, '127.0.0.1', 'req_rot_2')).rejects.toThrow(
      'TOKEN_REUSE_DETECTED'
    );
    expect(auditLogs.some((l) => l.action === 'TOKEN_REUSE_DETECTED')).toBe(true);
    expect(await mockRedis.exists('revoked_family:fam_rot_unit')).toBe(1);
  });

  it('blocks unauthorized roles and cross-tenant header/context spoofing (403)', async () => {
    const mockRedis = createMockRedis();
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.requestId = 'req_rbac_cross';
      next();
    });
    app.use(createAuthenticateMiddleware(jwtService, mockRedis));

    // Guard checking spoofed tenant headers even without DB layer
    app.use((req, res, next) => {
      const headerTenant = (req.headers['x-tenant-id'] || req.headers['x-org-id']) as string | undefined;
      if (headerTenant && headerTenant !== req.auth?.orgId) {
        res.status(403).json({
          error: {
            code: 'CROSS_TENANT_ACCESS_FORBIDDEN',
            message: 'Header tenant does not match authenticated org context',
            requestId: req.requestId,
          },
        });
        return;
      }
      next();
    });

    app.post('/admin-action', requireRole('PLATFORM_ADMIN', 'ORG_ADMIN'), (_req, res) => {
      res.status(200).json({ ok: true });
    });

    const viewerToken = jwtService.signAccessToken({
      userId: 'u_view',
      orgId: alphaOrgId,
      role: 'VIEWER',
      email: 'viewer@alpha.io',
      familyId: 'fam_v',
    });
    const adminToken = jwtService.signAccessToken({
      userId: 'u_admin',
      orgId: alphaOrgId,
      role: 'ORG_ADMIN',
      email: 'admin@alpha.io',
      familyId: 'fam_a',
    });

    // Insufficient role
    const resRole = await request(app).post('/admin-action').set('Authorization', `Bearer ${viewerToken}`);
    expect(resRole.status).toBe(403);
    expect(resRole.body.error.code).toBe('FORBIDDEN');

    // Cross-tenant header spoof
    const resCross = await request(app)
      .post('/admin-action')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('x-tenant-id', betaOrgId);
    expect(resCross.status).toBe(403);
    expect(resCross.body.error.code).toBe('CROSS_TENANT_ACCESS_FORBIDDEN');

    // Authorized same-tenant admin succeeds
    const resOk = await request(app).post('/admin-action').set('Authorization', `Bearer ${adminToken}`);
    expect(resOk.status).toBe(200);
  });

  it('verifies RSA-SHA256 signatures and rejects tampered payloads, duplicate/padded nonces, and replays', async () => {
    const mockRedis = createMockRedis();
    const app = express();
    app.use(
      express.json({
        verify: (req: Request, _res: Response, buf: Buffer) => {
          req.rawBody = buf;
        },
      })
    );
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.requestId = 'req_sig_unit';
      req.tenant = {
        org: {
          _id: alphaOrgId,
          keyId: 'key_alpha_unit',
          keyStatus: 'ACTIVE',
          publicKeyPem: tenantAlphaKeys.publicKey,
        },
      } as unknown as Request['tenant'];
      next();
    });
    app.post('/signed', createVerifyTenantSignatureMiddleware({ redisClient: mockRedis, maxClockSkewMs: 300000 }), (_req, res) => {
      res.status(200).json({ verified: true });
    });

    const body = { type: 'charge', amountMinor: 500 };

    // 1. Valid request succeeds
    const validHeaders = signTenantRequest({
      privateKeyPem: tenantAlphaKeys.privateKey,
      keyId: 'key_alpha_unit',
      method: 'POST',
      path: '/signed',
      body,
    });
    const okRes = await request(app).post('/signed').set(validHeaders).send(body);
    expect(okRes.status).toBe(200);

    // 2. Exact replay rejected cleanly
    const replayRes = await request(app).post('/signed').set(validHeaders).send(body);
    expect(replayRes.status).toBe(401);
    expect(replayRes.body.error.code).toBe('REPLAY_ATTACK_DETECTED');

    // 3. Tampered payload rejected
    const freshHeaders = signTenantRequest({
      privateKeyPem: tenantAlphaKeys.privateKey,
      keyId: 'key_alpha_unit',
      method: 'POST',
      path: '/signed',
      body,
    });
    const tamperedRes = await request(app)
      .post('/signed')
      .set(freshHeaders)
      .send({ type: 'charge', amountMinor: 999999 });
    expect(tamperedRes.status).toBe(401);
    expect(tamperedRes.body.error.code).toBe('INVALID_SIGNATURE');

    // 4. Signed with wrong private key rejected
    const forgedHeaders = signTenantRequest({
      privateKeyPem: attackerKeys.privateKey,
      keyId: 'key_alpha_unit',
      method: 'POST',
      path: '/signed',
      body,
    });
    expect((await request(app).post('/signed').set(forgedHeaders).send(body)).status).toBe(401);

    // 5. Whitespace-containing or too-short nonce rejected cleanly
    const badNonce = 'nonce with spaces';
    const badNonceHeaders = signTenantRequest({
      privateKeyPem: tenantAlphaKeys.privateKey,
      keyId: 'key_alpha_unit',
      method: 'POST',
      path: '/signed',
      body,
      nonce: badNonce,
    });
    const resBadNonce = await request(app).post('/signed').set(badNonceHeaders).send(body);
    expect(resBadNonce.status).toBe(401);
    expect(resBadNonce.body.error.code).toBe('INVALID_NONCE');

    // 6. Comma-joined duplicate HTTP header rejected cleanly (401) + direct array header guard avoids TypeError
    const resDuplicateHeader = await request(app)
      .post('/signed')
      .set('X-Signature', [freshHeaders['X-Signature'], freshHeaders['X-Signature']] as unknown as string)
      .set('X-Key-Id', 'key_alpha_unit')
      .set('X-Timestamp', freshHeaders['X-Timestamp'])
      .set('X-Nonce', 'nonce_dup_123456')
      .send(body);
    expect(resDuplicateHeader.status).toBe(401);
    expect(resDuplicateHeader.body.error.code).toBe('INVALID_SIGNATURE');

    let middlewareStatus = 0;
    let middlewareCode = '';
    const mw = createVerifyTenantSignatureMiddleware({ redisClient: mockRedis });
    await mw(
      {
        headers: {
          'x-signature': ['sigA', 'sigB'],
          'x-key-id': 'key_alpha_unit',
          'x-timestamp': freshHeaders['X-Timestamp'],
          'x-nonce': 'nonce_arr_123456',
        },
        requestId: 'req_arr_guard',
      } as unknown as Request,
      {
        status(code: number) {
          middlewareStatus = code;
          return this;
        },
        json(payload: { error: { code: string } }) {
          middlewareCode = payload.error.code;
          return this;
        },
      } as unknown as Response,
      (() => {}) as NextFunction
    );
    expect(middlewareStatus).toBe(401);
    expect(middlewareCode).toBe('MISSING_SIGNATURE_HEADERS');
  });

  it('enforces billing idempotency conflict (409) and concurrent lock exclusion without DB binaries', async () => {
    const mockRedis = createMockRedis();
    const ledgerService = new LedgerService();

    const body = { type: 'charge' as const, amountMinor: 250, currency: 'USD', resource: 'api_calls' };
    const existingHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');

    const mockModels = {
      Transaction: {
        findOne: vi.fn(async ({ idempotencyKey }: { idempotencyKey: string }) => {
          if (idempotencyKey === 'idem_existing_unit') {
            return { _id: 'txn_existing', idempotencyKey, requestHash: existingHash, status: 'POSTED' };
          }
          return null;
        }),
      },
      Account: { db: { startSession: vi.fn() } },
    } as unknown as NonNullable<Request['tenant']>['models'];

    const controller = new LedgerController(ledgerService, mockRedis);
    const app = express();
    app.use(express.json());
    app.post('/tx', (req, res) => {
      req.auth = { userId: 'u1', orgId: alphaOrgId, role: 'ORG_ADMIN', email: 'a@b.io', familyId: 'f1' };
      req.tenant = { org: {} as never, dbConn: {} as never, models: mockModels };
      req.requestId = 'req_ledger_unit';
      return controller.createTransaction(req, res);
    });

    // 1. Reusing same key with different payload rejects with 409 IDEMPOTENCY_PAYLOAD_MISMATCH
    const mismatchRes = await request(app)
      .post('/tx')
      .set('Idempotency-Key', 'idem_existing_unit')
      .send({ ...body, amountMinor: 999 });
    expect(mismatchRes.status).toBe(409);
    expect(mismatchRes.body.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');

    // 2. Concurrent in-flight lock held in Redis rejects competing request with 409 TRANSACTION_IN_FLIGHT
    await mockRedis.set(`lock:txn:${alphaOrgId}:idem_inflight_unit`, 'worker-a', 'PX', 15000, 'NX');
    const inflightRes = await request(app)
      .post('/tx')
      .set('Idempotency-Key', 'idem_inflight_unit')
      .send(body);
    expect(inflightRes.status).toBe(409);
    expect(inflightRes.body.error.code).toBe('TRANSACTION_IN_FLIGHT');
  });

  it('redacts connection URIs and PEM private keys cleanly in error sanitizer', () => {
    const raw = new Error(
      'Failed connecting mongodb+srv://user:SuperSecret@cluster.mongodb.net/prod with -----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----'
    );
    const sanitizedDev = sanitizeErrorMessage(raw, 'Fallback');
    expect(sanitizedDev).not.toContain('SuperSecret');
    expect(sanitizedDev).toContain('mongodb://[REDACTED]');
    expect(sanitizedDev).toContain('[REDACTED_PRIVATE_KEY]');

    const origEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      expect(sanitizeErrorMessage(raw, 'Safe production message')).toBe('Safe production message');
    } finally {
      process.env.NODE_ENV = origEnv;
    }
  });
});
