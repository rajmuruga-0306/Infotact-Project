import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { Express, Request, Response, NextFunction } from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { RedisMemoryServer } from 'redis-memory-server';
import mongoose, { Connection } from 'mongoose';
import { Redis } from 'ioredis';
import { generateKeyPairSync } from 'node:crypto';
import { VIRTUAL_CLEARING_ACCOUNT } from '@ledgerguard/shared';
import { getControlModels, ControlModels, setControlDbConnection } from '../src/models/control/index.js';
import { getTenantModels, TenantModels } from '../src/models/tenant/index.js';
import { getRedisClient, setRedisClient } from '../src/redis/client.js';
import { acquireDistributedLock, releaseDistributedLock, verifyLockOwnership } from '../src/redis/lock.js';
import { JwtService } from '../src/gateway/jwt/jwtService.js';
import { createAuthenticateMiddleware } from '../src/gateway/authenticate.js';
import { createTenantContextMiddleware, TenantConnectionManager } from '../src/tenancy/index.js';
import { createVerifyTenantSignatureMiddleware, signTenantRequest } from '../src/gateway/verifyTenantSignature.js';
import { requireRole } from '../src/gateway/rbac.js';
import { LedgerController } from '../src/modules/ledger/ledgerController.js';
import { LedgerService } from '../src/modules/ledger/ledgerService.js';
import { UsageController } from '../src/modules/usage/usageController.js';
import { UsageService } from '../src/modules/usage/usageService.js';
import { defaultPricingEngine } from '../src/modules/usage/pricingEngine.js';
import { sanitizeErrorMessage } from '../src/utils/sanitizeError.js';
import { app as productionExpressApp } from '../src/app.js';

