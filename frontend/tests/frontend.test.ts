import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatCurrency, formatDateTime } from '../src/utils/format.ts';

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
