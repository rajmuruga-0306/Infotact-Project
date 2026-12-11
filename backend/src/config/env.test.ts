import { describe, it, expect } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { validateEnv } from './env.js';

describe('Environment Configuration Validation', () => {
  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const validProductionEnv = {
    NODE_ENV: 'production',
    PORT: '7860',
    DEMO_MODE: 'false',
    MONGODB_URI: 'mongodb+srv://admin:pass@cluster0.example.net/?retryWrites=true&w=majority',
    REDIS_URL: 'rediss://default:token@host.upstash.io:6379',
    JWT_PRIVATE_KEY: Buffer.from(keys.privateKey).toString('base64'),
    JWT_PUBLIC_KEY: Buffer.from(keys.publicKey).toString('base64'),
    CORS_ORIGINS: 'https://ledgerguard.vercel.app,https://admin.ledgerguard.vercel.app',
  };

  it('successfully validates complete production environment configuration', () => {
    const config = validateEnv(validProductionEnv);
    expect(config.NODE_ENV).toBe('production');
    expect(config.PORT).toBe(7860);
    expect(config.DEMO_MODE).toBe(false);
    expect(config.CORS_ORIGINS).toEqual([
      'https://ledgerguard.vercel.app',
      'https://admin.ledgerguard.vercel.app',
    ]);
  });

  it('rejects CORS wildcard in configuration', () => {
    const invalidEnv = {
      ...validProductionEnv,
      CORS_ORIGINS: '*',
    };
    expect(() => validateEnv(invalidEnv)).toThrow(/CORS wildcard \(\*\) is strictly prohibited/);
  });

  it('rejects malformed CORS origin or trailing slash', () => {
    expect(() =>
      validateEnv({
        ...validProductionEnv,
        CORS_ORIGINS: 'https://ledgerguard.vercel.app/',
      })
    ).toThrow(/CORS_ORIGINS entries must be valid/);
  });

  it('rejects missing or invalid MONGODB_URI in production', () => {
    expect(() =>
      validateEnv({
        ...validProductionEnv,
        MONGODB_URI: '',
      })
    ).toThrow(/MONGODB_URI is required/);

    expect(() =>
      validateEnv({
        ...validProductionEnv,
        MONGODB_URI: 'postgres://localhost:5432/db',
      })
    ).toThrow(/MONGODB_URI must start with mongodb/);
  });

  it('rejects invalid REDIS_URL scheme', () => {
    expect(() =>
      validateEnv({
        ...validProductionEnv,
        REDIS_URL: 'http://localhost:6379',
      })
    ).toThrow(/REDIS_URL must start with redis/);
  });

  it('rejects missing or invalid JWT PEM keys in production', () => {
    expect(() =>
      validateEnv({
        ...validProductionEnv,
        JWT_PRIVATE_KEY: '',
      })
    ).toThrow(/JWT_PRIVATE_KEY/);

    expect(() =>
      validateEnv({
        ...validProductionEnv,
        JWT_PRIVATE_KEY: 'bm90LWEtcGVtLWtleQ==',
      })
    ).toThrow(/Base64-encoded PEM RSA private key/);
  });

  it('rejects DEMO_MODE=true in production', () => {
    expect(() =>
      validateEnv({
        ...validProductionEnv,
        DEMO_MODE: 'true',
      })
    ).toThrow(/DEMO_MODE must be false in production/);
  });

  it('allows safe test configuration defaults in test mode', () => {
    const testConfig = validateEnv({ NODE_ENV: 'test' });
    expect(testConfig.NODE_ENV).toBe('test');
    expect(testConfig.MONGODB_URI).toBeDefined();
    expect(testConfig.REDIS_URL).toBeDefined();
    expect(testConfig.JWT_PRIVATE_KEY).toBeDefined();
  });

  it('rejects malformed JWT_PREVIOUS_PUBLIC_KEY in production', () => {
    expect(() =>
      validateEnv({
        ...validProductionEnv,
        JWT_PREVIOUS_KEY_ID: 'lg-gw-0',
        JWT_PREVIOUS_PUBLIC_KEY: 'aW52YWxpZC1rZXk=',
      })
    ).toThrow(/JWT_PREVIOUS_PUBLIC_KEY/);
  });

  it('validates paired key rotation settings and JWT_EXPIRES_IN bounds', () => {
    expect(() =>
      validateEnv({
        ...validProductionEnv,
        JWT_PREVIOUS_KEY_ID: 'lg-gw-0',
      })
    ).toThrow(/JWT_PREVIOUS_PUBLIC_KEY must be provided/);

    expect(() =>
      validateEnv({
        ...validProductionEnv,
        JWT_PREVIOUS_PUBLIC_KEY: validProductionEnv.JWT_PUBLIC_KEY,
      })
    ).toThrow(/JWT_PREVIOUS_KEY_ID must be provided/);

    expect(() =>
      validateEnv({
        ...validProductionEnv,
        JWT_EXPIRES_IN: '10',
      })
    ).toThrow(/JWT_EXPIRES_IN must be at least 60 seconds/);
  });
});
