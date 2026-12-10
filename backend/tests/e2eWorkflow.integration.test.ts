import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Express } from 'express';
import request from 'supertest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { RedisMemoryServer } from 'redis-memory-server';
import mongoose, { Connection } from 'mongoose';
import { Redis } from 'ioredis';
import { generateKeyPairSync } from 'node:crypto';

describe('Full End-to-End Application Workflow Integration Tests', () => {
  let replSet: MongoMemoryReplSet;
  let redisServer: RedisMemoryServer;
  let controlConn: Connection;
  let redisClient: Redis;
  let app: Express;

  let signTenantRequest: typeof import('../src/gateway/verifyTenantSignature.js').signTenantRequest;
  let controlModels: ReturnType<typeof import('../src/models/control/index.js').getControlModels>;
  let tenantConnectionManager: typeof import('../src/tenancy/tenantConnectionManager.js').tenantConnectionManager;
  let getTenantModels: typeof import('../src/models/tenant/index.js').getTenantModels;
  let setRedisClientFn: typeof import('../src/redis/client.js').setRedisClient;
  let setControlDbFn: typeof import('../src/models/control/index.js').setControlDbConnection;
  let setServerShuttingDownFn: typeof import('../src/app.js').setServerShuttingDown;

  const gatewayKeys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const org1Keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const org2Keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  let org1Id: string;
  let org1KeyId: string;
  let org2Id: string;
  let org2KeyId: string;
  let accessToken: string;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const mongoUri = replSet.getUri();

    redisServer = new RedisMemoryServer();
    const redisHost = await redisServer.getHost();
    const redisPort = await redisServer.getPort();
    const redisUrl = `redis://${redisHost}:${redisPort}`;

    // Configure environment before dynamically importing production Express app singletons
    process.env.NODE_ENV = 'test';
    process.env.MONGODB_URI = mongoUri;
    process.env.REDIS_URL = redisUrl;
    process.env.JWT_KEY_ID = 'lg-e2e-gw-1';
    process.env.JWT_PRIVATE_KEY = Buffer.from(gatewayKeys.privateKey).toString('base64');
    process.env.JWT_PUBLIC_KEY = Buffer.from(gatewayKeys.publicKey).toString('base64');
    process.env.CORS_ORIGINS = 'http://localhost:5173';
    process.env.AUTH_RATE_LIMIT_MAX = '100';
    process.env.RATE_LIMIT_MAX = '500';

    const controlModule = await import('../src/models/control/index.js');
    const redisModule = await import('../src/redis/client.js');
    const tenancyModule = await import('../src/tenancy/tenantConnectionManager.js');
    const sigModule = await import('../src/gateway/verifyTenantSignature.js');
    const tenantModelModule = await import('../src/models/tenant/index.js');

    setControlDbFn = controlModule.setControlDbConnection;
    setRedisClientFn = redisModule.setRedisClient;
    tenantConnectionManager = tenancyModule.tenantConnectionManager;
    signTenantRequest = sigModule.signTenantRequest;
    getTenantModels = tenantModelModule.getTenantModels;

    controlConn = mongoose.createConnection(mongoUri, { autoIndex: true });
    await controlConn.asPromise();
    setControlDbFn(controlConn);
    controlModels = controlModule.getControlModels(controlConn);

    await Promise.all([
      controlModels.Organization.init(),
      controlModels.User.init(),
      controlModels.OrganizationMembership.init(),
      controlModels.PlatformAuditLog.init(),
    ]);

    redisClient = redisModule.getRedisClient(redisUrl);
    setRedisClientFn(redisClient);
    tenantConnectionManager.setBaseClusterUri(mongoUri);

    const appModule = await import('../src/app.js');
    app = appModule.app;
    setServerShuttingDownFn = appModule.setServerShuttingDown;
  }, 60000);

  afterAll(async () => {
    if (tenantConnectionManager) await tenantConnectionManager.closeAll();
    if (setControlDbFn) setControlDbFn(null);
    if (setRedisClientFn) setRedisClientFn(null);
    if (controlConn) await controlConn.close();
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
    if (replSet) await replSet.stop();
  });

  function signOrg1(method: string, path: string, body?: unknown) {
    return signTenantRequest({
      privateKeyPem: org1Keys.privateKey,
      keyId: org1KeyId,
      method,
      path,
      body: body !== undefined ? JSON.stringify(body) : '',
    });
  }

  function signOrg2(method: string, path: string, body?: unknown) {
    return signTenantRequest({
      privateKeyPem: org2Keys.privateKey,
      keyId: org2KeyId,
      method,
      path,
      body: body !== undefined ? JSON.stringify(body) : '',
    });
  }

  it('reports healthy liveness (/health) and readiness (/ready) when MongoDB and Redis are connected without exposing secrets', async () => {
    const healthRes = await request(app).get('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers['cache-control']).toBe('no-store');
    expect(healthRes.body.status).toBe('ok');
    expect(healthRes.body.service).toBe('ledgerguard-api');
    expect(typeof healthRes.body.uptimeSeconds).toBe('number');

    const readyRes = await request(app).get('/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.headers['cache-control']).toBe('no-store');
    expect(readyRes.body.status).toBe('ready');
    expect(readyRes.body.checks.mongodb).toBe('ok');
    expect(readyRes.body.checks.redis).toBe('ok');
    expect(typeof readyRes.body.checks.latenciesMs.mongodb).toBe('number');
    expect(typeof readyRes.body.checks.latenciesMs.redis).toBe('number');
    expect(readyRes.body.tenantPool).toBeDefined();

    const serialized = JSON.stringify({ health: healthRes.body, ready: readyRes.body });
    expect(serialized).not.toMatch(/mongodb(\+srv)?:\/\//i);
    expect(serialized).not.toMatch(/rediss?:\/\//i);
    expect(serialized).not.toContain('PRIVATE KEY');
  });

  it('registers two organizations, logs in, validates /auth/me, and protects unauthenticated routes', async () => {
    // 1. Register Organization 1
    const reg1 = await request(app).post('/api/v1/auth/register-org').send({
      name: 'Orion Cloud',
      slug: 'orion-cloud',
      adminEmail: 'founder@orion.dev',
      adminPassword: 'StrongPassword123!',
      adminFullName: 'Orion Founder',
      publicKeyPem: org1Keys.publicKey,
    });
    expect(reg1.status).toBe(201);
    org1Id = reg1.body.organization.id;
    org1KeyId = reg1.body.organization.keyId;

    // 2. Register Organization 2
    const reg2 = await request(app).post('/api/v1/auth/register-org').send({
      name: 'Nova Compute',
      slug: 'nova-compute',
      adminEmail: 'ops@nova.dev',
      adminPassword: 'StrongPassword456!',
      adminFullName: 'Nova Ops',
      publicKeyPem: org2Keys.publicKey,
    });
    expect(reg2.status).toBe(201);
    org2Id = reg2.body.organization.id;
    org2KeyId = reg2.body.organization.keyId;

    // Grant Orion Founder membership in Nova Compute for org-switching verification
    const founderUser = await controlModels.User.findOne({ email: 'founder@orion.dev' });
    await controlModels.OrganizationMembership.create({
      userId: founderUser!._id,
      orgId: org2Id,
      role: 'ORG_ADMIN',
      status: 'ACTIVE',
    });

    // 3. Login as Orion Founder
    const loginRes = await request(app).post('/api/v1/auth/login').send({
      email: 'founder@orion.dev',
      password: 'StrongPassword123!',
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.accessToken).toBeDefined();
    accessToken = loginRes.body.accessToken;

    const cookies = loginRes.headers['set-cookie'] as unknown as string[];
    expect(cookies.some((c) => c.startsWith('refreshToken=') && c.includes('HttpOnly'))).toBe(true);

    // 4. Verify /auth/me & unauthenticated denial
    const unauthMe = await request(app).get('/api/v1/auth/me');
    expect(unauthMe.status).toBe(401);

    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.currentOrganization.slug).toBe('orion-cloud');
    expect(meRes.body.organizations).toHaveLength(2);
  });

  it('executes authenticated signed usage ingestion, prevents duplicate billing, and serves real analytics', async () => {
    const recordPath = '/api/v1/usage/record';

    // 1. Record immediate usage (1000 api_calls -> 1000 * 1 = 1000 minor units)
    const immediateBody = {
      resource: 'api_calls',
      units: 1000,
      idempotencyKey: 'e2e_usage_imm_001',
      settleImmediately: true,
    };
    const resImm = await request(app)
      .post(recordPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set(signOrg1('POST', recordPath, immediateBody))
      .send(immediateBody);
    expect(resImm.status).toBe(201);
    expect(resImm.body.usageRecord.billed).toBe(true);
    expect(resImm.body.transaction.status).toBe('POSTED');

    // 2. Duplicate billing prevention: exact replay returns original transaction without charging again
    const resReplay = await request(app)
      .post(recordPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set(signOrg1('POST', recordPath, immediateBody))
      .send(immediateBody);
    expect(resReplay.status).toBe(201);
    expect(resReplay.body.transaction._id).toBe(resImm.body.transaction._id);

    // Conflicting payload with identical idempotency key -> 409
    const conflictBody = { ...immediateBody, units: 2000 };
    const resConflict = await request(app)
      .post(recordPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set(signOrg1('POST', recordPath, conflictBody))
      .send(conflictBody);
    expect(resConflict.status).toBe(409);
    expect(resConflict.body.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');

    // 3. Buffered usage + aggregate settlement
    const bufBody = {
      resource: 'compute_minutes',
      units: 20, // 20 * 10 = 200 minor units
      idempotencyKey: 'e2e_usage_buf_002',
      settleImmediately: false,
    };
    const resBuf = await request(app)
      .post(recordPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set(signOrg1('POST', recordPath, bufBody))
      .send(bufBody);
    expect(resBuf.status).toBe(201);
    expect(resBuf.body.usageRecord.billed).toBe(false);

    const settlePath = '/api/v1/usage/aggregate-and-settle';
    const settleBody = { resource: 'compute_minutes', idempotencyKey: 'e2e_settle_001' };
    const resSettle = await request(app)
      .post(settlePath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set(signOrg1('POST', settlePath, settleBody))
      .send(settleBody);
    expect(resSettle.status).toBe(200);
    expect(resSettle.body.settledCount).toBe(1);
    expect(resSettle.body.totalAmountMinor).toBe(200);

    // 4. Verify analytics & historical endpoints reflect real backend totals (1000*5 + 20*10 = 5200 minor)
    const analyticsPath = '/api/v1/usage/analytics?range=30d';
    const analyticsRes = await request(app)
      .get(analyticsPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set(signOrg1('GET', analyticsPath));
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.summary.totalSpendMinor).toBe(5200);
    expect(analyticsRes.body.summary.totalTransactions).toBe(2);
    expect(analyticsRes.body.statusBreakdown.length).toBeGreaterThanOrEqual(1);

    const balPath = '/api/v1/ledger/balance';
    const balRes = await request(app)
      .get(balPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set(signOrg1('GET', balPath));
    expect(balRes.status).toBe(200);
    expect(balRes.body.balanceMinor).toBe(-5200);
  });

  it('rejects invalid RSA signatures, cross-tenant overrides, and handles transaction rollback safely', async () => {
    // 1. Invalid signature (signed with Org 2's private key while claiming Org 1's keyId)
    const balPath = '/api/v1/ledger/balance';
    const badSig = signTenantRequest({
      privateKeyPem: org2Keys.privateKey,
      keyId: org1KeyId,
      method: 'GET',
      path: balPath,
    });
    const badSigRes = await request(app)
      .get(balPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set(badSig);
    expect(badSigRes.status).toBe(401);
    expect(badSigRes.body.error.code).toBe('INVALID_SIGNATURE');

    // 2. Cross-tenant header override rejected
    const crossTenantRes = await request(app)
      .get(balPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set('x-org-id', org2Id)
      .set(signOrg1('GET', balPath));
    expect(crossTenantRes.status).toBe(403);
    expect(crossTenantRes.body.error.code).toBe('CROSS_TENANT_ACCESS_FORBIDDEN');

    // 3. Transaction rollback on failure leaves balance untouched and transitions to POSTED on retry
    const txPath = '/api/v1/ledger/transactions';
    const txBody = { type: 'charge', amountMinor: 500, currency: 'USD', resource: 'e2e_rollback' };

    const failRes = await request(app)
      .post(txPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Idempotency-Key', 'e2e_rollback_key_1')
      .set('X-Simulate-Failure', 'database_error')
      .set(signOrg1('POST', txPath, txBody))
      .send(txBody);
    expect(failRes.status).toBe(400);

    const balAfterFail = await request(app)
      .get(balPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set(signOrg1('GET', balPath));
    expect(balAfterFail.body.balanceMinor).toBe(-5200);

    const retryRes = await request(app)
      .post(txPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Idempotency-Key', 'e2e_rollback_key_1')
      .set(signOrg1('POST', txPath, txBody))
      .send(txBody);
    expect(retryRes.status).toBe(201);
    expect(retryRes.body.status).toBe('POSTED');

    const balAfterRetry = await request(app)
      .get(balPath)
      .set('Authorization', `Bearer ${accessToken}`)
      .set(signOrg1('GET', balPath));
    expect(balAfterRetry.body.balanceMinor).toBe(-5700);
  });

  it('switches organizations, revokes previous token family, and isolates switched tenant ledger', async () => {
    const oldToken = accessToken;

    const switchRes = await request(app)
      .post('/api/v1/auth/switch-org')
      .set('Authorization', `Bearer ${oldToken}`)
      .set('X-Requested-With', 'XMLHttpRequest')
      .send({ targetOrgId: org2Id });
    expect(switchRes.status).toBe(200);
    expect(switchRes.body.organization.slug).toBe('nova-compute');
    const newToken = switchRes.body.accessToken;

    // Old token must be immediately revoked
    const oldMeRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${oldToken}`);
    expect(oldMeRes.status).toBe(401);
    expect(oldMeRes.body.error.code).toBe('TOKEN_REVOKED');

    // Switched Org 2 starts with 0 balance & 0 transactions (strictly isolated from Org 1)
    const balPath = '/api/v1/ledger/balance';
    const org2BalRes = await request(app)
      .get(balPath)
      .set('Authorization', `Bearer ${newToken}`)
      .set(signOrg2('GET', balPath));
    expect(org2BalRes.status).toBe(200);
    expect(org2BalRes.body.balanceMinor).toBe(0);

    // Direct tenant DB check
    const org2Conn = mongoose.createConnection(process.env.MONGODB_URI!, { dbName: 'lg_tenant_nova-compute' });
    await org2Conn.asPromise();
    const org2Models = getTenantModels(org2Conn);
    expect(await org2Models.Transaction.countDocuments()).toBe(0);
    await org2Conn.close();
  });

  it('returns 503 degraded on /ready when Redis connectivity fails', async () => {
    const brokenRedis = new Redis({
      host: '127.0.0.1',
      port: 1,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
      connectTimeout: 200,
      lazyConnect: true,
    });
    brokenRedis.on('error', () => {});

    setRedisClientFn(brokenRedis);
    try {
      const readyRes = await request(app).get('/ready');
      expect(readyRes.status).toBe(503);
      expect(readyRes.body.status).toBe('degraded');
      expect(readyRes.body.checks.redis).toBe('unavailable');
      expect(readyRes.body.degradedReasons).toContain('redis_unavailable');

      const healthRes = await request(app).get('/health');
      expect(healthRes.status).toBe(200);
      expect(typeof healthRes.body.demoMode).toBe('boolean');
      expect(typeof healthRes.body.nodeVersion).toBe('string');

      setServerShuttingDownFn(true);
      const drainRes = await request(app).get('/ready');
      expect(drainRes.status).toBe(503);
      expect(drainRes.body.status).toBe('shutting_down');
      expect(drainRes.body.degradedReasons).toContain('server_shutting_down');
    } finally {
      setServerShuttingDownFn(false);
      setRedisClientFn(redisClient);
      brokenRedis.disconnect();
    }
  });
});
