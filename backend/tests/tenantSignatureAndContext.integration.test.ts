import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { Express, Request, Response } from 'express';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { RedisMemoryServer } from 'redis-memory-server';
import mongoose, { Connection } from 'mongoose';
import { Redis } from 'ioredis';
import { generateKeyPairSync } from 'node:crypto';
import { getControlModels, ControlModels, setControlDbConnection } from '../src/models/control/index.js';
import { getRedisClient, setRedisClient } from '../src/redis/client.js';
import {
  TenantConnectionManager,
  createTenantContextMiddleware,
} from '../src/tenancy/index.js';
import {
  createVerifyTenantSignatureMiddleware,
  signTenantRequest,
} from '../src/gateway/verifyTenantSignature.js';

describe('Tenant Request Signing & Multi-Tenant Isolation Integration Tests', () => {
  let mongoServer: MongoMemoryServer;
  let redisServer: RedisMemoryServer;
  let controlConn: Connection;
  let redisClient: Redis;
  let controlModels: ControlModels;
  let connectionManager: TenantConnectionManager;
  let app: Express;

  // Generate tenant 1 RSA keypair
  const tenant1Keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  // Generate tenant 2 RSA keypair
  const tenant2Keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  let tenant1OrgId: string;
  let tenant2OrgId: string;
  let testUserId1: string;
  let testUserId2: string;
  let suspendedOrgId: string;
  let suspendedUserId: string;
  let externalUserId: string;

  beforeAll(async () => {
    // 1. In-memory Mongo and Redis
    mongoServer = await MongoMemoryServer.create();
    const mongoUri = mongoServer.getUri();
    controlConn = mongoose.createConnection(mongoUri, { autoIndex: true });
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

    // 2. Create Tenant 1 and Tenant 2 Organizations in control DB
    const org1 = await controlModels.Organization.create({
      name: 'Acme Corp',
      slug: 'acme-corp',
      dbName: 'lg_tenant_acme_corp',
      publicKeyPem: tenant1Keys.publicKey,
      keyId: 'key_acme_1',
      status: 'ACTIVE',
    });
    tenant1OrgId = org1._id.toString();

    const org2 = await controlModels.Organization.create({
      name: 'Beta Labs',
      slug: 'beta-labs',
      dbName: 'lg_tenant_beta_labs',
      publicKeyPem: tenant2Keys.publicKey,
      keyId: 'key_beta_1',
      status: 'ACTIVE',
    });
    tenant2OrgId = org2._id.toString();

    // Create Suspended Organization
    const suspendedOrg = await controlModels.Organization.create({
      name: 'Suspended Corp',
      slug: 'suspended-corp',
      dbName: 'lg_tenant_suspended_corp',
      publicKeyPem: tenant1Keys.publicKey,
      keyId: 'key_susp_1',
      status: 'SUSPENDED',
    });
    suspendedOrgId = suspendedOrg._id.toString();

    // Create Users and Memberships
    const user1 = await controlModels.User.create({
      email: 'admin@acme-corp.com',
      passwordHash: 'hashed_pw',
      fullName: 'Acme Admin',
    });
    testUserId1 = user1._id.toString();

    await controlModels.OrganizationMembership.create({
      userId: user1._id,
      orgId: org1._id,
      role: 'ORG_ADMIN',
      status: 'ACTIVE',
    });

    const user2 = await controlModels.User.create({
      email: 'admin@beta-labs.com',
      passwordHash: 'hashed_pw',
      fullName: 'Beta Admin',
    });
    testUserId2 = user2._id.toString();

    await controlModels.OrganizationMembership.create({
      userId: user2._id,
      orgId: org2._id,
      role: 'ORG_ADMIN',
      status: 'ACTIVE',
    });

    // User belonging only to Beta Labs (external to Acme)
    const externalUser = await controlModels.User.create({
      email: 'external@beta-labs.com',
      passwordHash: 'hashed_pw',
      fullName: 'Beta External User',
    });
    externalUserId = externalUser._id.toString();

    await controlModels.OrganizationMembership.create({
      userId: externalUser._id,
      orgId: org2._id,
      role: 'ORG_ADMIN',
      status: 'ACTIVE',
    });

    // User with suspended membership in Acme
    const suspendedUser = await controlModels.User.create({
      email: 'suspended@acme-corp.com',
      passwordHash: 'hashed_pw',
      fullName: 'Suspended User',
    });
    suspendedUserId = suspendedUser._id.toString();

    await controlModels.OrganizationMembership.create({
      userId: suspendedUser._id,
      orgId: org1._id,
      role: 'ORG_ADMIN',
      status: 'SUSPENDED',
    });

    // 3. Setup Tenant Connection Manager
    connectionManager = new TenantConnectionManager({
      maxConnections: 5,
      idleTimeoutMs: 60000,
      baseClusterUri: mongoUri,
    });

    const tenantContextMiddleware = createTenantContextMiddleware({
      connectionManager,
      controlDbConn: controlConn,
    });

    const verifySignatureMiddleware = createVerifyTenantSignatureMiddleware({
      redisClient,
      maxClockSkewMs: 300000, // 5 minutes
    });

    // 4. Test Express App
    app = express();
    app.use(
      express.json({
        verify: (req: Request, _res: Response, buf: Buffer) => {
          req.rawBody = buf;
        },
      })
    );

    // Simulated auth injects active orgId from test header
    app.use((req: Request, _res: Response, next) => {
      const authOrgId = req.headers['x-test-org-id'] as string;
      const customUserId = req.headers['x-test-user-id'] as string;
      const customRole = req.headers['x-test-role'] as any;
      if (authOrgId) {
        req.auth = {
          userId: customUserId || (authOrgId === tenant1OrgId ? testUserId1 : testUserId2),
          orgId: authOrgId,
          role: customRole || 'ORG_ADMIN',
          email: 'test@tenant.com',
          familyId: 'fam_1',
        };
      }
      next();
    });

    // Protected Tenant Route: requires tenantContext + verifyTenantSignature
    app.post(
      '/api/v1/tenant/action',
      tenantContextMiddleware,
      verifySignatureMiddleware,
      async (req: Request, res: Response) => {
        const models = req.tenant!.models;
        const body = req.body;

        // Perform a tenant-isolated database write
        const record = await models.UsageRecord.create({
          resource: body.resource || 'api_test',
          units: body.units || 1,
          costMinor: body.costMinor || 100,
        });

        res.status(200).json({
          status: 'ok',
          orgSlug: req.tenant!.org.slug,
          dbName: req.tenant!.dbConn.name,
          recordId: record._id.toString(),
        });
      }
    );
  }, 60000);

  afterAll(async () => {
    setControlDbConnection(null);
    setRedisClient(null);
    await connectionManager.closeAll();
    await controlConn.close();
    await mongoServer.stop();
    await redisClient.quit();
    await redisServer.stop();
  });

  describe('1. Cryptographic Tenant Request Signing', () => {
    it('verifies valid RSA-SHA256 signature and executes tenant operation', async () => {
      const payload = { resource: 'compute_units', units: 5, costMinor: 500 };
      const path = '/api/v1/tenant/action';

      const sigHeaders = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
      });

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sigHeaders)
        .send(payload);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.orgSlug).toBe('acme-corp');
      expect(res.body.dbName).toBe('lg_tenant_acme_corp');
    });

    it('rejects tampered request payload with 401 INVALID_SIGNATURE', async () => {
      const payload = { resource: 'compute_units', units: 5, costMinor: 500 };
      const path = '/api/v1/tenant/action';

      // Sign legitimate payload
      const sigHeaders = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
      });

      // Attacker tampers with body (e.g. units 5 -> 500)
      const tamperedPayload = { ...payload, units: 500 };

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sigHeaders)
        .send(tamperedPayload);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    });

    it('blocks replay attack when identical nonce is reused within active window', async () => {
      const payload = { resource: 'api_calls', units: 1, costMinor: 10 };
      const path = '/api/v1/tenant/action';

      const sigHeaders = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
        nonce: 'replayed_nonce_12345',
      });

      // First request: valid
      const res1 = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sigHeaders)
        .send(payload);
      expect(res1.status).toBe(200);

      // Second replayed request: blocked by Redis nonce deduplication
      const res2 = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sigHeaders)
        .send(payload);

      expect(res2.status).toBe(401);
      expect(res2.body.error.code).toBe('REPLAY_ATTACK_DETECTED');
    });

    it('rejects request with expired or skewed timestamp (> 300s)', async () => {
      const payload = { resource: 'api_calls', units: 1, costMinor: 10 };
      const path = '/api/v1/tenant/action';

      // Timestamp from 10 minutes ago
      const staleTimestamp = Date.now() - 600000;

      const sigHeaders = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
        timestamp: staleTimestamp,
      });

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sigHeaders)
        .send(payload);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('TIMESTAMP_EXPIRED');
    });

    it('rejects unknown keyId that does not match tenant organization keyId', async () => {
      const payload = { resource: 'api_calls', units: 1, costMinor: 10 };
      const path = '/api/v1/tenant/action';

      const sigHeaders = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'wrong_unregistered_key',
        method: 'POST',
        path,
        body: payload,
      });

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sigHeaders)
        .send(payload);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNKNOWN_KEY_ID');
    });

    it('rejects request signed by tenant2 key when requesting tenant1 organization', async () => {
      const payload = { resource: 'api_calls', units: 1, costMinor: 10 };
      const path = '/api/v1/tenant/action';

      // Tenant 2 signs with tenant 2 private key, but sets tenant1's keyId
      const sigHeaders = signTenantRequest({
        privateKeyPem: tenant2Keys.privateKey, // Wrong key!
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
      });

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sigHeaders)
        .send(payload);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    });

    it('rejects request with missing signature headers with 401 MISSING_SIGNATURE_HEADERS', async () => {
      const payload = { resource: 'api_calls', units: 1, costMinor: 10 };
      const path = '/api/v1/tenant/action';

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .send(payload);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('MISSING_SIGNATURE_HEADERS');
    });

    it('rejects malformed non-base64 signature with 401 INVALID_SIGNATURE', async () => {
      const payload = { resource: 'api_calls', units: 1, costMinor: 10 };
      const path = '/api/v1/tenant/action';

      const sigHeaders = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
      });

      sigHeaders['X-Signature'] = '***NOT_BASE_64***!!!@@@';

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sigHeaders)
        .send(payload);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    });

    it('rejects malformed timestamp format with 401 INVALID_TIMESTAMP', async () => {
      const payload = { resource: 'api_calls', units: 1, costMinor: 10 };
      const path = '/api/v1/tenant/action';

      const sigHeaders = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
      });

      sigHeaders['X-Timestamp'] = 'not-a-timestamp';

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sigHeaders)
        .send(payload);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_TIMESTAMP');
    });

    it('rejects invalid nonce with 401 INVALID_NONCE', async () => {
      const payload = { resource: 'api_calls', units: 1, costMinor: 10 };
      const path = '/api/v1/tenant/action';

      const sigHeaders = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
      });

      sigHeaders['X-Nonce'] = 'abc'; // too short (< 8 chars)

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sigHeaders)
        .send(payload);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_NONCE');
    });

    it('rejects request when tenant keyStatus is ROTATED with 401 KEY_NOT_ACTIVE', async () => {
      const inactiveKeyOrg = await controlModels.Organization.create({
        name: 'Inactive Key Org',
        slug: 'inactive-key-org',
        dbName: 'lg_tenant_inactive_key',
        publicKeyPem: tenant1Keys.publicKey,
        keyId: 'key_rotated_1',
        keyStatus: 'ROTATED',
        status: 'ACTIVE',
      });
      const inactiveOrgId = inactiveKeyOrg._id.toString();

      await controlModels.OrganizationMembership.create({
        userId: testUserId1,
        orgId: inactiveKeyOrg._id,
        role: 'ORG_ADMIN',
        status: 'ACTIVE',
      });

      const payload = { resource: 'api_calls', units: 1, costMinor: 10 };
      const path = '/api/v1/tenant/action';

      const sigHeaders = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_rotated_1',
        method: 'POST',
        path,
        body: payload,
      });

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', inactiveOrgId)
        .set('x-test-user-id', testUserId1)
        .set(sigHeaders)
        .send(payload);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('KEY_NOT_ACTIVE');
    });
  });

  describe('2. Multi-Tenant Database Isolation', () => {
    it('strictly isolates tenant data across discrete database connections', async () => {
      const path = '/api/v1/tenant/action';

      // 1. Tenant 1 writes record
      const payload1 = { resource: 'acme_private_data', units: 10, costMinor: 1000 };
      const sig1 = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload1,
      });

      const res1 = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set(sig1)
        .send(payload1);

      expect(res1.status).toBe(200);
      expect(res1.body.dbName).toBe('lg_tenant_acme_corp');

      // 2. Tenant 2 writes record
      const payload2 = { resource: 'beta_private_data', units: 20, costMinor: 2000 };
      const sig2 = signTenantRequest({
        privateKeyPem: tenant2Keys.privateKey,
        keyId: 'key_beta_1',
        method: 'POST',
        path,
        body: payload2,
      });

      const res2 = await request(app)
        .post(path)
        .set('x-test-org-id', tenant2OrgId)
        .set(sig2)
        .send(payload2);

      expect(res2.status).toBe(200);
      expect(res2.body.dbName).toBe('lg_tenant_beta_labs');

      // 3. Verify physical database isolation directly via connectionManager
      const acmeConn = await connectionManager.acquireConnection({
        _id: tenant1OrgId,
        dbName: 'lg_tenant_acme_corp',
      });
      const betaConn = await connectionManager.acquireConnection({
        _id: tenant2OrgId,
        dbName: 'lg_tenant_beta_labs',
      });

      // Acme database should have acme_private_data, but NEVER beta_private_data
      const acmeRecords = await acmeConn.models.UsageRecord.find();
      expect(acmeRecords.some((r) => r.resource === 'acme_private_data')).toBe(true);
      expect(acmeRecords.some((r) => r.resource === 'beta_private_data')).toBe(false);

      // Beta database should have beta_private_data, but NEVER acme_private_data
      const betaRecords = await betaConn.models.UsageRecord.find();
      expect(betaRecords.some((r) => r.resource === 'beta_private_data')).toBe(true);
      expect(betaRecords.some((r) => r.resource === 'acme_private_data')).toBe(false);

      connectionManager.releaseConnection(tenant1OrgId);
      connectionManager.releaseConnection(tenant2OrgId);
    });
  });

  describe('3. Tenant Authorization & Organization-Level Access Control', () => {
    it('rejects unauthenticated request missing auth context with 401 UNAUTHORIZED', async () => {
      const path = '/api/v1/tenant/action';
      const payload = { resource: 'unauth_test', units: 1, costMinor: 10 };

      // Request sent without x-test-org-id (unauthenticated)
      const res = await request(app)
        .post(path)
        .send(payload);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('rejects cross-tenant request when user does not have membership in target org with 403 CROSS_TENANT_ACCESS_FORBIDDEN', async () => {
      const path = '/api/v1/tenant/action';
      const payload = { resource: 'cross_tenant_test', units: 1, costMinor: 10 };

      const sig = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
      });

      // User belongs to Beta Labs (externalUserId), attempting to access Acme Corp (tenant1OrgId)
      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set('x-test-user-id', externalUserId)
        .set(sig)
        .send(payload);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CROSS_TENANT_ACCESS_FORBIDDEN');
    });

    it('rejects cross-tenant header spoofing when x-org-id conflicts with token org with 403 CROSS_TENANT_ACCESS_FORBIDDEN', async () => {
      const path = '/api/v1/tenant/action';
      const payload = { resource: 'spoof_test', units: 1, costMinor: 10 };

      const sig = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
      });

      // Authenticated for Acme Corp, but spoofing x-org-id for Beta Labs
      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set('x-org-id', tenant2OrgId)
        .set(sig)
        .send(payload);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CROSS_TENANT_ACCESS_FORBIDDEN');
    });

    it('rejects request when target organization is SUSPENDED with 403 TENANT_SUSPENDED', async () => {
      const path = '/api/v1/tenant/action';
      const payload = { resource: 'suspended_org_test', units: 1, costMinor: 10 };

      const sig = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_susp_1',
        method: 'POST',
        path,
        body: payload,
      });

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', suspendedOrgId)
        .set(sig)
        .send(payload);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('TENANT_SUSPENDED');
    });

    it('rejects request when user membership in organization is SUSPENDED with 403 MEMBERSHIP_SUSPENDED', async () => {
      const path = '/api/v1/tenant/action';
      const payload = { resource: 'suspended_user_test', units: 1, costMinor: 10 };

      const sig = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
      });

      // User has SUSPENDED membership status in Acme Corp
      const res = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set('x-test-user-id', suspendedUserId)
        .set(sig)
        .send(payload);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('MEMBERSHIP_SUSPENDED');
    });

    it('rejects request with invalid organization ID format with 400 INVALID_ORG_ID', async () => {
      const path = '/api/v1/tenant/action';
      const payload = { resource: 'invalid_id_test', units: 1, costMinor: 10 };

      const res = await request(app)
        .post(path)
        .set('x-test-org-id', 'invalid-non-object-id')
        .send(payload);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_ORG_ID');
    });

    it('rejects non-ObjectId userId context, x-organization-id spoofing, and deactivated users', async () => {
      const path = '/api/v1/tenant/action';
      const payload = { resource: 'hardened_ctx', units: 1, costMinor: 10 };

      // 1. Forged non-ObjectId userId cannot bypass OrganizationMembership verification
      const forgedUserRes = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set('x-test-user-id', 'forged-user-bypass')
        .send(payload);
      expect(forgedUserRes.status).toBe(401);
      expect(forgedUserRes.body.error.code).toBe('INVALID_USER_CONTEXT');

      // 2. Spoofing x-organization-id rejected cleanly with 403 CROSS_TENANT_ACCESS_FORBIDDEN
      const sig = signTenantRequest({
        privateKeyPem: tenant1Keys.privateKey,
        keyId: 'key_acme_1',
        method: 'POST',
        path,
        body: payload,
      });
      const orgIdHeaderSpoofRes = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set('x-test-user-id', testUserId1)
        .set('x-organization-id', tenant2OrgId)
        .set(sig)
        .send(payload);
      expect(orgIdHeaderSpoofRes.status).toBe(403);
      expect(orgIdHeaderSpoofRes.body.error.code).toBe('CROSS_TENANT_ACCESS_FORBIDDEN');

      // 3. Deactivated user rejected cleanly with 403 USER_INACTIVE
      const inactiveUser = await controlModels.User.create({
        email: 'deactivated@acme.com',
        passwordHash: '$2b$12$dummy',
        fullName: 'Deactivated User',
        isActive: false,
      });
      await controlModels.OrganizationMembership.create({
        userId: inactiveUser._id,
        orgId: tenant1OrgId,
        role: 'ORG_ADMIN',
        status: 'ACTIVE',
      });

      const inactiveRes = await request(app)
        .post(path)
        .set('x-test-org-id', tenant1OrgId)
        .set('x-test-user-id', inactiveUser._id.toString())
        .send(payload);
      expect(inactiveRes.status).toBe(403);
      expect(inactiveRes.body.error.code).toBe('USER_INACTIVE');
    });
  });
});
