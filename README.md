# LedgerGuard — Dynamic Multi-Tenant Zero-Knowledge Billing Engine

LedgerGuard is a multi-tenant usage metering and double-entry billing engine built with the MERN stack (MongoDB, Express, React, Node.js), TypeScript, and Redis. It enforces physical database isolation per organization, client-side zero-knowledge RSA-SHA256 request signing, atomic ACID double-entry ledger transactions, and distributed concurrency locking.

---

## 1. Project Overview

- **Multi-Tenant Physical Isolation:** Control plane data (organizations, users, memberships, platform audit logs) lives in `ledgerguard_control`, while each tenant organization operates on its own dynamically pooled MongoDB database (`lg_tenant_<slug>`).
- **Zero-Knowledge Client Request Signing:** Tenant RSA-2048 private keys are generated on the client (via Web Crypto API in the browser or CLI keygen scripts) and never leave the client. Only the public key PEM is stored by the server to verify `RSA-SHA256` request signatures (`X-Signature`, `X-Key-Id`, `X-Timestamp`, `X-Nonce`).
- **Double-Entry ACID Ledger:** Every financial operation records balanced `DEBIT` and `CREDIT` lines between the tenant `PRIMARY` account and `PLATFORM_CLEARING` using MongoDB Replica Set multi-document transactions (`bigint` minor units).
- **Idempotency & Distributed Concurrency Control:** Redis locks (`SET ... PX ... NX`) with Lua ownership-verified release and renewal watchdogs protect usage metering, ledger charges/refunds, and batch settlement retries.
- **Session Security & Real-Time Alerts:** RS256 JWT access tokens + HttpOnly refresh cookies with atomic Lua refresh token rotation, reuse tripwire detection, immediate Redis token-family revocation, and tenant-scoped Socket.IO notifications.

---

## 2. System Architecture

```text
React SPA (Vite + WebCrypto RSA-SHA256 Signing)
   │  HTTPS + Bearer RS256 JWT + X-Signature / X-Timestamp / X-Nonce + HttpOnly Cookie
   ▼
Express API Gateway (Helmet, CORS Allowlist, Rate Limiter, Request ID)
   ├──► Auth Middleware (RS256 Verify + Redis Family Revocation Check)
   ├──► Tenant Context Middleware (Membership + Role Sync + LRU Connection Pool)
   ├──► Signature Verification Middleware (RSA-SHA256 + 300s Skew + Redis Nonce)
   │
   ├──► MongoDB Control DB (`ledgerguard_control`)
   ├──► Dynamic Tenant MongoDB Pool (`lg_tenant_<slug>`, ACID Replica Set)
   ├──► Redis (Distributed Locks, Sliding-Window Rate Limits, Nonces, Refresh Families)
   └──► Socket.IO Server (Tenant-scoped rooms `tenant:<orgId>`)
```

### Monorepo Workspaces

| Workspace | Package | Responsibility |
| :--- | :--- | :--- |
| `shared/` | `@ledgerguard/shared` | Shared Zod validation schemas, TypeScript domain types, minor-unit helpers, and Socket.IO event contracts. |
| `backend/` | `@ledgerguard/backend` | Express gateway, JWT/RBAC/CSRF/RSA middleware, Mongoose control & tenant models, ledger engine, usage pricing engine, Redis Lua scripts, and Vitest integration suites. |
| `frontend/` | `@ledgerguard/frontend` | React 18 dashboard, Web Crypto RSA-2048 signing client, React Query data hooks, Recharts analytics visualizations, and Socket.IO live feed. |

---

## 3. Technology Stack

- **Runtime:** Node.js 24 LTS (`engines.node: ^24.0.0`), npm `>= 10.0.0`, TypeScript 5.6 (strict mode + `exactOptionalPropertyTypes`).
- **Backend:** Express 4, Mongoose 8, MongoDB Replica Set, ioredis 5 (with custom Lua scripts), Socket.IO 4, Zod, Helmet, CORS, bcrypt, jsonwebtoken.
- **Frontend:** React 18, Vite 5, Tailwind CSS 3, TanStack React Query 5, Recharts, Lucide React, Socket.IO Client, Browser Web Crypto API.
- **Testing:** Vitest 2, Supertest, `mongodb-memory-server` (`MongoMemoryReplSet`), `redis-memory-server`.

