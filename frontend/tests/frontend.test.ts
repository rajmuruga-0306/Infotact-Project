import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCurrency,
  formatDateTime,
  formatApiError,
  sanitizeTenantSlug,
  validateRegistrationInputs,
  validateUsageUnits,
  shouldRetryApiError,
  isSessionRejectedError,
  resolveApiEndpointUrl,
} from '../src/utils/format.ts';
import { normalizeReadinessPayload } from '../src/utils/health.ts';

describe('Frontend Formatting & Currency Helpers', () => {
  it('formats positive and negative minor currency units accurately', () => {
    assert.equal(formatCurrency(0), '$0.00');
    assert.equal(formatCurrency(12550), '$125.50');
    assert.equal(formatCurrency(-5000), '-$50.00');
    assert.equal(formatCurrency('999'), '$9.99');
  });

  it('handles null, undefined, and non-numeric values safely without NaN', () => {
    assert.equal(formatCurrency(null), '$0.00');
    assert.equal(formatCurrency(undefined), '$0.00');
    assert.equal(formatCurrency('not-a-number'), '$0.00');
  });

  it('formats valid ISO timestamps and passes invalid strings safely', () => {
    const formatted = formatDateTime('2026-12-03T10:15:30.000Z');
    assert.equal(typeof formatted, 'string');
    assert.ok(formatted.length > 0);
    assert.equal(formatDateTime('invalid-date'), 'invalid-date');
  });
});

describe('API Error Formatting & Client Validation Helpers', () => {
  it('translates known API error codes into friendly messages with request reference', () => {
    const msg = formatApiError({
      code: 'INSUFFICIENT_FUNDS',
      message: 'Raw DB message',
      requestId: 'req_1234567890',
    });
    assert.match(msg, /insufficient/i);
    assert.match(msg, /\(Ref: req_1234\)/);

    const networkMsg = formatApiError({ code: 'NETWORK_UNREACHABLE', message: 'fetch failed' });
    assert.match(networkMsg, /Unable to reach the LedgerGuard backend API/);

    assert.equal(formatApiError(null, 'Custom fallback'), 'Custom fallback');
  });

  it('sanitizes tenant slugs and validates registration & usage inputs', () => {
    assert.equal(sanitizeTenantSlug('  Acme Financial Cloud!! '), 'acme-financial-cloud');
    assert.equal(
      validateRegistrationInputs({
        name: 'A',
        slug: 'acme',
        adminFullName: 'Alice',
        adminEmail: 'alice@acme.com',
        adminPassword: 'Password1234!',
      }),
      'Organization name must be at least 2 characters.'
    );
    assert.equal(
      validateRegistrationInputs({
        name: 'Acme Corp',
        slug: 'acme-corp',
        adminFullName: 'Alice',
        adminEmail: 'alice@acme.com',
        adminPassword: 'Password1234!',
      }),
      null
    );

    assert.match(validateUsageUnits(0) || '', /greater than zero/);
    assert.match(validateUsageUnits(2_000_000_000) || '', /cannot exceed/);
    assert.equal(validateUsageUnits(2500), null);
  });

  it('prevents redundant retries on client/auth/network errors and detects terminal session rejection', () => {
    // Non-retryable client & network errors
    assert.equal(shouldRetryApiError(0, { status: 401, code: 'UNAUTHORIZED' }), false);
    assert.equal(shouldRetryApiError(0, { status: 403, code: 'FORBIDDEN' }), false);
    assert.equal(shouldRetryApiError(0, { status: 400, code: 'VALIDATION_ERROR' }), false);
    assert.equal(shouldRetryApiError(0, { status: 408, code: 'REQUEST_TIMEOUT' }), false);
    assert.equal(shouldRetryApiError(0, { status: 0, code: 'NETWORK_UNREACHABLE' }), false);

    // Transient 5xx gets 1 retry max
    assert.equal(shouldRetryApiError(0, { status: 503, code: 'SERVICE_UNAVAILABLE' }), true);
    assert.equal(shouldRetryApiError(1, { status: 503, code: 'SERVICE_UNAVAILABLE' }), false);

    // Session rejection classification
    assert.equal(isSessionRejectedError({ status: 401, code: 'UNAUTHORIZED' }), true);
    assert.equal(isSessionRejectedError({ status: 403, code: 'FORBIDDEN' }), true);
    assert.equal(isSessionRejectedError({ status: 0, code: 'TOKEN_REVOKED' }), true);
    assert.equal(isSessionRejectedError({ status: 0, code: 'NETWORK_UNREACHABLE' }), false);
    assert.equal(isSessionRejectedError({ status: 503, code: 'AUTH_SERVICE_UNAVAILABLE' }), false);

    // Friendly messages for timeout & revoked sessions
    assert.match(formatApiError({ code: 'REQUEST_TIMEOUT', message: 'timeout' }), /timed out/i);
    assert.match(formatApiError({ code: 'SESSION_REVOKED', message: 'revoked' }), /revoked/i);
  });

  it('normalizes API endpoint URLs consistently across proxy and split-origin builds', () => {
    assert.equal(resolveApiEndpointUrl('/api/v1/ledger/balance', undefined), '/api/v1/ledger/balance');
    assert.equal(resolveApiEndpointUrl('/api/v1/ledger/balance', '   '), '/api/v1/ledger/balance');
    assert.equal(
      resolveApiEndpointUrl('/api/v1/usage/analytics?range=30d', 'https://api.example.com/api/v1/'),
      'https://api.example.com/api/v1/usage/analytics?range=30d'
    );
    assert.equal(
      resolveApiEndpointUrl('/ready', 'http://localhost:7860/api/v1'),
      'http://localhost:7860/ready'
    );
  });
});

describe('System Health & Readiness Normalization', () => {
  it('parses ready payload cleanly with latencies and tenant pool stats', () => {
    const res = normalizeReadinessPayload(
      {
        status: 'ready',
        service: 'ledgerguard-api',
        checks: { mongodb: 'ok', redis: 'ok', latenciesMs: { mongodb: 4, redis: 2 } },
        tenantPool: { activeConnections: 1, maxConnections: 10, busyConnections: 0 },
        timestamp: '2026-12-05T15:00:00.000Z',
      },
      true
    );

    assert.equal(res.status, 'ready');
    assert.equal(res.checks.mongodb, 'ok');
    assert.equal(res.checks.redis, 'ok');
    assert.equal(res.checks.latenciesMs?.mongodb, 4);
    assert.equal(res.tenantPool?.maxConnections, 10);
  });

  it('marks 503 degraded payloads and non-object payloads safely', () => {
    const degraded = normalizeReadinessPayload(
      {
        status: 'degraded',
        degradedReasons: ['redis_unavailable'],
        checks: { mongodb: 'ok', redis: 'unavailable' },
      },
      false
    );
    assert.equal(degraded.status, 'degraded');
    assert.equal(degraded.checks.redis, 'unavailable');
    assert.deepEqual(degraded.degradedReasons, ['redis_unavailable']);

    const draining = normalizeReadinessPayload(
      {
        status: 'shutting_down',
        degradedReasons: ['server_shutting_down'],
        checks: { mongodb: 'ok', redis: 'ok' },
      },
      false
    );
    assert.equal(draining.status, 'shutting_down');
    assert.deepEqual(draining.degradedReasons, ['server_shutting_down']);

    const unreachable = normalizeReadinessPayload(null, false);
    assert.equal(unreachable.status, 'unreachable');
  });
});