describe('Backend Reliability, Security & Error Hygiene Integration Suite', () => {
  let replSet: MongoMemoryReplSet;
  let redisServer: RedisMemoryServer;
  let controlConn: Connection;
  let alphaConn: Connection;
  let betaConn: Connection;
  let redisClient: Redis;
  let controlModels: ControlModels;
  let alphaModels: TenantModels;
  let betaModels: TenantModels;
  let connectionManager: TenantConnectionManager;
  let jwtService: JwtService;
  let app: Express;

  const gatewayKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const alphaKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const betaKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  let alphaOrgId: string;
  let betaOrgId: string;
  let alphaUserId: string;
  let betaUserId: string;
  let alphaToken: string;
  let betaToken: string;
  let alphaViewerToken: string;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const uri = replSet.getUri();

    controlConn = mongoose.createConnection(uri, { autoIndex: true });
    setControlDbConnection(controlConn);
    controlModels = getControlModels(controlConn);

    await Promise.all([
      controlModels.Organization.init(),
      controlModels.User.init(),
      controlModels.OrganizationMembership.init(),
      controlModels.PlatformAuditLog.init(),
    ]);

    redisServer = new RedisMemoryServer();
    const redisHost = await redisServer.getHost();
    const redisPort = await redisServer.getPort();
    redisClient = getRedisClient(`redis://${redisHost}:${redisPort}`);
    setRedisClient(redisClient);

    jwtService = new JwtService({
      keyId: 'gw-reliability-1',
      privateKeyPem: gatewayKeys.privateKey,
      publicKeys: { 'gw-reliability-1': gatewayKeys.publicKey },
    });

    const orgAlpha = await controlModels.Organization.create({
      name: 'Alpha FinTech',
      slug: 'alpha-fintech',
      dbName: 'lg_rel_alpha',
      publicKeyPem: alphaKeys.publicKey,
      keyId: 'key_alpha_rel',
      status: 'ACTIVE',
    });
    alphaOrgId = orgAlpha._id.toString();

    const orgBeta = await controlModels.Organization.create({
      name: 'Beta FinTech',
      slug: 'beta-fintech',
      dbName: 'lg_rel_beta',
      publicKeyPem: betaKeys.publicKey,
      keyId: 'key_beta_rel',
      status: 'ACTIVE',
    });
    betaOrgId = orgBeta._id.toString();

    const userAlpha = await controlModels.User.create({
      email: 'admin@alpha-fintech.com',
      passwordHash: '$2b$12$hashed_secret_alpha',
      fullName: 'Alpha Admin',
    });
    alphaUserId = userAlpha._id.toString();

    const userAlphaViewer = await controlModels.User.create({
      email: 'viewer@alpha-fintech.com',
      passwordHash: '$2b$12$hashed_secret_viewer',
      fullName: 'Alpha Viewer',
    });

    const userBeta = await controlModels.User.create({
      email: 'admin@beta-fintech.com',
      passwordHash: '$2b$12$hashed_secret_beta',
      fullName: 'Beta Admin',
    });
    betaUserId = userBeta._id.toString();

    await controlModels.OrganizationMembership.create([
      { userId: userAlpha._id, orgId: orgAlpha._id, role: 'ORG_ADMIN', status: 'ACTIVE' },
      { userId: userAlphaViewer._id, orgId: orgAlpha._id, role: 'VIEWER', status: 'ACTIVE' },
      { userId: userBeta._id, orgId: orgBeta._id, role: 'ORG_ADMIN', status: 'ACTIVE' },
    ]);

    alphaConn = mongoose.createConnection(uri, { dbName: orgAlpha.dbName, autoIndex: true });
    await alphaConn.asPromise();
    alphaModels = getTenantModels(alphaConn);
    await Promise.all([
      alphaModels.Account.init(),
      alphaModels.Transaction.init(),
      alphaModels.LedgerEntry.init(),
      alphaModels.UsageRecord.init(),
      alphaModels.TenantAuditLog.init(),
      alphaModels.initializeAccounts('USD', 50000n, 1000000n),
    ]);

    betaConn = mongoose.createConnection(uri, { dbName: orgBeta.dbName, autoIndex: true });
    await betaConn.asPromise();
    betaModels = getTenantModels(betaConn);
    await Promise.all([
      betaModels.Account.init(),
      betaModels.Transaction.init(),
      betaModels.LedgerEntry.init(),
      betaModels.UsageRecord.init(),
      betaModels.TenantAuditLog.init(),
      betaModels.initializeAccounts('USD', 50000n, 1000000n),
    ]);

    connectionManager = new TenantConnectionManager({ baseClusterUri: uri, maxConnections: 10 });

    const ledgerService = new LedgerService();
    const ledgerController = new LedgerController(ledgerService, redisClient);
    const usageService = new UsageService(defaultPricingEngine, ledgerService);
    const usageController = new UsageController(usageService, redisClient);

    app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.requestId = 'req_rel_suite';
      next();
    });
    app.use(
      express.json({
        verify: (req: Request, _res: Response, buf: Buffer) => {
          req.rawBody = buf;
        },
      })
    );
    app.use(cookieParser());

    const authenticate = createAuthenticateMiddleware(jwtService, redisClient);
    const tenantContext = createTenantContextMiddleware({ connectionManager, controlDbConn: controlConn });
    const verifySignature = createVerifyTenantSignatureMiddleware({ redisClient });

    const ledgerRouter = express.Router();
    ledgerRouter.use(authenticate, tenantContext, verifySignature);
    ledgerRouter.post('/transactions', requireRole('PLATFORM_ADMIN', 'ORG_ADMIN', 'BILLING_USER'), ledgerController.createTransaction);
    ledgerRouter.get('/transactions', ledgerController.getTransactions);
    ledgerRouter.get('/transactions/:id', ledgerController.getTransactionById);
    ledgerRouter.get('/balance', ledgerController.getBalance);

    const usageRouter = express.Router();
    usageRouter.use(authenticate, tenantContext, verifySignature);
    usageRouter.post('/record', requireRole('PLATFORM_ADMIN', 'ORG_ADMIN', 'BILLING_USER'), usageController.recordUsage);
    usageRouter.post('/aggregate-and-settle', requireRole('PLATFORM_ADMIN', 'ORG_ADMIN'), usageController.aggregateAndSettle);
    usageRouter.get('/records', usageController.getUsageRecords);

    app.use('/api/v1/ledger', ledgerRouter);
    app.use('/api/v1/usage', usageRouter);

    // Simulated unexpected internal error route to validate production/non-production sanitization
    app.get('/api/v1/internal-fault-test', (_req, res) => {
      try {
        throw new Error(
          'MongoServerError at mongodb+srv://admin:SuperSecretPass123@cluster0.example.mongodb.net/prod?authSource=admin'
        );
      } catch (err) {
        res.status(500).json({
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: sanitizeErrorMessage(err, 'An unexpected error occurred'),
            requestId: 'req_rel_suite',
          },
        });
      }
    });

    alphaToken = jwtService.signAccessToken({
      userId: alphaUserId,
      orgId: alphaOrgId,
      role: 'ORG_ADMIN',
      email: 'admin@alpha-fintech.com',
      familyId: 'fam_rel_alpha',
    });

    betaToken = jwtService.signAccessToken({
      userId: betaUserId,
      orgId: betaOrgId,
      role: 'ORG_ADMIN',
      email: 'admin@beta-fintech.com',
      familyId: 'fam_rel_beta',
    });

    alphaViewerToken = jwtService.signAccessToken({
      userId: userAlphaViewer._id.toString(),
      orgId: alphaOrgId,
      role: 'VIEWER',
      email: 'viewer@alpha-fintech.com',
      familyId: 'fam_rel_viewer',
    });
  }, 60000);

  afterAll(async () => {
    setControlDbConnection(null);
    setRedisClient(null);
    if (alphaConn) await alphaConn.close();
    if (betaConn) await betaConn.close();
    if (connectionManager) await connectionManager.closeAll();
    if (controlConn) await controlConn.close();
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
    if (replSet) await replSet.stop();
  });

  function signAlpha(method: string, path: string, body?: unknown) {
    return signTenantRequest({
      privateKeyPem: alphaKeys.privateKey,
      keyId: 'key_alpha_rel',
      method,
      path,
      body: body !== undefined ? JSON.stringify(body) : '',
    });
  }

  function signBeta(method: string, path: string, body?: unknown) {
    return signTenantRequest({
      privateKeyPem: betaKeys.privateKey,
      keyId: 'key_beta_rel',
      method,
      path,
      body: body !== undefined ? JSON.stringify(body) : '',
    });
  }

  describe('1. JWT Authentication & Authorization Edge Cases', () => {
    it('accepts valid RS256 token and returns tenant balance', async () => {
      const path = '/api/v1/ledger/balance';
      const res = await request(app)
        .get(path)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set(signAlpha('GET', path));

      expect(res.status).toBe(200);
      expect(res.body.currency).toBe('USD');
    });

    it('rejects requests missing Authorization header or using non-Bearer scheme (401)', async () => {
      const resMissing = await request(app).get('/api/v1/ledger/balance');
      expect(resMissing.status).toBe(401);
      expect(resMissing.body.error.code).toBe('UNAUTHORIZED');

      const resBasic = await request(app)
        .get('/api/v1/ledger/balance')
        .set('Authorization', 'Basic dXNlcjpwYXNz');
      expect(resBasic.status).toBe(401);
      expect(resBasic.body.error.code).toBe('UNAUTHORIZED');
    });

    it('rejects malformed JWTs, wrong issuer/audience, and invalid role claims (401)', async () => {
      const resMalformed = await request(app)
        .get('/api/v1/ledger/balance')
        .set('Authorization', 'Bearer not.a.jwt');
      expect(resMalformed.status).toBe(401);

      const wrongIssuerToken = jwt.sign(
        { orgId: alphaOrgId, role: 'ORG_ADMIN', email: 'a@b.com', familyId: 'fam_1' },
        gatewayKeys.privateKey,
        {
          algorithm: 'RS256',
          keyid: 'gw-reliability-1',
          issuer: 'evil-issuer',
          audience: 'ledgerguard-api',
          subject: alphaUserId,
          expiresIn: 900,
        }
      );
      const resWrongIss = await request(app)
        .get('/api/v1/ledger/balance')
        .set('Authorization', `Bearer ${wrongIssuerToken}`);
      expect(resWrongIss.status).toBe(401);

      const invalidRoleToken = jwt.sign(
        { orgId: alphaOrgId, role: 'SUPER_HACKER', email: 'a@b.com', familyId: 'fam_1' },
        gatewayKeys.privateKey,
        {
          algorithm: 'RS256',
          keyid: 'gw-reliability-1',
          issuer: 'ledgerguard-gateway',
          audience: 'ledgerguard-api',
          subject: alphaUserId,
          expiresIn: 900,
        }
      );
      const resInvalidRole = await request(app)
        .get('/api/v1/ledger/balance')
        .set('Authorization', `Bearer ${invalidRoleToken}`);
      expect(resInvalidRole.status).toBe(401);
    });

    it('blocks VIEWER role from executing billing mutations (403 FORBIDDEN)', async () => {
      const path = '/api/v1/ledger/transactions';
      const body = { type: 'charge', amountMinor: 100, currency: 'USD', resource: 'api_calls' };
      const res = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${alphaViewerToken}`)
        .set('Idempotency-Key', 'viewer_attempt_001')
        .set(signAlpha('POST', path, body))
        .send(body);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });

  describe('2. Cross-Tenant Isolation & Forged Org Claims', () => {
    it('rejects cross-tenant header override and forged orgId token claims (403)', async () => {
      const path = '/api/v1/ledger/balance';

      // Alpha user attempts to override target tenant via x-tenant-id
      const resOverride = await request(app)
        .get(path)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set('x-tenant-id', betaOrgId)
        .set(signAlpha('GET', path));

      expect(resOverride.status).toBe(403);
      expect(resOverride.body.error.code).toBe('CROSS_TENANT_ACCESS_FORBIDDEN');

      // Token carrying Beta's orgId while userId only belongs to Alpha
      const forgedCrossOrgToken = jwtService.signAccessToken({
        userId: alphaUserId,
        orgId: betaOrgId,
        role: 'ORG_ADMIN',
        email: 'admin@alpha-fintech.com',
        familyId: 'fam_cross_1',
      });
      const resForgedOrg = await request(app)
        .get(path)
        .set('Authorization', `Bearer ${forgedCrossOrgToken}`)
        .set(signBeta('GET', path));

      expect(resForgedOrg.status).toBe(403);
      expect(resForgedOrg.body.error.code).toBe('CROSS_TENANT_ACCESS_FORBIDDEN');
    });

    it('prevents Tenant Beta from reading Tenant Alpha transaction IDs across physical DBs (404)', async () => {
      const postPath = '/api/v1/ledger/transactions';
      const body = { type: 'charge', amountMinor: 400, currency: 'USD', resource: 'isolated_compute' };

      const createRes = await request(app)
        .post(postPath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set('Idempotency-Key', 'alpha_isolated_txn_1')
        .set(signAlpha('POST', postPath, body))
        .send(body);
      expect(createRes.status).toBe(201);
      const alphaTxnId = createRes.body._id;

      // Beta attempts to read Alpha's transaction by ID
      const getPath = `/api/v1/ledger/transactions/${alphaTxnId}`;
      const betaReadRes = await request(app)
        .get(getPath)
        .set('Authorization', `Bearer ${betaToken}`)
        .set(signBeta('GET', getPath));

      expect(betaReadRes.status).toBe(404);
      expect(betaReadRes.body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('3. Idempotency, Concurrency, Redis Lock & MongoDB Rollback Reliability', () => {
    it('rejects duplicate ledger transaction when Redis lock is held (409 TRANSACTION_IN_FLIGHT)', async () => {
      const idempotencyKey = 'ledger_lock_held_001';
      const lockKey = `lock:txn:${alphaOrgId}:${idempotencyKey}`;
      await redisClient.set(lockKey, 'other-worker-token', 'PX', 10000, 'NX');

      const balanceBefore = (await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;

      try {
        const path = '/api/v1/ledger/transactions';
        const body = { type: 'charge', amountMinor: 500, currency: 'USD', resource: 'lock_test' };
        const res = await request(app)
          .post(path)
          .set('Authorization', `Bearer ${alphaToken}`)
          .set('Idempotency-Key', idempotencyKey)
          .set(signAlpha('POST', path, body))
          .send(body);

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('TRANSACTION_IN_FLIGHT');

        const balanceAfter = (await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
        expect(balanceAfter).toBe(balanceBefore);
      } finally {
        await redisClient.del(lockKey);
      }
    });

    it('handles lock expiration safely and rejects release from expired/mismatched owners', async () => {
      const lockKey = `lock:rel:expiry:${alphaOrgId}`;
      const worker1 = await acquireDistributedLock(lockKey, 150, redisClient);
      expect(worker1.acquired).toBe(true);

      // Wait for TTL expiry
      await new Promise((r) => setTimeout(r, 220));
      expect(await verifyLockOwnership(lockKey, worker1.token, undefined, redisClient)).toBe(false);

      // Worker 2 acquires expired lock
      const worker2 = await acquireDistributedLock(lockKey, 5000, redisClient);
      expect(worker2.acquired).toBe(true);

      // Stale Worker 1 attempts release -> must return false and preserve Worker 2's lock
      const staleRelease = await releaseDistributedLock(lockKey, worker1.token, undefined, redisClient);
      expect(staleRelease).toBe(false);
      expect(await redisClient.get(lockKey)).toBe(worker2.token);

      expect(await releaseDistributedLock(lockKey, worker2.token, undefined, redisClient)).toBe(true);
    });

    it('serializes concurrent aggregate settlement and rejects conflicting settlement idempotency reuse (409)', async () => {
      // Seed 2 unbilled compute_minutes records for Alpha
      const recordPath = '/api/v1/usage/record';
      for (const key of ['rel_unbilled_1', 'rel_unbilled_2']) {
        const recBody = { resource: 'compute_minutes', units: 10, idempotencyKey: key, settleImmediately: false };
        const recRes = await request(app)
          .post(recordPath)
          .set('Authorization', `Bearer ${alphaToken}`)
          .set(signAlpha('POST', recordPath, recBody))
          .send(recBody);
        expect(recRes.status).toBe(201);
      }

      const balanceBefore = (await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
      const settlePath = '/api/v1/usage/aggregate-and-settle';
      const settleBody = { resource: 'compute_minutes', idempotencyKey: 'rel_settle_concurrent_01' };

      // Fire 4 concurrent settlement requests with the same key
      const responses = await Promise.all(
        [1, 2, 3, 4].map(() =>
          request(app)
            .post(settlePath)
            .set('Authorization', `Bearer ${alphaToken}`)
            .set(signAlpha('POST', settlePath, settleBody))
            .send(settleBody)
        )
      );

      const succeeded = responses.filter((r) => r.status === 200);
      const conflicted = responses.filter((r) => r.status === 409);
      expect(succeeded.length).toBeGreaterThanOrEqual(1);
      expect(succeeded.length + conflicted.length).toBe(4);
      for (const c of conflicted) {
        expect(c.body.error.code).toBe('CONCURRENT_SETTLEMENT_IN_PROGRESS');
      }

      // Only debited once (20 units * 10 = 200 minor units)
      const balanceAfter = (await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
      expect(balanceAfter).toBe(balanceBefore - 200n);

      // Reusing same settlement idempotencyKey for a different resource must be rejected with 409
      const conflictBody = { resource: 'storage_gb', idempotencyKey: 'rel_settle_concurrent_01' };
      const resConflict = await request(app)
        .post(settlePath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set(signAlpha('POST', settlePath, conflictBody))
        .send(conflictBody);

      expect(resConflict.status).toBe(409);
      expect(resConflict.body.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    });

    it('rolls back MongoDB account and clearing balances on database_error without partial writes', async () => {
      const primaryBefore = (await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
      const clearingBefore = (await alphaModels.Account.findOne({ accountRef: VIRTUAL_CLEARING_ACCOUNT }))!.balanceMinor;
      const entriesBefore = await alphaModels.LedgerEntry.countDocuments();

      const path = '/api/v1/ledger/transactions';
      const body = { type: 'charge', amountMinor: 750, currency: 'USD', resource: 'db_rollback_test' };
      const resFail = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set('Idempotency-Key', 'ledger_db_rollback_001')
        .set('X-Simulate-Failure', 'database_error')
        .set(signAlpha('POST', path, body))
        .send(body);

      expect(resFail.status).toBe(400);

      // Balances and ledger entry count must be completely unchanged
      expect((await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor).toBe(primaryBefore);
      expect((await alphaModels.Account.findOne({ accountRef: VIRTUAL_CLEARING_ACCOUNT }))!.balanceMinor).toBe(
        clearingBefore
      );
      expect(await alphaModels.LedgerEntry.countDocuments()).toBe(entriesBefore);

      const txn = await alphaModels.Transaction.findOne({ idempotencyKey: 'ledger_db_rollback_001' });
      expect(txn!.status).toBe('ROLLED_BACK');
    });
  });

  describe('4. RSA Signature Tampering & API Error Sanitization', () => {
    it('rejects requests when URL query string or HTTP method differs from signed canonical request', async () => {
      const signedPath = '/api/v1/ledger/transactions?page=1&limit=5';
      const tamperedPath = '/api/v1/ledger/transactions?page=2&limit=5';
      const headers = signAlpha('GET', signedPath);

      const res = await request(app)
        .get(tamperedPath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set(headers);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    });

    it('rejects requests missing individual signature headers such as X-Nonce', async () => {
      const path = '/api/v1/ledger/balance';
      const headers = signAlpha('GET', path);

      const res = await request(app)
        .get(path)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set('X-Signature', headers['X-Signature'])
        .set('X-Key-Id', headers['X-Key-Id'])
        .set('X-Timestamp', headers['X-Timestamp']);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('MISSING_SIGNATURE_HEADERS');
    });

    it('rejects X-Simulate-Failure on usage routes in production mode (400 SIMULATION_PROHIBITED_IN_PRODUCTION)', async () => {
      const origEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        const path = '/api/v1/usage/record';
        const body = { resource: 'compute_minutes', units: 5, settleImmediately: true };

        const res = await request(app)
          .post(path)
          .set('Authorization', `Bearer ${alphaToken}`)
          .set('X-Simulate-Failure', 'network_disconnect')
          .set(signAlpha('POST', path, body))
          .send(body);

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('SIMULATION_PROHIBITED_IN_PRODUCTION');
      } finally {
        process.env.NODE_ENV = origEnv;
      }
    });

    it('redacts connection URIs/credentials and hides raw internal messages in production 500 errors', async () => {
      // Non-production redaction still strips credentials & URIs
      const resDev = await request(app).get('/api/v1/internal-fault-test');
      expect(resDev.status).toBe(500);
      expect(resDev.body.error.message).not.toContain('SuperSecretPass123');
      expect(resDev.body.error.message).toContain('mongodb://[REDACTED]');

      // Production mode hides raw internal message entirely
      const origEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        const resProd = await request(app).get('/api/v1/internal-fault-test');
        expect(resProd.status).toBe(500);
        expect(resProd.body.error.message).toBe('An unexpected error occurred');
        expect(JSON.stringify(resProd.body)).not.toContain('MongoServerError');
        expect(JSON.stringify(resProd.body)).not.toContain('SuperSecretPass123');
      } finally {
        process.env.NODE_ENV = origEnv;
      }
    });

    it('returns structured 403 for disallowed CORS origins and 400 for malformed JSON without stack leaks', async () => {
      const corsRes = await request(productionExpressApp)
        .get('/health')
        .set('Origin', 'https://untrusted-attacker.example.com');
      expect(corsRes.status).toBe(403);
      expect(corsRes.body.error.code).toBe('CORS_ORIGIN_FORBIDDEN');
      expect(corsRes.body.stack).toBeUndefined();

      const jsonRes = await request(productionExpressApp)
        .post('/api/v1/auth/login')
        .set('Content-Type', 'application/json')
        .send('{"email": "bad-json"');
      expect(jsonRes.status).toBe(400);
      expect(jsonRes.body.error.code).toBe('INVALID_JSON');
      expect(jsonRes.body.stack).toBeUndefined();
    });

    it('rejects unexpected payload fields, empty Bearer tokens, invalid transaction IDs, and allows CSRF preflight headers', async () => {
      // 1. Unexpected extra field on ledger transaction body rejected by strict Zod schema
      const txPath = '/api/v1/ledger/transactions';
      const unexpectedBody = {
        type: 'charge',
        amountMinor: 100,
        currency: 'USD',
        resource: 'api_calls',
        orgId: betaOrgId, // Disallowed client-supplied tenant field!
      };
      const unexpectedRes = await request(app)
        .post(txPath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set('Idempotency-Key', 'unexpected_field_tx_01')
        .set(signAlpha('POST', txPath, unexpectedBody))
        .send(unexpectedBody);
      expect(unexpectedRes.status).toBe(400);
      expect(unexpectedRes.body.error.code).toBe('VALIDATION_ERROR');

      // 2. Empty Bearer token rejected cleanly with 401
      const emptyBearerRes = await request(app)
        .get('/api/v1/ledger/balance')
        .set('Authorization', 'Bearer   ');
      expect(emptyBearerRes.status).toBe(401);
      expect(emptyBearerRes.body.error.code).toBe('UNAUTHORIZED');

      // 3. Invalid transaction ID format rejected cleanly with 400 (prevents Mongoose CastError leak)
      const invalidIdPath = '/api/v1/ledger/transactions/not-a-valid-object-id';
      const invalidIdRes = await request(app)
        .get(invalidIdPath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set(signAlpha('GET', invalidIdPath));
      expect(invalidIdRes.status).toBe(400);
      expect(invalidIdRes.body.error.code).toBe('INVALID_TRANSACTION_ID');

      // 4. CORS preflight for allowed origin permits CSRF & Idempotency headers and API responses set Cache-Control: no-store
      const preflightRes = await request(productionExpressApp)
        .options('/api/v1/auth/refresh')
        .set('Origin', 'http://localhost:5173')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'X-Requested-With, X-CSRF-Protection, Idempotency-Key');
      expect([200, 204]).toContain(preflightRes.status);
      expect(preflightRes.headers['access-control-allow-origin']).toBe('http://localhost:5173');
      expect(preflightRes.headers['access-control-allow-headers']).toContain('X-Requested-With');
      expect(preflightRes.headers['cache-control']).toBe('no-store');
    });
  });

  describe('5. Settlement Mutex, Input Validation, Cross-Tenant Refunds & Key Mismatch Defenses', () => {
    it('prevents double-billing when concurrent settlements use distinct idempotency keys or overlapping scopes', async () => {
      const recordPath = '/api/v1/usage/record';
      for (const key of ['mutex_rec_01', 'mutex_rec_02']) {
        const recBody = { resource: 'storage_gb', units: 5, idempotencyKey: key, settleImmediately: false };
        const recRes = await request(app)
          .post(recordPath)
          .set('Authorization', `Bearer ${alphaToken}`)
          .set(signAlpha('POST', recordPath, recBody))
          .send(recBody);
        expect(recRes.status).toBe(201);
      }

      const balanceBefore = (await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
      const txnCountBefore = await alphaModels.Transaction.countDocuments({ status: 'POSTED' });
      const settlePath = '/api/v1/usage/aggregate-and-settle';

      const payloads = [
        { resource: 'storage_gb', idempotencyKey: 'mutex_settle_k1' },
        { resource: 'storage_gb', idempotencyKey: 'mutex_settle_k2' },
        { idempotencyKey: 'mutex_settle_k3' }, // overlapping tenant-wide scope
        { idempotencyKey: 'mutex_settle_k4' }, // second overlapping tenant-wide key
      ];

      const responses = await Promise.all(
        payloads.map((body) =>
          request(app)
            .post(settlePath)
            .set('Authorization', `Bearer ${alphaToken}`)
            .set(signAlpha('POST', settlePath, body))
            .send(body)
        )
      );

      const nonEmptySettlements = responses.filter((r) => r.status === 200 && r.body.settledCount > 0);
      expect(nonEmptySettlements).toHaveLength(1);
      for (const r of responses) {
        expect([200, 409]).toContain(r.status);
        if (r.status === 409) {
          expect(r.body.error.code).toBe('CONCURRENT_SETTLEMENT_IN_PROGRESS');
        }
      }

      // Only one POSTED settlement transaction was created across all concurrent calls
      const txnCountAfter = await alphaModels.Transaction.countDocuments({ status: 'POSTED' });
      expect(txnCountAfter).toBe(txnCountBefore + 1);

      const expectedDebit = BigInt(nonEmptySettlements[0]!.body.totalAmountMinor);
      const balanceAfter = (await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
      expect(balanceAfter).toBe(balanceBefore - expectedDebit);

      // Replaying the winning idempotency key returns the exact same transaction without charging again
      const winningIdx = responses.findIndex((r) => r.status === 200 && r.body.settledCount > 0);
      const replayBody = payloads[winningIdx]!;
      const replayRes = await request(app)
        .post(settlePath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set(signAlpha('POST', settlePath, replayBody))
        .send(replayBody);
      expect(replayRes.status).toBe(200);
      expect(replayRes.body.transaction._id).toBe(nonEmptySettlements[0]!.body.transaction._id);
      expect((await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor).toBe(balanceAfter);
    });

    it('rejects invalid billing amounts, malformed refund originalTransactionId, and negative usage inputs (400)', async () => {
      const txPath = '/api/v1/ledger/transactions';
      const invalidTxBodies = [
        { type: 'charge', amountMinor: 0, currency: 'USD', resource: 'api_calls' },
        { type: 'charge', amountMinor: -250, currency: 'USD', resource: 'api_calls' },
        { type: 'refund', amountMinor: 100, currency: 'USD', resource: 'api_calls', originalTransactionId: 'invalid-oid' },
      ];

      for (let i = 0; i < invalidTxBodies.length; i++) {
        const body = invalidTxBodies[i]!;
        const res = await request(app)
          .post(txPath)
          .set('Authorization', `Bearer ${alphaToken}`)
          .set('Idempotency-Key', `invalid_tx_input_${i}`)
          .set(signAlpha('POST', txPath, body))
          .send(body);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }

      const usagePath = '/api/v1/usage/record';
      const invalidUsageRes = await request(app)
        .post(usagePath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set(signAlpha('POST', usagePath, { resource: 'api_calls', units: -5 }))
        .send({ resource: 'api_calls', units: -5 });
      expect(invalidUsageRes.status).toBe(400);
      expect(invalidUsageRes.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('prevents cross-tenant refund targeting another tenant transaction (404 ORIGINAL_TRANSACTION_NOT_FOUND)', async () => {
      const txPath = '/api/v1/ledger/transactions';
      const chargeBody = { type: 'charge', amountMinor: 350, currency: 'USD', resource: 'cross_tenant_refund_guard' };
      const alphaChargeRes = await request(app)
        .post(txPath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set('Idempotency-Key', 'alpha_charge_for_cross_refund')
        .set(signAlpha('POST', txPath, chargeBody))
        .send(chargeBody);
      expect(alphaChargeRes.status).toBe(201);

      const betaBalanceBefore = (await betaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
      const refundBody = {
        type: 'refund',
        amountMinor: 100,
        currency: 'USD',
        resource: 'cross_tenant_refund_guard',
        originalTransactionId: alphaChargeRes.body._id,
      };
      const betaRefundRes = await request(app)
        .post(txPath)
        .set('Authorization', `Bearer ${betaToken}`)
        .set('Idempotency-Key', 'beta_cross_refund_attempt')
        .set(signBeta('POST', txPath, refundBody))
        .send(refundBody);

      expect(betaRefundRes.status).toBe(404);
      expect(betaRefundRes.body.error.code).toBe('ORIGINAL_TRANSACTION_NOT_FOUND');
      expect((await betaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor).toBe(betaBalanceBefore);
    });

    it('rejects requests signed with another tenant private key or tampered body after signing (401 INVALID_SIGNATURE)', async () => {
      const txPath = '/api/v1/ledger/transactions';
      const balanceBefore = (await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
      const body = { type: 'charge', amountMinor: 200, currency: 'USD', resource: 'sig_tamper_test' };

      // 1. Signed with Beta's private key while claiming Alpha's keyId
      const forgedHeaders = signTenantRequest({
        privateKeyPem: betaKeys.privateKey,
        keyId: 'key_alpha_rel',
        method: 'POST',
        path: txPath,
        body: JSON.stringify(body),
      });

      const forgedRes = await request(app)
        .post(txPath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set('Idempotency-Key', 'forged_key_sig_01')
        .set(forgedHeaders)
        .send(body);
      expect(forgedRes.status).toBe(401);
      expect(forgedRes.body.error.code).toBe('INVALID_SIGNATURE');

      // 2. Signed body tampered before HTTP transmission
      const signedOriginal = signAlpha('POST', txPath, body);
      const tamperedBody = { ...body, amountMinor: 9999 };
      const tamperedRes = await request(app)
        .post(txPath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set('Idempotency-Key', 'tampered_body_sig_01')
        .set(signedOriginal)
        .send(tamperedBody);
      expect(tamperedRes.status).toBe(401);
      expect(tamperedRes.body.error.code).toBe('INVALID_SIGNATURE');

      expect((await alphaModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor).toBe(balanceBefore);
    });

    it('does not leak raw database URIs or secrets from LedgerController fallback 400 errors in production', async () => {
      const failingService = {
        processTransaction: async () => {
          throw new Error('Unexpected failure connecting to mongodb+srv://user:TopSecret99@cluster.mongodb.net/db');
        },
      } as unknown as LedgerService;
      const isolatedController = new LedgerController(failingService, redisClient);

      const testApp = express();
      testApp.use(express.json());
      testApp.post('/test-tx', (req, res) => {
        req.auth = { userId: alphaUserId, orgId: alphaOrgId, role: 'ORG_ADMIN', email: 'a@b.com', familyId: 'f1' };
        req.tenant = { org: {} as never, dbConn: alphaConn, models: alphaModels };
        req.requestId = 'req_sanitize_400';
        return isolatedController.createTransaction(req, res);
      });

      const origEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        const res = await request(testApp)
          .post('/test-tx')
          .set('Idempotency-Key', 'sanitize_400_test')
          .send({ type: 'charge', amountMinor: 100, currency: 'USD', resource: 'api_calls' });

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('TRANSACTION_FAILED');
        expect(res.body.error.message).toBe('Ledger transaction could not be processed');
        expect(JSON.stringify(res.body)).not.toContain('TopSecret99');
        expect(JSON.stringify(res.body)).not.toContain('mongodb+srv://');
      } finally {
        process.env.NODE_ENV = origEnv;
      }
    });

    it('rejects strict query violations, inverted date windows, and invalid Idempotency-Key headers (400)', async () => {
      // 1. Unexpected query field rejected on ledger transactions
      const extraTxQueryPath = '/api/v1/ledger/transactions?page=1&evilAdmin=true';
      const extraTxRes = await request(app)
        .get(extraTxQueryPath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set(signAlpha('GET', extraTxQueryPath));
      expect(extraTxRes.status).toBe(400);
      expect(extraTxRes.body.error.code).toBe('VALIDATION_ERROR');

      // 2. Inverted date range rejected on usage records
      const invertedDatesPath =
        '/api/v1/usage/records?startDate=2026-12-10T00:00:00.000Z&endDate=2026-12-01T00:00:00.000Z';
      const invertedRes = await request(app)
        .get(invertedDatesPath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set(signAlpha('GET', invertedDatesPath));
      expect(invertedRes.status).toBe(400);
      expect(invertedRes.body.error.code).toBe('VALIDATION_ERROR');

      // 3. Control characters / oversized Idempotency-Key header rejected cleanly
      const txPath = '/api/v1/ledger/transactions';
      const txBody = { type: 'charge', amountMinor: 100, currency: 'USD', resource: 'api_calls' };
      const oversizedKey = 'k'.repeat(150);
      const resOversized = await request(app)
        .post(txPath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set('Idempotency-Key', oversizedKey)
        .set(signAlpha('POST', txPath, txBody))
        .send(txBody);
      expect(resOversized.status).toBe(400);
      expect(resOversized.body.error.code).toBe('VALIDATION_ERROR');

      const usagePath = '/api/v1/usage/record';
      const usageBody = { resource: 'api_calls', units: 10 };
      const resUsageBadKey = await request(app)
        .post(usagePath)
        .set('Authorization', `Bearer ${alphaToken}`)
        .set('Idempotency-Key', 'x'.repeat(140))
        .set(signAlpha('POST', usagePath, usageBody))
        .send(usageBody);
      expect(resUsageBadKey.status).toBe(400);
      expect(resUsageBadKey.body.error.code).toBe('VALIDATION_ERROR');
    });
  });
});