---

## 4. Local Setup Instructions

### Prerequisites

- **Node.js 24 LTS** and **npm >= 10**
- For **zero-config local demo mode** (`npm run dev:local`), no external MongoDB or Redis installation is required—`backend/scripts/dev-runner.ts` automatically boots an in-memory MongoDB Replica Set and in-memory Redis server along with ephemeral RS256 gateway keys.
- For **standard / production-like local setup**, you need a **MongoDB Replica Set** (local `mongod --replSet rs0` or MongoDB Atlas) and **Redis 7+**.

### Install Dependencies & Build Shared Package

```bash
npm install
npm run build --workspace=shared
```

### Quick Zero-Config Local Run

```bash
npm run build --workspace=backend
npm run dev:local
```

This starts:
- **Backend API & WebSockets:** `http://localhost:7860`
- **Frontend Vite Dev Server:** `http://localhost:5173` (proxying `/api` and `/socket.io` to `http://localhost:7860`)

### Separate Backend & Frontend Setup (With External MongoDB & Redis)

1. Copy `.env.example` to `backend/.env` and (optionally) `frontend/.env`.
2. Generate RS256 gateway keys (see Section 7) and configure `MONGODB_URI`, `REDIS_URL`, `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`, and `CORS_ORIGINS` in `backend/.env`.
3. Build `@ledgerguard/shared` and start each service in separate terminals:

```bash
# Terminal 1 — Backend
npm run build --workspace=shared
npm run dev:backend

# Terminal 2 — Frontend
npm run dev:frontend
```

---

## 5. Environment Variables

All backend environment variables are validated at startup via Zod in `backend/src/config/env.ts` (application fails fast if required configuration is missing or malformed). See `.env.example` for the full template.

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `NODE_ENV` | No | `development` | `development`, `production`, or `test`. |
| `PORT` | No | `7860` | HTTP & WebSocket server listening port. |
| `DEMO_MODE` | No | `false` | Must be `false` when `NODE_ENV=production`. |
| `LOG_LEVEL` | No | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`. |
| `MONGODB_URI` | Yes | — | Must begin with `mongodb://` or `mongodb+srv://`. Must point to a Replica Set for ACID transactions. |
| `CONTROL_DB_NAME` | No | `ledgerguard_control` | Control plane database name. |
| `MAX_TENANT_CONNECTIONS` | No | `10` | Maximum concurrent pooled tenant Mongoose connections (LRU evicted when idle). |
| `IDLE_CONNECTION_TIMEOUT_MS` | No | `300000` | Idle eviction timeout for pooled tenant connections (ms). |
| `REDIS_URL` | Yes | — | Must begin with `redis://` or `rediss://`. |
| `JWT_KEY_ID` | No | `lg-gw-1` | Active RSA key ID embedded in JWT `kid` header. |
| `JWT_PRIVATE_KEY` | Yes | — | Base64-encoded PEM RSA private key (validated as PEM in production). |
| `JWT_PUBLIC_KEY` | Yes | — | Base64-encoded PEM RSA public key (validated as PEM in production). |
| `JWT_PREVIOUS_KEY_ID` | No | — | Optional previous `kid` during key rotation. |
| `JWT_PREVIOUS_PUBLIC_KEY` | No | — | Optional Base64-encoded PEM public key for previous `kid`. |
| `JWT_ISSUER` | No | `ledgerguard-gateway` | Expected JWT `iss` claim. |
| `JWT_AUDIENCE` | No | `ledgerguard-api` | Expected JWT `aud` claim. |
| `JWT_EXPIRES_IN` | No | `900` | Access token lifetime in seconds (bounded between `60` and `86400`; defaults to `900` / 15m). |
| `CORS_ORIGINS` | Yes | — | Comma-separated exact `http(s)://` origins (no trailing slashes, wildcard `*` prohibited). |
| `COOKIE_DOMAIN` | No | — | Optional shared parent domain (e.g. `.example.com`) enabling `SameSite=Lax` cookies across subdomains; omit for `SameSite=None; Secure`. |
| `RATE_LIMIT_WINDOW_MS` | No | `60000` | General rate-limiter window (ms). |
| `RATE_LIMIT_MAX` | No | `100` | Max general requests per IP per window. |
| `AUTH_RATE_LIMIT_WINDOW_MS` | No | `900000` | Auth rate-limiter window (ms). |
| `AUTH_RATE_LIMIT_MAX` | No | `10` | Max login/register requests per IP per window. |
| `VITE_API_URL` | Frontend | *(empty)* | Backend base URL for split-origin production builds (e.g. `https://api.example.com/api/v1`). Leave unset when using Vite proxy or same-origin hosting. |
| `VITE_SOCKET_URL` | Frontend | *(empty)* | WebSocket gateway URL for split-origin production builds (e.g. `https://api.example.com`). |

