import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import express, { Express, Request, Response, NextFunction } from 'express';
import { generateKeyPairSync } from 'node:crypto';
import mongoose, { Connection } from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { VIRTUAL_CLEARING_ACCOUNT } from '@ledgerguard/shared';
import {
  setControlDbConnection,
  getControlModels,
  ControlModels,
} from '../src/models/control/index.js';
import { getTenantModels, TenantModels } from '../src/models/tenant/index.js';
import { TenantConnectionManager } from '../src/tenancy/tenantConnectionManager.js';
import { getRedisClient, setRedisClient } from '../src/redis/client.js';
import { acquireDistributedLock, releaseDistributedLock, verifyLockOwnership } from '../src/redis/lock.js';
import { JwtService } from '../src/gateway/jwt/jwtService.js';
import { createAuthenticateMiddleware } from '../src/gateway/authenticate.js';
import { createTenantContextMiddleware } from '../src/tenancy/tenantContext.js';
import {
  createVerifyTenantSignatureMiddleware,
  signTenantRequest,
} from '../src/gateway/verifyTenantSignature.js';
import { LedgerService } from '../src/modules/ledger/ledgerService.js';
import { UsageService } from '../src/modules/usage/usageService.js';
import { UsageController } from '../src/modules/usage/usageController.js';
import { defaultPricingEngine } from '../src/modules/usage/pricingEngine.js';

