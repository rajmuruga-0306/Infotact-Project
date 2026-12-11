import { z } from 'zod';
import dotenv from 'dotenv';

// Load environment variables from .env if present
dotenv.config();

function isValidBase64Pem(b64Value: string, expectedMarker: 'PRIVATE KEY' | 'PUBLIC KEY'): boolean {
  try {
    const decoded = Buffer.from(b64Value.trim(), 'base64').toString('utf-8');
    return decoded.includes(`-----BEGIN`) && decoded.includes(expectedMarker) && decoded.includes('-----END');
  } catch {
    return false;
  }
}

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().positive().default(7860),
    DEMO_MODE: z
      .string()
      .transform((val) => val === 'true')
      .default('false'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    // Database
    MONGODB_URI: z
      .string()
      .min(1, 'MONGODB_URI is required')
      .refine(
        (uri) => uri.startsWith('mongodb://') || uri.startsWith('mongodb+srv://'),
        'MONGODB_URI must start with mongodb:// or mongodb+srv://'
      ),
    CONTROL_DB_NAME: z.string().min(1).default('ledgerguard_control'),
    MAX_TENANT_CONNECTIONS: z.coerce.number().int().positive().default(10),
    IDLE_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(300000),

    // Redis
    REDIS_URL: z
      .string()
      .min(1, 'REDIS_URL is required')
      .refine(
        (url) => url.startsWith('redis://') || url.startsWith('rediss://'),
        'REDIS_URL must start with redis:// or rediss://'
      ),

    // API Gateway JWT (RS256)
    JWT_KEY_ID: z.string().min(1).default('lg-gw-1'),
    JWT_PRIVATE_KEY: z.string().min(1, 'JWT_PRIVATE_KEY (Base64 PEM) is required'),
    JWT_PUBLIC_KEY: z.string().min(1, 'JWT_PUBLIC_KEY (Base64 PEM) is required'),
    JWT_PREVIOUS_KEY_ID: z.string().optional(),
    JWT_PREVIOUS_PUBLIC_KEY: z.string().optional(),
    JWT_ISSUER: z.string().min(1).default('ledgerguard-gateway'),
    JWT_AUDIENCE: z.string().min(1).default('ledgerguard-api'),
    JWT_EXPIRES_IN: z.coerce
      .number()
      .int()
      .min(60, 'JWT_EXPIRES_IN must be at least 60 seconds')
      .max(86400, 'JWT_EXPIRES_IN must not exceed 86400 seconds (24 hours)')
      .default(900),

    // CORS & Cookies
    CORS_ORIGINS: z
      .string()
      .transform((val) => val.split(',').map((s) => s.trim()).filter(Boolean))
      .refine((origins) => origins.length > 0, 'At least one CORS origin must be specified')
      .refine((origins) => !origins.includes('*'), 'CORS wildcard (*) is strictly prohibited')
      .refine(
        (origins) =>
          origins.every((origin) => {
            try {
              const parsed = new URL(origin);
              return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !origin.endsWith('/');
            } catch {
              return false;
            }
          }),
        'CORS_ORIGINS entries must be valid http(s):// origins without trailing slashes'
      ),
    COOKIE_DOMAIN: z.string().trim().min(1).optional(),

    // Rate Limiting
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
    AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(900000),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  })
  .superRefine((data, ctx) => {
    const hasPrevId = Boolean(data.JWT_PREVIOUS_KEY_ID?.trim());
    const hasPrevKey = Boolean(data.JWT_PREVIOUS_PUBLIC_KEY?.trim());
    if (hasPrevId && !hasPrevKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_PREVIOUS_PUBLIC_KEY'],
        message: 'JWT_PREVIOUS_PUBLIC_KEY must be provided when JWT_PREVIOUS_KEY_ID is set',
      });
    }
    if (hasPrevKey && !hasPrevId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_PREVIOUS_KEY_ID'],
        message: 'JWT_PREVIOUS_KEY_ID must be provided when JWT_PREVIOUS_PUBLIC_KEY is set',
      });
    }

    if (data.NODE_ENV === 'production') {
      if (data.DEMO_MODE) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['DEMO_MODE'],
          message: 'DEMO_MODE must be false in production environments',
        });
      }
      if (!isValidBase64Pem(data.JWT_PRIVATE_KEY, 'PRIVATE KEY')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_PRIVATE_KEY'],
          message: 'JWT_PRIVATE_KEY must be a valid Base64-encoded PEM RSA private key in production',
        });
      }
      if (!isValidBase64Pem(data.JWT_PUBLIC_KEY, 'PUBLIC KEY')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_PUBLIC_KEY'],
          message: 'JWT_PUBLIC_KEY must be a valid Base64-encoded PEM RSA public key in production',
        });
      }
      if (data.JWT_PREVIOUS_PUBLIC_KEY && !isValidBase64Pem(data.JWT_PREVIOUS_PUBLIC_KEY, 'PUBLIC KEY')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_PREVIOUS_PUBLIC_KEY'],
          message: 'JWT_PREVIOUS_PUBLIC_KEY must be a valid Base64-encoded PEM RSA public key in production',
        });
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

/**
 * Validates arbitrary environment variables.
 * Used for both runtime initialization and isolated unit testing.
 */
export function validateEnv(raw: Record<string, string | undefined>): Env {
  const effectiveEnv = { ...raw };
  const targetEnv = raw.NODE_ENV ?? (process.env.NODE_ENV === 'test' ? 'test' : 'development');

  if (targetEnv === 'test') {
    effectiveEnv.NODE_ENV = 'test';
    effectiveEnv.MONGODB_URI = effectiveEnv.MONGODB_URI || 'mongodb://localhost:27017/test';
    effectiveEnv.REDIS_URL = effectiveEnv.REDIS_URL || 'redis://localhost:6379';
    effectiveEnv.JWT_PRIVATE_KEY = effectiveEnv.JWT_PRIVATE_KEY || 'dGVzdC1wcml2YXRlLWtleQ==';
    effectiveEnv.JWT_PUBLIC_KEY = effectiveEnv.JWT_PUBLIC_KEY || 'dGVzdC1wdWJsaWMta2V5';
    effectiveEnv.CORS_ORIGINS = effectiveEnv.CORS_ORIGINS || 'http://localhost:5173';
  }

  const result = envSchema.safeParse(effectiveEnv);

  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => ` - [${issue.path.join('.')}]: ${issue.message}`)
      .join('\n');
    throw new Error(`CRITICAL: Environment validation failed:\n${issues}`);
  }

  return result.data;
}

// Export singleton validated config
export const env: Env = validateEnv(process.env);