---

## 6. MongoDB & Redis Configuration

### MongoDB (Replica Set Required)

LedgerGuard uses multi-document ACID transactions (`session.withTransaction(...)`) in `AuthService.registerOrg` and `LedgerService.processTransaction`. Standalone MongoDB instances without replica sets do **not** support transactions.
- **Production:** Use MongoDB Atlas (replica set enabled by default) or a self-hosted replica set (`rs.initiate()`).
- **Connection Budget:** Control DB uses `maxPoolSize: 5`; each cached tenant connection uses `maxPoolSize: 5`. With `MAX_TENANT_CONNECTIONS=10`, peak connections per backend instance are bounded at `5 * (1 + 10) = 55`.

### Redis

Redis powers:
- **Distributed Locks (`backend/src/redis/lock.ts`):** `SET key token PX ttl NX` with atomic Lua renewal (`lockRenew.lua`) and ownership-checked release (`lockRelease.lua`).
- **Anti-Replay Nonce Cache:** Single-use `X-Nonce` keys with TTL matching the clock-skew window (fail-closed `503` if Redis is unreachable).
- **Token Family Revocation & Rotation:** Atomic Lua scripts (`refreshTokenRotate.lua`, `revokeFamily.lua`) and sliding-window rate limits (`rateLimiter.lua`).
- **Production:** Use TLS (`rediss://...`) with `enableReadyCheck: true`.

---

## 7. RSA Key Generation

### 1. API Gateway RS256 Keys (JWT Signing)

Run the built-in generator to output `JWT_PRIVATE_KEY` and `JWT_PUBLIC_KEY` formatted as Base64-encoded PEM strings:

```bash
npm run keys:generate --workspace=backend
```

Copy the generated values into `backend/.env` or your production secret manager. Never commit `.env` or private keys.

### 2. Tenant Organization RSA-2048 Keys (Zero-Knowledge Request Signing)

- **Browser UI:** During organization registration, `frontend/src/utils/crypto.ts` generates a non-custodial RSA-2048 keypair using the Web Crypto API (`RSASSA-PKCS1-v1_5` + `SHA-256`) and stores the private key locally in the browser while sending only `publicKeyPem` to the server.
- **CLI / Headless Tenants:** Generate a tenant keypair with:

```bash
npm run keys:tenant --workspace=backend
```

This prints the public key (for `POST /api/v1/auth/register-org`) and writes `tenant-private-key.pem` (`0600`, Git-ignored via `*.pem`).

### Canonical Signature Format

```text
<METHOD>\n<PATH_WITH_QUERY>\n<X-TIMESTAMP>\n<X-NONCE>\n<SHA256_HEX(RAW_BODY)>
```

---

## 8. API Endpoint Documentation

### Health & Readiness

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Liveness probe returning `service`, `environment`, `demoMode`, `nodeVersion`, `uptimeSeconds`, and `timestamp`. |
| `GET` | `/ready` | Public | Readiness probe verifying Control MongoDB ping and Redis `PING` (with bounded 2s timeout, round-trip latency, `degradedReasons`, `tenantPool` utilization, and `503 shutting_down` drain signaling during `SIGTERM`/`SIGINT`; no credentials exposed). |

### Authentication (`/api/v1/auth`)