describe('Usage Metering, Aggregation & Tiered Billing Integration Tests (Phase 5 Gate)', () => {
  let replSet: MongoMemoryReplSet;
  let redisServer: RedisMemoryServer;
  let redisClient: Redis;
  let controlConn: Connection;
  let tenantConn: Connection;
  let controlModels: ControlModels;
  let tenantModels: TenantModels;
  let connectionManager: TenantConnectionManager;
  let jwtService: JwtService;
  let ledgerService: LedgerService;
  let usageService: UsageService;
  let usageController: UsageController;
  let app: Express;

  // Active Gateway RS256 Keypair
  const gatewayKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  // Tenant Alpha RSA-2048 Keypair
  const tenantAlphaKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  // Tenant Beta RSA-2048 Keypair
  const tenantBetaKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  let tenantAlphaOrgId: string;
  let tenantAlphaUserId: string;
  let validAlphaAccessToken: string;

  let tenantBetaOrgId: string;
  let tenantBetaUserId: string;
  let validBetaAccessToken: string;
  let tenantBetaConn: Connection;

  beforeAll(async () => {
    // 1. In-memory MongoDB Replica Set
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const replSetUri = replSet.getUri();

    controlConn = mongoose.createConnection(replSetUri, { autoIndex: true });
    setControlDbConnection(controlConn);
    controlModels = getControlModels(controlConn);

    await Promise.all([
      controlModels.Organization.init(),
      controlModels.User.init(),
      controlModels.OrganizationMembership.init(),
      controlModels.PlatformAuditLog.init(),
    ]);

    // 2. Real Redis Server
    redisServer = new RedisMemoryServer();
    const redisHost = await redisServer.getHost();
    const redisPort = await redisServer.getPort();
    redisClient = getRedisClient(`redis://${redisHost}:${redisPort}`);
    setRedisClient(redisClient);

    // 3. JWT Service
    jwtService = new JwtService({
      keyId: 'key-gateway-1',
      privateKeyPem: gatewayKeys.privateKey,
      publicKeys: {
        'key-gateway-1': gatewayKeys.publicKey,
      },
    });

    // 4. Create Tenant Alpha Organization and User
    const orgAlpha = await controlModels.Organization.create({
      name: 'Alpha Cloud Corp',
      slug: 'alpha-cloud',
      dbName: 'lg_tenant_alpha_cloud',
      publicKeyPem: tenantAlphaKeys.publicKey,
      keyId: 'key_alpha_1',
      status: 'ACTIVE',
    });
    tenantAlphaOrgId = orgAlpha._id.toString();

    const userAlpha = await controlModels.User.create({
      email: 'admin@alpha-cloud.com',
      passwordHash: 'hashed_pw',
      fullName: 'Alpha Admin',
    });
    tenantAlphaUserId = userAlpha._id.toString();

    await controlModels.OrganizationMembership.create({
      userId: userAlpha._id,
      orgId: orgAlpha._id,
      role: 'ORG_ADMIN',
      status: 'ACTIVE',
    });

    // 5. Create Tenant Beta Organization and User
    const orgBeta = await controlModels.Organization.create({
      name: 'Beta Labs Corp',
      slug: 'beta-labs',
      dbName: 'lg_tenant_beta_labs',
      publicKeyPem: tenantBetaKeys.publicKey,
      keyId: 'key_beta_1',
      status: 'ACTIVE',
    });
    tenantBetaOrgId = orgBeta._id.toString();

    const userBeta = await controlModels.User.create({
      email: 'admin@beta-labs.com',
      passwordHash: 'hashed_pw',
      fullName: 'Beta Admin',
    });
    tenantBetaUserId = userBeta._id.toString();

    await controlModels.OrganizationMembership.create({
      userId: userBeta._id,
      orgId: orgBeta._id,
      role: 'ORG_ADMIN',
      status: 'ACTIVE',
    });

    // 6. Pre-connect and initialize tenant databases
    tenantConn = mongoose.createConnection(replSetUri, {
      dbName: orgAlpha.dbName,
      autoIndex: true,
    });
    await tenantConn.asPromise();

    tenantModels = getTenantModels(tenantConn);
    await Promise.all([
      tenantModels.Account.init(),
      tenantModels.Transaction.init(),
      tenantModels.LedgerEntry.init(),
      tenantModels.UsageRecord.init(),
      tenantModels.TenantAuditLog.init(),
      tenantModels.initializeAccounts('USD', 50000n, 1000000n), // 500.00 credit limit, 10,000.00 monthly limit
    ]);

    tenantBetaConn = mongoose.createConnection(replSetUri, {
      dbName: orgBeta.dbName,
      autoIndex: true,
    });
    await tenantBetaConn.asPromise();
    const betaModels = getTenantModels(tenantBetaConn);
    await Promise.all([
      betaModels.Account.init(),
      betaModels.Transaction.init(),
      betaModels.LedgerEntry.init(),
      betaModels.UsageRecord.init(),
      betaModels.TenantAuditLog.init(),
      betaModels.initializeAccounts('USD', 50000n, 1000000n),
    ]);

    // 7. Tenant Connection Manager
    connectionManager = new TenantConnectionManager({
      baseClusterUri: replSetUri,
      maxConnections: 10,
    });

    // 8. Services & Controller
    ledgerService = new LedgerService();
    usageService = new UsageService(defaultPricingEngine, ledgerService);
    usageController = new UsageController(usageService, redisClient);

    // 9. Express Test App
    app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.requestId = 'req_usage_test';
      next();
    });
    app.use(
      express.json({
        verify: (req: Request, _res: Response, buf: Buffer) => {
          req.rawBody = buf;
        },
      })
    );

    const authenticate = createAuthenticateMiddleware(jwtService, redisClient);
    const tenantContext = createTenantContextMiddleware({
      connectionManager,
      controlDbConn: controlConn,
    });
    const verifySignature = createVerifyTenantSignatureMiddleware({ redisClient });

    const router = express.Router();
    router.use(authenticate);
    router.use(tenantContext);
    router.use(verifySignature);

    router.post('/record', usageController.recordUsage);
    router.post('/batch', usageController.recordUsageBatch);
    router.post('/aggregate-and-settle', usageController.aggregateAndSettle);
    router.get('/analytics', usageController.getAnalytics);
    router.get('/records', usageController.getUsageRecords);
    router.get('/pricing-plans', usageController.getPricingPlans);
    router.get('/audit-logs', usageController.getTenantAuditLogs);

    app.use('/api/v1/usage', router);

    // 10. Issue Tokens
    validAlphaAccessToken = jwtService.signAccessToken({
      userId: tenantAlphaUserId,
      orgId: tenantAlphaOrgId,
      role: 'ORG_ADMIN',
      email: 'admin@alpha-cloud.com',
      familyId: 'fam_usage_alpha',
    });

    validBetaAccessToken = jwtService.signAccessToken({
      userId: tenantBetaUserId,
      orgId: tenantBetaOrgId,
      role: 'ORG_ADMIN',
      email: 'admin@beta-labs.com',
      familyId: 'fam_usage_beta',
    });
  }, 40000);

  afterAll(async () => {
    if (tenantConn) await tenantConn.close();
    if (tenantBetaConn) await tenantBetaConn.close();
    if (connectionManager) await connectionManager.closeAll();
    if (controlConn) await controlConn.close();
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
    if (replSet) await replSet.stop();
  });

  function signRequestAlpha(method: string, path: string, body?: unknown) {
    const rawBody = body !== undefined ? JSON.stringify(body) : '';
    return signTenantRequest({
      privateKeyPem: tenantAlphaKeys.privateKey,
      keyId: 'key_alpha_1',
      method,
      path,
      body: rawBody,
    });
  }

  function signRequestBeta(method: string, path: string, body?: unknown) {
    const rawBody = body !== undefined ? JSON.stringify(body) : '';
    return signTenantRequest({
      privateKeyPem: tenantBetaKeys.privateKey,
      keyId: 'key_beta_1',
      method,
      path,
      body: rawBody,
    });
  }

  describe('1. Single Usage Recording & Immediate Ledger Settlement', () => {
    it('meters usage, applies Tier 0 pricing, and immediately posts a balanced double-entry charge', async () => {
      const path = '/api/v1/usage/record';
      const body = {
        resource: 'api_calls',
        units: 500, // In Tier 0 (0 to 1,000) @ 5 minor units = 2,500 minor units ($25.00)
        idempotencyKey: 'meter_rec_001',
        settleImmediately: true,
      };
      const headers = signRequestAlpha('POST', path, body);

      const res = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers)
        .send(body);

      expect(res.status).toBe(201);
      expect(res.body.usageRecord).toBeDefined();
      expect(res.body.usageRecord.resource).toBe('api_calls');
      expect(res.body.usageRecord.units).toBe(500);
      expect(res.body.usageRecord.costMinor).toBe(2500);
      expect(res.body.usageRecord.billed).toBe(true);
      expect(res.body.usageRecord.transactionId).toBeDefined();

      expect(res.body.transaction).toBeDefined();
      expect(res.body.transaction.status).toBe('POSTED');
      expect(res.body.transaction.amountMinor).toBe(2500);

      // Verify Account Balance in Tenant Database
      const primaryAcc = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAcc!.balanceMinor).toBe(-2500n);

      const clearingAcc = await tenantModels.Account.findOne({ accountRef: VIRTUAL_CLEARING_ACCOUNT });
      expect(clearingAcc!.balanceMinor).toBe(2500n);

      // Verify double-entry balancing invariant
      expect(primaryAcc!.balanceMinor + clearingAcc!.balanceMinor).toBe(0n);
    });
  });

  describe('2. Cumulative Monthly Progression Across Tier Boundaries', () => {
    it('seamlessly transitions into Tier 1 based on cumulative monthly consumption', async () => {
      // Prior usage this month is 500 units.
      // New usage: 1,000 units. Cumulative total will be 1,500.
      // Next 500 units in Tier 0 (500 to 1,000) @ 5 = 2,500 cents
      // Next 500 units in Tier 1 (1,000 to 1,500) @ 3 = 1,500 cents
      // Total cost = 4,000 cents ($40.00)
      const path = '/api/v1/usage/record';
      const body = {
        resource: 'api_calls',
        units: 1000,
        idempotencyKey: 'meter_rec_002',
        settleImmediately: true,
      };
      const headers = signRequestAlpha('POST', path, body);

      const res = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers)
        .send(body);

      expect(res.status).toBe(201);
      expect(res.body.usageRecord.costMinor).toBe(4000);
      expect(res.body.transaction.amountMinor).toBe(4000);

      // Account balance decreases by 4,000: from -2,500 to -6,500
      const primaryAcc = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAcc!.balanceMinor).toBe(-6500n);
    });
  });

  describe('3. Idempotent Replay Protection', () => {
    it('returns existing usage record and transaction without double-charging on identical replay', async () => {
      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;

      const path = '/api/v1/usage/record';
      const body = {
        resource: 'api_calls',
        units: 1000,
        idempotencyKey: 'meter_rec_002', // Re-using key from test 2
        settleImmediately: true,
      };
      const headers = signRequestAlpha('POST', path, body);

      const res = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers)
        .send(body);

      expect(res.status).toBe(201);
      expect(res.body.usageRecord.idempotencyKey).toBe('meter_rec_002');

      // Balance must NOT be deducted again
      const primaryAfter = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfter!.balanceMinor).toBe(balanceBefore);
    });
  });

  describe('4. Credit Limit Enforcement on Metered Usage', () => {
    it('rejects usage when cost exceeds available credit (402 INSUFFICIENT_FUNDS)', async () => {
      // Balance is -6500n. Set creditLimit to 8000n -> Available is 1500n.
      await tenantModels.Account.updateOne(
        { accountRef: 'PRIMARY' },
        { $set: { creditLimitMinor: 8000n } }
      );

      const path = '/api/v1/usage/record';
      const body = {
        resource: 'storage_gb',
        units: 200, // 200 GB @ 20 cents = 4,000 cents > 1,500 available credit!
        idempotencyKey: 'meter_rec_overlimit',
        settleImmediately: true,
      };
      const headers = signRequestAlpha('POST', path, body);

      const res = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers)
        .send(body);

      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS');

      // Account balance remains untouched
      const primary = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primary!.balanceMinor).toBe(-6500n);
    });
  });

  describe('5. Buffered Usage & Aggregate Billing Settlement', () => {
    it('buffers unbilled usage records and settles them into a single consolidated ledger charge', async () => {
      // Restore ample credit limit
      await tenantModels.Account.updateOne(
        { accountRef: 'PRIMARY' },
        { $set: { creditLimitMinor: 100000n } }
      );

      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;

      // 1. Ingest unbilled usage record (settleImmediately = false)
      const pathRecord = '/api/v1/usage/record';
      const body1 = {
        resource: 'compute_minutes',
        units: 100, // 100 mins in Tier 0 @ 10 = 1,000 minor units
        idempotencyKey: 'buffered_usage_001',
        settleImmediately: false,
      };
      const headers1 = signRequestAlpha('POST', pathRecord, body1);

      const res1 = await request(app)
        .post(pathRecord)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers1)
        .send(body1);

      expect(res1.status).toBe(201);
      expect(res1.body.usageRecord.billed).toBe(false);
      expect(res1.body.usageRecord.costMinor).toBe(1000);
      expect(res1.body.transaction).toBeNull();

      // Account balance MUST NOT change yet
      const primaryMid = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryMid!.balanceMinor).toBe(balanceBefore);

      // 2. Call aggregate-and-settle
      const pathSettle = '/api/v1/usage/aggregate-and-settle';
      const settleBody = { resource: 'compute_minutes' };
      const headersSettle = signRequestAlpha('POST', pathSettle, settleBody);

      const resSettle = await request(app)
        .post(pathSettle)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headersSettle)
        .send(settleBody);

      expect(resSettle.status).toBe(200);
      expect(resSettle.body.settledCount).toBe(1);
      expect(resSettle.body.totalAmountMinor).toBe(1000);
      expect(resSettle.body.transaction).toBeDefined();
      expect(resSettle.body.transaction.status).toBe('POSTED');

      // Verify the unbilled record is now marked as billed
      const updatedRecord = await tenantModels.UsageRecord.findOne({ idempotencyKey: 'buffered_usage_001' });
      expect(updatedRecord!.billed).toBe(true);
      expect(updatedRecord!.transactionId).toBeDefined();

      // Account balance is now debited by 1,000
      const primaryAfter = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfter!.balanceMinor).toBe(balanceBefore - 1000n);
    });

    it('idempotently recovers from interrupted usage record update during aggregate settlement without duplicate charges', async () => {
      // Restore ample credit limit
      await tenantModels.Account.updateOne(
        { accountRef: 'PRIMARY' },
        { $set: { creditLimitMinor: 100000n } }
      );

      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;

      // 1. Ingest 2 unbilled usage records
      const pathRecord = '/api/v1/usage/record';
      const body1 = {
        resource: 'compute_minutes',
        units: 50,
        idempotencyKey: 'buffered_recovery_001',
        settleImmediately: false,
      };
      const body2 = {
        resource: 'compute_minutes',
        units: 50,
        idempotencyKey: 'buffered_recovery_002',
        settleImmediately: false,
      };

      const res1 = await request(app)
        .post(pathRecord)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', pathRecord, body1))
        .send(body1);
      expect(res1.status).toBe(201);

      const res2 = await request(app)
        .post(pathRecord)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', pathRecord, body2))
        .send(body2);
      expect(res2.status).toBe(201);

      // Total cost = 50*10 + 50*10 = 1000 minor units
      const pathSettle = '/api/v1/usage/aggregate-and-settle';
      const settleBody = { resource: 'compute_minutes', idempotencyKey: 'settle_retry_recovery_001' };

      // 2. First settlement invocation
      const resSettle1 = await request(app)
        .post(pathSettle)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', pathSettle, settleBody))
        .send(settleBody);

      expect(resSettle1.status).toBe(200);
      expect(resSettle1.body.settledCount).toBe(2);
      expect(resSettle1.body.totalAmountMinor).toBe(1000);
      const originalTxnId = resSettle1.body.transaction._id;

      // Balance was debited once
      const primaryAfterFirst = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfterFirst!.balanceMinor).toBe(balanceBefore - 1000n);

      // 3. Simulate failure scenario: usage records remain unbilled in DB (as if updateMany failed)
      await tenantModels.UsageRecord.updateMany(
        { idempotencyKey: { $in: ['buffered_recovery_001', 'buffered_recovery_002'] } },
        { $set: { billed: false }, $unset: { transactionId: 1 } }
      );

      // 4. Retry settlement with the exact same idempotencyKey
      const resSettle2 = await request(app)
        .post(pathSettle)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', pathSettle, settleBody))
        .send(settleBody);

      expect(resSettle2.status).toBe(200);
      expect(resSettle2.body.settledCount).toBe(2);
      expect(resSettle2.body.totalAmountMinor).toBe(1000);
      expect(resSettle2.body.transaction._id).toBe(originalTxnId);

      // Balance MUST NOT be debited again
      const primaryAfterSecond = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfterSecond!.balanceMinor).toBe(balanceBefore - 1000n);

      // Usage records MUST be recovered and marked as billed
      const rec1 = await tenantModels.UsageRecord.findOne({ idempotencyKey: 'buffered_recovery_001' });
      const rec2 = await tenantModels.UsageRecord.findOne({ idempotencyKey: 'buffered_recovery_002' });
      expect(rec1!.billed).toBe(true);
      expect(rec1!.transactionId?.toString()).toBe(originalTxnId);
      expect(rec2!.billed).toBe(true);
      expect(rec2!.transactionId?.toString()).toBe(originalTxnId);

      // Exactly ONE transaction document exists for this settlement
      const txnCount = await tenantModels.Transaction.countDocuments({
        idempotencyKey: `settle:${tenantAlphaOrgId}:settle_retry_recovery_001`,
      });
      expect(txnCount).toBe(1);
    });

    it('supports deterministic batch settlement replay when no explicit idempotencyKey is supplied', async () => {
      // 1. Ingest unbilled record
      const pathRecord = '/api/v1/usage/record';
      const body = {
        resource: 'compute_minutes',
        units: 30, // 30 * 10 = 300 minor units
        idempotencyKey: 'buffered_batch_hash_001',
        settleImmediately: false,
      };

      const resRecord = await request(app)
        .post(pathRecord)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', pathRecord, body))
        .send(body);
      expect(resRecord.status).toBe(201);

      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;

      // 2. First settlement without explicit idempotencyKey
      const pathSettle = '/api/v1/usage/aggregate-and-settle';
      const settleBody = { resource: 'compute_minutes' };

      const resSettle1 = await request(app)
        .post(pathSettle)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', pathSettle, settleBody))
        .send(settleBody);

      expect(resSettle1.status).toBe(200);
      expect(resSettle1.body.settledCount).toBe(1);
      expect(resSettle1.body.totalAmountMinor).toBe(300);
      const originalTxnId = resSettle1.body.transaction._id;

      // Account debited by 300
      const primaryAfterFirst = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfterFirst!.balanceMinor).toBe(balanceBefore - 300n);

      // 3. Simulate failure where usage record was not marked as billed
      await tenantModels.UsageRecord.updateOne(
        { idempotencyKey: 'buffered_batch_hash_001' },
        { $set: { billed: false }, $unset: { transactionId: 1 } }
      );

      // 4. Retry settlement for the same batch
      const resSettle2 = await request(app)
        .post(pathSettle)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', pathSettle, settleBody))
        .send(settleBody);

      expect(resSettle2.status).toBe(200);
      expect(resSettle2.body.settledCount).toBe(1);
      expect(resSettle2.body.totalAmountMinor).toBe(300);
      expect(resSettle2.body.transaction._id).toBe(originalTxnId);

      // Zero double charge
      const primaryAfterSecond = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfterSecond!.balanceMinor).toBe(balanceBefore - 300n);

      // Record is marked billed
      const rec = await tenantModels.UsageRecord.findOne({ idempotencyKey: 'buffered_batch_hash_001' });
      expect(rec!.billed).toBe(true);
      expect(rec!.transactionId?.toString()).toBe(originalTxnId);
    });
  });

  describe('6. Batch Usage Ingestion (POST /api/v1/usage/batch)', () => {
    it('ingests an array of usage events in a single batch call', async () => {
      const path = '/api/v1/usage/batch';
      const body = {
        records: [
          { resource: 'bandwidth_egress', units: 10, idempotencyKey: 'batch_egress_1', settleImmediately: true },
          { resource: 'bandwidth_egress', units: 20, idempotencyKey: 'batch_egress_2', settleImmediately: true },
        ],
      };
      const headers = signRequestAlpha('POST', path, body);

      const res = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers)
        .send(body);

      expect(res.status).toBe(201);
      expect(res.body.count).toBe(2);
      expect(res.body.records).toHaveLength(2);
      // 10 GB @ 15 = 150 cents; 20 GB @ 15 = 300 cents; total = 450 cents
      expect(res.body.totalCostMinor).toBe(450);
    });
  });

  describe('7. Analytics Dashboard Query API (GET /api/v1/usage/analytics)', () => {
    it('returns summary metrics, spend trends, resource breakdown, and status breakdown', async () => {
      const path = '/api/v1/usage/analytics?range=30d';
      const headers = signRequestAlpha('GET', path);

      const res = await request(app)
        .get(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers);

      expect(res.status).toBe(200);

      // Summary
      expect(res.body.summary).toBeDefined();
      expect(res.body.summary.currency).toBe('USD');
      expect(res.body.summary.totalSpendMinor).toBeGreaterThan(0);
      expect(res.body.summary.transactionSuccessRate).toBe(88); // 7 POSTED / 8 total transactions = 88%
      expect(res.body.summary.limitUsedPercent).toBeDefined();

      // Spend Over Time
      expect(res.body.spendOverTime).toBeInstanceOf(Array);
      expect(res.body.spendOverTime.length).toBeGreaterThan(0);

      // Resource Breakdown
      expect(res.body.resourceBreakdown).toBeInstanceOf(Array);
      const resources = res.body.resourceBreakdown.map((r: { resource: string }) => r.resource);
      expect(resources).toContain('api_calls');
      expect(resources).toContain('compute_minutes');
      expect(resources).toContain('bandwidth_egress');

      // Status Breakdown
      expect(res.body.statusBreakdown).toBeInstanceOf(Array);
      const postedStatus = res.body.statusBreakdown.find((s: { status: string }) => s.status === 'POSTED');
      expect(postedStatus).toBeDefined();
      expect(postedStatus.count).toBeGreaterThan(0);

      // Unbilled summary fields are present and numeric
      expect(typeof res.body.summary.unbilledCount).toBe('number');
      expect(Number(res.body.summary.unbilledAmountMinor)).toBeGreaterThanOrEqual(0);
    });

    it('accurately aggregates unbilledCount and unbilledAmountMinor and clears after settlement', async () => {
      const recordPath = '/api/v1/usage/record';
      const unbilledRes = await request(app)
        .post(recordPath)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', recordPath, { resource: 'api_calls', units: 20, costMinor: 325, settleImmediately: false }))
        .send({ resource: 'api_calls', units: 20, costMinor: 325, settleImmediately: false });
      expect(unbilledRes.status).toBe(201);

      const analyticsBefore = await request(app)
        .get('/api/v1/usage/analytics?range=30d')
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('GET', '/api/v1/usage/analytics?range=30d'));
      expect(analyticsBefore.status).toBe(200);
      expect(analyticsBefore.body.summary.unbilledCount).toBeGreaterThanOrEqual(1);
      expect(Number(analyticsBefore.body.summary.unbilledAmountMinor)).toBeGreaterThanOrEqual(325);

      const settleRes = await request(app)
        .post('/api/v1/usage/aggregate-and-settle')
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', '/api/v1/usage/aggregate-and-settle', { idempotencyKey: 'analytics_unbilled_settle_01' }))
        .send({ idempotencyKey: 'analytics_unbilled_settle_01' });
      expect(settleRes.status).toBe(200);

      const analyticsAfter = await request(app)
        .get('/api/v1/usage/analytics?range=30d')
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('GET', '/api/v1/usage/analytics?range=30d'));
      expect(analyticsAfter.status).toBe(200);
      expect(analyticsAfter.body.summary.unbilledCount).toBe(0);
      expect(Number(analyticsAfter.body.summary.unbilledAmountMinor)).toBe(0);
    });
  });

  describe('8. Pricing Plans & Tenant Audit Logs', () => {
    it('retrieves configured pricing plans (GET /api/v1/usage/pricing-plans)', async () => {
      const path = '/api/v1/usage/pricing-plans';
      const headers = signRequestAlpha('GET', path);

      const res = await request(app)
        .get(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers);

      expect(res.status).toBe(200);
      expect(res.body.plans).toBeInstanceOf(Array);
      const resources = res.body.plans.map((p: { resource: string }) => p.resource);
      expect(resources).toContain('api_calls');
      expect(resources).toContain('compute_minutes');
      expect(resources).toContain('storage_gb');
    });

    it('records and returns tenant audit logs (GET /api/v1/usage/audit-logs)', async () => {
      const path = '/api/v1/usage/audit-logs?page=1&limit=10';
      const headers = signRequestAlpha('GET', path);

      const res = await request(app)
        .get(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers);

      expect(res.status).toBe(200);
      expect(res.body.logs).toBeInstanceOf(Array);
      expect(res.body.logs.length).toBeGreaterThan(0);

      const actions = res.body.logs.map((l: { action: string }) => l.action);
      expect(actions).toContain('USAGE_RECORDED');
      expect(actions).toContain('USAGE_SETTLED');
    });
  });

  describe('9. Multi-Tenant Physical Isolation', () => {
    it('strictly isolates tenant usage data and analytics across discrete databases', async () => {
      // 1. Record usage in Tenant Beta
      const path = '/api/v1/usage/record';
      const bodyBeta = {
        resource: 'ai_tokens',
        units: 50000,
        idempotencyKey: 'beta_usage_001',
        settleImmediately: true,
      };
      const headersBeta = signRequestBeta('POST', path, bodyBeta);

      const resBeta = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validBetaAccessToken}`)
        .set(headersBeta)
        .send(bodyBeta);

      expect(resBeta.status).toBe(201);
      expect(resBeta.body.usageRecord.resource).toBe('ai_tokens');

      // 2. Query Tenant Alpha's usage records: must NOT contain ai_tokens
      const pathAlphaRecords = '/api/v1/usage/records?resource=ai_tokens';
      const headersAlpha = signRequestAlpha('GET', pathAlphaRecords);

      const resAlpha = await request(app)
        .get(pathAlphaRecords)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headersAlpha);

      expect(resAlpha.status).toBe(200);
      expect(resAlpha.body.records).toHaveLength(0);
      expect(resAlpha.body.pagination.total).toBe(0);

      // 3. Directly inspect Tenant Alpha's DB: zero Beta records
      const alphaDirect = await tenantModels.UsageRecord.find({ idempotencyKey: 'beta_usage_001' });
      expect(alphaDirect).toHaveLength(0);
    });
  });

  describe('10. Redis Concurrency Lock & Idempotency Reliability', () => {
    it('rejects usage metering when Redis lock is held by another process (409 CONCURRENT_METERING_IN_PROGRESS)', async () => {
      const lockKey = `lock:meter:${tenantAlphaOrgId}:storage_gb`;
      // Manually simulate another concurrent process holding the Redis lock
      const lockAcquired = await redisClient.set(lockKey, 'simulated_concurrent_lock_holder', 'PX', 10000, 'NX');
      expect(lockAcquired).toBe('OK');

      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;
      const txnCountBefore = await tenantModels.Transaction.countDocuments();
      const usageCountBefore = await tenantModels.UsageRecord.countDocuments({ resource: 'storage_gb' });

      try {
        const path = '/api/v1/usage/record';
        const body = {
          resource: 'storage_gb',
          units: 50,
          idempotencyKey: 'meter_lock_contention_001',
          settleImmediately: true,
        };
        const headers = signRequestAlpha('POST', path, body);

        const res = await request(app)
          .post(path)
          .set('Authorization', `Bearer ${validAlphaAccessToken}`)
          .set(headers)
          .send(body);

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('CONCURRENT_METERING_IN_PROGRESS');

        // Verify no usage record persisted
        const usageCountAfter = await tenantModels.UsageRecord.countDocuments({ resource: 'storage_gb' });
        expect(usageCountAfter).toBe(usageCountBefore);

        // Verify no transaction posted
        const txnCountAfter = await tenantModels.Transaction.countDocuments();
        expect(txnCountAfter).toBe(txnCountBefore);

        // Verify balance strictly untouched
        const primaryAfter = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
        expect(primaryAfter!.balanceMinor).toBe(balanceBefore);
      } finally {
        // Release simulated lock
        await redisClient.del(lockKey);
      }
    });

    it('safely releases Redis lock allowing subsequent metering operations to proceed immediately', async () => {
      // With lock released, metering for storage_gb must succeed
      const path = '/api/v1/usage/record';
      const body = {
        resource: 'storage_gb',
        units: 50, // 50 * 20 = 1,000 minor units
        idempotencyKey: 'meter_lock_released_002',
        settleImmediately: true,
      };
      const headers = signRequestAlpha('POST', path, body);

      const res = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers)
        .send(body);

      expect(res.status).toBe(201);
      expect(res.body.usageRecord.resource).toBe('storage_gb');
      expect(res.body.usageRecord.costMinor).toBe(1000);
      expect(res.body.transaction.status).toBe('POSTED');

      // Verify lock was released in Redis (no lingering lock key)
      const lockKey = `lock:meter:${tenantAlphaOrgId}:storage_gb`;
      const lockVal = await redisClient.get(lockKey);
      expect(lockVal).toBeNull();
    });

    it('rejects duplicate idempotency key when payload differs (409 IDEMPOTENCY_PAYLOAD_MISMATCH)', async () => {
      // First: create usage record with 50 units of storage_gb
      const path = '/api/v1/usage/record';
      const bodyOriginal = {
        resource: 'storage_gb',
        units: 50,
        idempotencyKey: 'meter_payload_mismatch_003',
        settleImmediately: true,
      };
      const headersOriginal = signRequestAlpha('POST', path, bodyOriginal);

      const resOriginal = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headersOriginal)
        .send(bodyOriginal);
      expect(resOriginal.status).toBe(201);

      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;

      // Second: re-send with same idempotency key but DIFFERENT units (150 units)
      const bodyConflicting = {
        resource: 'storage_gb',
        units: 150,
        idempotencyKey: 'meter_payload_mismatch_003',
        settleImmediately: true,
      };
      const headersConflicting = signRequestAlpha('POST', path, bodyConflicting);

      const resConflicting = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headersConflicting)
        .send(bodyConflicting);

      expect(resConflicting.status).toBe(409);
      expect(resConflicting.body.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');

      // Balance must NOT have been deducted a second time
      const primaryAfter = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfter!.balanceMinor).toBe(balanceBefore);
    });

    it('consistently returns original usage record and transaction on exact replay without duplicate debit', async () => {
      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;

      const path = '/api/v1/usage/record';
      const body = {
        resource: 'storage_gb',
        units: 50,
        idempotencyKey: 'meter_payload_mismatch_003', // Replay identical payload
        settleImmediately: true,
      };
      const headers = signRequestAlpha('POST', path, body);

      const res = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers)
        .send(body);

      expect(res.status).toBe(201);
      expect(res.body.usageRecord.idempotencyKey).toBe('meter_payload_mismatch_003');
      expect(res.body.usageRecord.units).toBe(50);

      // Financial balance remains unchanged
      const primaryAfter = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfter!.balanceMinor).toBe(balanceBefore);
    });

    it('maintains strict ledger balance and double-entry consistency after a failed over-limit operation', async () => {
      // Set credit limit lower than simulated charge
      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;

      const path = '/api/v1/usage/record';
      const body = {
        resource: 'storage_gb',
        units: 500000, // 500,000 * 20 = 10,000,000 cents ($100,000) exceeds primary balance + credit limit!
        idempotencyKey: 'meter_failed_limit_004',
        settleImmediately: true,
      };
      const headers = signRequestAlpha('POST', path, body);

      const res = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headers)
        .send(body);

      expect(res.status).toBe(402);
      expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS');

      // 1. Verify no billed UsageRecord was created
      const unbilledOrBilled = await tenantModels.UsageRecord.findOne({ idempotencyKey: 'meter_failed_limit_004' });
      expect(unbilledOrBilled).toBeNull();

      // 2. Verify account balances remain exactly as before
      const primaryAfter = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const clearingAfter = await tenantModels.Account.findOne({ accountRef: VIRTUAL_CLEARING_ACCOUNT });
      expect(primaryAfter!.balanceMinor).toBe(balanceBefore);

      // 3. Double-entry zero-sum invariant holds
      expect(primaryAfter!.balanceMinor + clearingAfter!.balanceMinor).toBe(0n);

      // 4. Verify lock was safely released and not stuck
      const lockKey = `lock:meter:${tenantAlphaOrgId}:storage_gb`;
      const lockVal = await redisClient.get(lockKey);
      expect(lockVal).toBeNull();
    });

    it('handles concurrent usage requests safely without double-counting or breaking ledger balance invariant', async () => {
      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const clearingBefore = await tenantModels.Account.findOne({ accountRef: VIRTUAL_CLEARING_ACCOUNT });

      const path = '/api/v1/usage/record';

      // Fire 4 concurrent requests for compute_minutes with distinct idempotency keys
      const promises = [1, 2, 3, 4].map((i) => {
        const body = {
          resource: 'compute_minutes',
          units: 25, // 25 * 10 = 250 minor units
          idempotencyKey: `meter_concurrent_${i}_005`,
          settleImmediately: true,
        };
        const headers = signRequestAlpha('POST', path, body);
        return request(app)
          .post(path)
          .set('Authorization', `Bearer ${validAlphaAccessToken}`)
          .set(headers)
          .send(body);
      });

      const results = await Promise.all(promises);

      // Every response must be either 201 (processed) or 409 (serialized/lock held)
      let successfulCount = 0;
      for (const res of results) {
        expect([201, 409]).toContain(res.status);
        if (res.status === 201) {
          successfulCount++;
          expect(res.body.transaction.status).toBe('POSTED');
        }
      }

      // At least 1 request must have succeeded
      expect(successfulCount).toBeGreaterThanOrEqual(1);

      // Verify that every posted transaction has balanced double-entry entries
      const primaryAfter = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const clearingAfter = await tenantModels.Account.findOne({ accountRef: VIRTUAL_CLEARING_ACCOUNT });

      // Exactly successfulCount * 250 debited
      const totalDebited = BigInt(successfulCount * 250);
      expect(primaryAfter!.balanceMinor).toBe(primaryBefore!.balanceMinor - totalDebited);
      expect(clearingAfter!.balanceMinor).toBe(clearingBefore!.balanceMinor + totalDebited);

      // Double-entry invariant strictly preserved
      expect(primaryAfter!.balanceMinor + clearingAfter!.balanceMinor).toBe(0n);
    });

    it('extracts idempotency key from Idempotency-Key HTTP header and prevents duplicate billing on exact replay', async () => {
      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;

      const path = '/api/v1/usage/record';
      const body = {
        resource: 'compute_minutes',
        units: 15, // 15 * 10 = 150 minor units
        settleImmediately: true,
      };
      const headers = signRequestAlpha('POST', path, body);

      // First request: provided via Idempotency-Key HTTP header
      const res1 = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set('Idempotency-Key', 'header_idem_compute_010')
        .set(headers)
        .send(body);

      expect(res1.status).toBe(201);
      expect(res1.body.usageRecord.idempotencyKey).toBe('header_idem_compute_010');
      expect(res1.body.usageRecord.costMinor).toBe(150);
      expect(res1.body.transaction.status).toBe('POSTED');

      // Balance was debited by 150
      const primaryAfterFirst = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfterFirst!.balanceMinor).toBe(balanceBefore - 150n);

      // Second request: exact replay with identical body & header
      const headersReplay = signRequestAlpha('POST', path, body);
      const res2 = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set('Idempotency-Key', 'header_idem_compute_010')
        .set(headersReplay)
        .send(body);

      expect(res2.status).toBe(201);
      expect(res2.body.usageRecord.idempotencyKey).toBe('header_idem_compute_010');
      expect(res2.body.usageRecord._id).toBe(res1.body.usageRecord._id);

      // Balance must NOT be debited again
      const primaryAfterSecond = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfterSecond!.balanceMinor).toBe(balanceBefore - 150n);
    });

    it('rolls back MongoDB ledger transaction on simulated failure and successfully recovers on retry', async () => {
      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;

      const path = '/api/v1/usage/record';
      const body = {
        resource: 'compute_minutes',
        units: 20, // 20 * 10 = 200 minor units
        idempotencyKey: 'meter_sim_fail_rollback_011',
        settleImmediately: true,
      };
      const headersSimFail = signRequestAlpha('POST', path, body);

      // 1. Send with x-simulate-failure: network_disconnect
      const resFail = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set('x-simulate-failure', 'network_disconnect')
        .set(headersSimFail)
        .send(body);

      expect(resFail.status).toBe(500);

      // Verify transaction was marked as ROLLED_BACK
      const rolledBackTxn = await tenantModels.Transaction.findOne({
        idempotencyKey: 'txn:meter:meter_sim_fail_rollback_011',
      });
      expect(rolledBackTxn).not.toBeNull();
      expect(rolledBackTxn!.status).toBe('ROLLED_BACK');

      // Verify balance is completely untouched
      const primaryAfterFail = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfterFail!.balanceMinor).toBe(balanceBefore);

      // Verify no usage record persisted
      const failedUsage = await tenantModels.UsageRecord.findOne({
        idempotencyKey: 'meter_sim_fail_rollback_011',
      });
      expect(failedUsage).toBeNull();

      // 2. Retry the exact same request without simulated failure header
      const headersRetry = signRequestAlpha('POST', path, body);
      const resRetry = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(headersRetry)
        .send(body);

      expect(resRetry.status).toBe(201);
      expect(resRetry.body.usageRecord.idempotencyKey).toBe('meter_sim_fail_rollback_011');
      expect(resRetry.body.transaction.status).toBe('POSTED');

      // Verify transaction transitioned from ROLLED_BACK to POSTED
      const recoveredTxn = await tenantModels.Transaction.findOne({
        idempotencyKey: 'txn:meter:meter_sim_fail_rollback_011',
      });
      expect(recoveredTxn!.status).toBe('POSTED');
      expect(recoveredTxn!._id.toString()).toBe(rolledBackTxn!._id.toString());

      // Balance debited exactly once
      const primaryAfterRetry = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      expect(primaryAfterRetry!.balanceMinor).toBe(balanceBefore - 200n);
    });

    it('enforces token ownership safety during lock release to prevent deleting another worker lock', async () => {
      const testKey = `lock:meter:${tenantAlphaOrgId}:ownership_test_resource`;

      // 1. Worker 1 acquires lock
      const lock1 = await acquireDistributedLock(testKey, 10000, redisClient);
      expect(lock1.acquired).toBe(true);

      // Verify lock ownership with lock1 token
      const isOwned1 = await verifyLockOwnership(testKey, lock1.token, undefined, redisClient);
      expect(isOwned1).toBe(true);

      // 2. Worker 2 attempts to release Worker 1's lock with mismatched token
      const foreignToken = 'foreign-unauthorized-uuid-token';
      const isOwnedForeign = await verifyLockOwnership(testKey, foreignToken, undefined, redisClient);
      expect(isOwnedForeign).toBe(false);

      const releaseForeign = await releaseDistributedLock(testKey, foreignToken, undefined, redisClient);
      expect(releaseForeign).toBe(false);

      // Key must STILL exist in Redis with Worker 1's token
      const currentToken = await redisClient.get(testKey);
      expect(currentToken).toBe(lock1.token);

      // 3. Worker 1 legitimately releases with matching token
      const releaseLegit = await releaseDistributedLock(testKey, lock1.token, undefined, redisClient);
      expect(releaseLegit).toBe(true);

      // Key must now be deleted
      const deletedToken = await redisClient.get(testKey);
      expect(deletedToken).toBeNull();
    });

    it('automatically refunds orphaned ledger charges if usage record persistence fails', async () => {
      const primaryBefore = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const balanceBefore = primaryBefore!.balanceMinor;

      // Mock UsageRecord.prototype.save on tenantModels to throw simulating an unexpected DB crash during save
      const saveSpy = vi.spyOn(tenantModels.UsageRecord.prototype, 'save').mockRejectedValueOnce(
        new Error('MONGO_WRITE_CRASH: Simulated disk failure during UsageRecord persistence')
      );

      await expect(
        usageService.recordUsage({
          input: {
            resource: 'compute_minutes',
            units: 30, // 30 * 10 = 300 minor units
            idempotencyKey: 'meter_orphan_refund_012',
            settleImmediately: true,
          },
          actorId: tenantAlphaUserId,
          orgId: tenantAlphaOrgId,
          signatureKeyId: 'key_alpha_1',
          models: tenantModels,
          requestId: 'req_orphan_test',
          clientIp: '127.0.0.1',
          redisClient,
        })
      ).rejects.toThrow('MONGO_WRITE_CRASH');

      // 1. Balance must be fully restored by the automatic double-entry refund
      const primaryAfter = await tenantModels.Account.findOne({ accountRef: 'PRIMARY' });
      const clearingAfter = await tenantModels.Account.findOne({ accountRef: VIRTUAL_CLEARING_ACCOUNT });
      expect(primaryAfter!.balanceMinor).toBe(balanceBefore);
      expect(primaryAfter!.balanceMinor + clearingAfter!.balanceMinor).toBe(0n);

      // 2. An orphaned refund transaction must be recorded with reason
      const refundTxn = await tenantModels.Transaction.findOne({
        idempotencyKey: 'refund:orphan:txn:meter:meter_orphan_refund_012',
      });
      expect(refundTxn).not.toBeNull();
      expect(refundTxn!.status).toBe('POSTED');
      expect(refundTxn!.type).toBe('refund');
      expect(refundTxn!.metadata?.reason).toBe('AUTO_REFUND_ORPHANED_USAGE_CHARGE');

      saveSpy.mockRestore();
    });

    it('rejects invalid usage units (non-positive or above upper bound) with 400 VALIDATION_ERROR', async () => {
      const path = '/api/v1/usage/record';
      for (const badUnits of [0, -15, 2_000_000_000]) {
        const body = { resource: 'compute_minutes', units: badUnits, settleImmediately: true };
        const res = await request(app)
          .post(path)
          .set('Authorization', `Bearer ${validAlphaAccessToken}`)
          .set(signRequestAlpha('POST', path, body))
          .send(body);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
    });

    it('rejects idempotency key reuse when settleImmediately or explicit costMinor differs (409)', async () => {
      const path = '/api/v1/usage/record';
      const bodyBuffered = {
        resource: 'compute_minutes',
        units: 12,
        idempotencyKey: 'meter_settle_flag_mismatch_013',
        settleImmediately: false,
      };
      const res1 = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', path, bodyBuffered))
        .send(bodyBuffered);
      expect(res1.status).toBe(201);
      expect(res1.body.usageRecord.billed).toBe(false);

      // Replay same key with settleImmediately: true
      const bodyImmediate = { ...bodyBuffered, settleImmediately: true };
      const resMismatch = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', path, bodyImmediate))
        .send(bodyImmediate);
      expect(resMismatch.status).toBe(409);
      expect(resMismatch.body.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');

      // Replay with explicit altered costMinor
      const bodyCostConflict = { ...bodyBuffered, costMinor: 9999 };
      const resCostMismatch = await request(app)
        .post(path)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', path, bodyCostConflict))
        .send(bodyCostConflict);
      expect(resCostMismatch.status).toBe(409);
      expect(resCostMismatch.body.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    });

    it('marks zero-cost buffered usage records as billed during aggregate settlement', async () => {
      await usageService.recordUsage({
        input: {
          resource: 'compute_minutes',
          units: 5,
          costMinor: 0,
          idempotencyKey: 'meter_zero_cost_buf_014',
          settleImmediately: false,
        },
        actorId: tenantAlphaUserId,
        orgId: tenantAlphaOrgId,
        signatureKeyId: 'key_alpha_1',
        models: tenantModels,
        requestId: 'req_zero_cost',
        clientIp: '127.0.0.1',
        redisClient,
      });

      const settleRes = await usageService.aggregateAndSettle({
        input: { resource: 'compute_minutes' },
        actorId: tenantAlphaUserId,
        orgId: tenantAlphaOrgId,
        signatureKeyId: 'key_alpha_1',
        models: tenantModels,
        requestId: 'req_zero_cost_settle',
        clientIp: '127.0.0.1',
        redisClient,
      });
      expect(settleRes.settledCount).toBeGreaterThanOrEqual(1);

      const zeroRec = await tenantModels.UsageRecord.findOne({ idempotencyKey: 'meter_zero_cost_buf_014' });
      expect(zeroRec!.billed).toBe(true);
    });

    it('aborts billing safely with LOCK_SERVICE_UNAVAILABLE when Redis lock service fails', async () => {
      const brokenRedis = new Redis({
        host: '127.0.0.1',
        port: 1,
        maxRetriesPerRequest: 0,
        retryStrategy: () => null,
        connectTimeout: 200,
        lazyConnect: true,
      });
      brokenRedis.on('error', () => {});

      const primaryBefore = (await tenantModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
      const usageCountBefore = await tenantModels.UsageRecord.countDocuments();

      await expect(
        usageService.recordUsage({
          input: {
            resource: 'compute_minutes',
            units: 10,
            idempotencyKey: 'meter_broken_redis_lock_015',
            settleImmediately: true,
          },
          actorId: tenantAlphaUserId,
          orgId: tenantAlphaOrgId,
          signatureKeyId: 'key_alpha_1',
          models: tenantModels,
          requestId: 'req_broken_redis',
          clientIp: '127.0.0.1',
          redisClient: brokenRedis,
        })
      ).rejects.toThrow('LOCK_SERVICE_UNAVAILABLE');

      expect((await tenantModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor).toBe(primaryBefore);
      expect(await tenantModels.UsageRecord.countDocuments()).toBe(usageCountBefore);
      brokenRedis.disconnect();
    });

    it('rejects settlement idempotency reuse when startDate scope differs (409 IDEMPOTENCY_PAYLOAD_MISMATCH)', async () => {
      const recordPath = '/api/v1/usage/record';
      const settlePath = '/api/v1/usage/aggregate-and-settle';

      const recBody = {
        resource: 'storage_gb',
        units: 4,
        costMinor: 120,
        idempotencyKey: 'scope_check_usage_01',
        settleImmediately: false,
      };
      const recRes = await request(app)
        .post(recordPath)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', recordPath, recBody))
        .send(recBody);
      expect(recRes.status).toBe(201);

      const scope1 = {
        resource: 'storage_gb',
        startDate: '2026-12-01T00:00:00.000Z',
        idempotencyKey: 'scope_check_settle_01',
      };
      const firstSettle = await request(app)
        .post(settlePath)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', settlePath, scope1))
        .send(scope1);
      expect(firstSettle.status).toBe(200);
      expect(firstSettle.body.settledCount).toBe(1);

      // Replay same idempotencyKey + resource, but different startDate -> must be rejected
      const scope2 = {
        resource: 'storage_gb',
        startDate: '2026-12-05T00:00:00.000Z',
        idempotencyKey: 'scope_check_settle_01',
      };
      const mismatchRes = await request(app)
        .post(settlePath)
        .set('Authorization', `Bearer ${validAlphaAccessToken}`)
        .set(signRequestAlpha('POST', settlePath, scope2))
        .send(scope2);
      expect(mismatchRes.status).toBe(409);
      expect(mismatchRes.body.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    });

    it('validates usage records before settlement (INVALID_USAGE_RECORD) and auto-refunds orphaned settlement charges on updateMany failure', async () => {
      // 1. Corrupt negative costMinor bypassed schema via raw collection insert
      await tenantModels.UsageRecord.collection.insertOne({
        resource: 'corrupt_check',
        units: 5,
        costMinor: -50n,
        ts: new Date(),
        billed: false,
      });

      const primaryBeforeCorrupt = (await tenantModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
      await expect(
        usageService.aggregateAndSettle({
          input: { resource: 'corrupt_check', idempotencyKey: 'corrupt_settle_01' },
          actorId: tenantAlphaUserId,
          orgId: tenantAlphaOrgId,
          signatureKeyId: 'key_alpha_1',
          models: tenantModels,
          requestId: 'req_corrupt',
          clientIp: '127.0.0.1',
          redisClient,
        })
      ).rejects.toThrow('INVALID_USAGE_RECORD');
      expect((await tenantModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor).toBe(primaryBeforeCorrupt);
      await tenantModels.UsageRecord.deleteMany({ resource: 'corrupt_check' });

      // 2. Orphaned settlement charge auto-refunded when updateMany throws after processTransaction commit
      await usageService.recordUsage({
        input: {
          resource: 'orphan_settle_check',
          units: 10,
          costMinor: 450,
          idempotencyKey: 'orphan_settle_rec_01',
          settleImmediately: false,
        },
        actorId: tenantAlphaUserId,
        orgId: tenantAlphaOrgId,
        signatureKeyId: 'key_alpha_1',
        models: tenantModels,
        requestId: 'req_orphan_rec',
        clientIp: '127.0.0.1',
        redisClient,
      });

      const primaryBeforeOrphan = (await tenantModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor;
      const clearingBeforeOrphan = (await tenantModels.Account.findOne({ accountRef: VIRTUAL_CLEARING_ACCOUNT }))!.balanceMinor;

      const updateSpy = vi
        .spyOn(tenantModels.UsageRecord, 'updateMany')
        .mockRejectedValueOnce(new Error('Simulated UsageRecord updateMany failure'));

      await expect(
        usageService.aggregateAndSettle({
          input: { resource: 'orphan_settle_check', idempotencyKey: 'orphan_settle_run_01' },
          actorId: tenantAlphaUserId,
          orgId: tenantAlphaOrgId,
          signatureKeyId: 'key_alpha_1',
          models: tenantModels,
          requestId: 'req_orphan_settle',
          clientIp: '127.0.0.1',
          redisClient,
        })
      ).rejects.toThrow('Simulated UsageRecord updateMany failure');

      updateSpy.mockRestore();

      // Net account & clearing balances must be unchanged (charge + automatic orphan refund)
      expect((await tenantModels.Account.findOne({ accountRef: 'PRIMARY' }))!.balanceMinor).toBe(primaryBeforeOrphan);
      expect((await tenantModels.Account.findOne({ accountRef: VIRTUAL_CLEARING_ACCOUNT }))!.balanceMinor).toBe(
        clearingBeforeOrphan
      );
      const stillUnbilled = await tenantModels.UsageRecord.findOne({ idempotencyKey: 'orphan_settle_rec_01' });
      expect(stillUnbilled!.billed).toBe(false);

      // Clean up unbilled test record so later tests remain isolated
      await tenantModels.UsageRecord.deleteMany({ resource: 'orphan_settle_check' });
    });
  });
});
