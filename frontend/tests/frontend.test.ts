import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatCurrency, formatDateTime } from '../src/utils/format.ts';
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
        checks: { mongodb: 'ok', redis: 'unavailable' },
      },
      false
    );
    assert.equal(degraded.status, 'degraded');
    assert.equal(degraded.checks.redis, 'unavailable');

    const unreachable = normalizeReadinessPayload(null, false);
    assert.equal(unreachable.status, 'unreachable');
  });
});