| Method | Path | Protection | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/auth/register-org` | Rate Limit + Zod | Atomically registers organization (`publicKeyPem`), admin user (bcrypt cost 12), `ORG_ADMIN` membership, and audit log. |
| `POST` | `/api/v1/auth/login` | Rate Limit + Zod | Authenticates credentials and returns RS256 access token + `HttpOnly` `refreshToken` cookie. |
| `POST` | `/api/v1/auth/refresh` | CSRF (`Origin` + `X-Requested-With`) | Atomically rotates refresh token via Lua; triggers family-wide revocation on reuse detection. |
| `POST` | `/api/v1/auth/logout` | JWT + CSRF | Immediately revokes active token family in Redis and clears refresh cookie. |
| `GET` | `/api/v1/auth/me` | JWT | Returns current user profile, current organization, and active memberships. |
| `POST` | `/api/v1/auth/switch-org` | JWT + CSRF + Zod | Verifies membership, revokes old session family, and issues token for target organization. |

### Double-Entry Ledger (`/api/v1/ledger`)

All routes require `Bearer` RS256 JWT + `tenantContext` (membership & role validation) + `verifyTenantSignature` (`X-Signature`, `X-Key-Id`, `X-Timestamp`, `X-Nonce`).

| Method | Path | Roles | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/ledger/transactions` | `PLATFORM_ADMIN`, `ORG_ADMIN`, `BILLING_USER` | Processes atomic `charge` or `refund` with `Idempotency-Key` header, payload hash validation, and balance/credit/monthly limits. |
| `GET` | `/api/v1/ledger/transactions` | All active org members | Paginated transaction history with status/type/resource filters. |
| `GET` | `/api/v1/ledger/transactions/:id` | All active org members | Fetches a single transaction and its double-entry journal lines. |
| `GET` | `/api/v1/ledger/balance` | All active org members | Returns `PRIMARY` balance, credit limit, available credit, and current month spend. |

### Usage Metering & Analytics (`/api/v1/usage`)

All routes require JWT + `tenantContext` + `verifyTenantSignature`.

| Method | Path | Roles | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/usage/record` | `PLATFORM_ADMIN`, `ORG_ADMIN`, `BILLING_USER` | Records metered usage under a Redis resource lock, computes tiered pricing, and optionally settles immediately (auto-refunds orphaned charge if usage persistence fails). |
| `POST` | `/api/v1/usage/batch` | `PLATFORM_ADMIN`, `ORG_ADMIN`, `BILLING_USER` | Processes multiple usage records sequentially. |
| `POST` | `/api/v1/usage/aggregate-and-settle` | `PLATFORM_ADMIN`, `ORG_ADMIN` | Aggregates unbilled usage into a single deterministic idempotent ledger charge. |
| `GET` | `/api/v1/usage/analytics` | All active org members | Returns KPI summary (including exact server-aggregated `unbilledCount` and `unbilledAmountMinor`), spend trends (`7d`, `30d`, `12m`), resource breakdown, and status breakdown. |
| `GET` | `/api/v1/usage/records` | All active org members | Paginated usage record query. |
| `GET` | `/api/v1/usage/pricing-plans` | All active org members | Active graduated pricing tiers per resource. |
| `GET` | `/api/v1/usage/audit-logs` | All active org members | Paginated tenant-scoped audit trail. |

---

## 9. Testing Commands

```bash
# TypeScript type-checking across shared, backend, and frontend
npm run typecheck

# Run full automated test suite (Backend Vitest suites + Frontend Node tests)
npm test

# Run specific backend integration and unit test suites
npm test --workspace=backend -- tests/e2eWorkflow.integration.test.ts
npm test --workspace=backend -- tests/reliabilityAndSecurity.integration.test.ts
npm test --workspace=backend -- tests/securityRegression.unit.test.ts
npm test --workspace=backend -- tests/usage.integration.test.ts
npm test --workspace=backend -- tests/ledger.integration.test.ts

# Run frontend unit tests
npm test --workspace=frontend

# Build all workspaces (shared, backend, frontend)
npm run build
```

---

## 10. Production Deployment Instructions

1. **Build Artifacts:**
   ```bash
   npm ci
   npm run build
   ```
   This compiles `shared/dist`, `backend/dist` (including copied Lua scripts in `backend/dist/redis/lua`), and static assets in `frontend/dist`.

2. **Backend Environment:**
   - Set `NODE_ENV=production` and `DEMO_MODE=false`.
   - Provide replica-set `MONGODB_URI` (`mongodb+srv://...`) and TLS `REDIS_URL` (`rediss://...`).
   - Provide Base64-encoded RSA-2048 PEM keys (`JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`) via your secret manager.
   - Set `CORS_ORIGINS` to exact `https://` frontend origins (no wildcards, no trailing slashes).
   - If frontend and API share an eTLD+1 (e.g., `app.example.com` and `api.example.com`), set `COOKIE_DOMAIN=.example.com` for `SameSite=Lax` cookie delivery; otherwise leave `COOKIE_DOMAIN` unset for `SameSite=None; Secure` (cross-origin HTTPS required).
   - Start the backend server:
     ```bash
     npm run start --workspace=backend
     ```
   - Configure your platform health check on `GET /ready` (or `/health` for basic process liveness).

### Production Security Checklist

Before exposing LedgerGuard to production traffic, verify all items below:
- [ ] `NODE_ENV=production` and `DEMO_MODE=false` (`envSchema` rejects `DEMO_MODE=true` or non-PEM keys at startup).
- [ ] `MONGODB_URI` points to a MongoDB Replica Set (required for ACID double-entry transactions) and `MAX_TENANT_CONNECTIONS` fits your cluster connection budget (`5 * (1 + MAX_TENANT_CONNECTIONS)` per instance).
- [ ] `REDIS_URL` uses TLS (`rediss://...`) for distributed locks, nonce replay protection, rate limiting, and session family revocation.
- [ ] Gateway RS256 keys (`JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`) are injected via secret manager and rotated safely using `JWT_PREVIOUS_KEY_ID` / `JWT_PREVIOUS_PUBLIC_KEY`.
- [ ] `CORS_ORIGINS` lists only exact `https://` frontend origins (no wildcards or trailing slashes).
- [ ] HTTPS TLS termination is active in front of both Express and Socket.IO (`app.set('trust proxy', 1)` enables `Secure` refresh cookies behind reverse proxies).
- [ ] Health monitoring polls `GET /ready` (non-cached `Cache-Control: no-store`, returns `200 ready` or `503 degraded` without leaking infrastructure URIs or secrets).

3. **Frontend Static Build:**
   - If the frontend is hosted on a different origin from the backend API, set `VITE_API_URL` (e.g., `https://api.example.com/api/v1`) and `VITE_SOCKET_URL` (e.g., `https://api.example.com`) at build time before running `npm run build --workspace=frontend`.
   - `frontend/src/api/apiClient.ts` enforces request timeouts (`15s` standard / `5s` readiness & refresh), single-flight cookie refresh on `401`, and smart query retry suppression (`frontend/src/utils/format.ts`) on client/auth/network failures.
   - Serve the generated `frontend/dist` directory via a CDN or static web server configured with SPA fallback to `index.html`.

---

## 11. Troubleshooting Guide

- **`CRITICAL: Environment validation failed` on startup:** Verify all required variables in `backend/.env` match `envSchema` (`MONGODB_URI` starts with `mongodb://`/`mongodb+srv://`, `REDIS_URL` starts with `redis://`/`rediss://`, `JWT_PRIVATE_KEY` and `JWT_PUBLIC_KEY` are valid Base64-encoded PEM keys, `DEMO_MODE=false` in production, and `CORS_ORIGINS` has no `*` or trailing slash).
- **`Transaction numbers are only allowed on a replica set member`:** Your MongoDB server is running in standalone mode. LedgerGuard requires a MongoDB Replica Set (Atlas or `mongod --replSet rs0`), or use `npm run dev:local` which starts `MongoMemoryReplSet` automatically.
- **`401 TIMESTAMP_EXPIRED` or `INVALID_SIGNATURE`:** Ensure client/server system clocks are within 300 seconds (NTP synced) and that any reverse proxy forwards the exact URL path without stripping query strings.
- **`401 REPLAY_ATTACK_DETECTED`:** Each signed request requires a fresh unique `X-Nonce` header (8–128 characters).
- **`409 CONCURRENT_METERING_IN_PROGRESS` / `TRANSACTION_IN_FLIGHT`:** A concurrent operation for the same tenant resource or idempotency key holds the Redis lock; retry with exponential backoff using the same `Idempotency-Key`.
- **`503 AUTH_SERVICE_UNAVAILABLE` / `/ready` returns `degraded`:** Redis or MongoDB Control DB is unreachable. LedgerGuard intentionally fails closed on security checks when Redis is down.
