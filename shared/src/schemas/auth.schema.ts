import { z } from 'zod';

const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;

export const registerOrgSchema = z
  .object({
    name: z.string().trim().min(2, 'Organization name must be at least 2 characters').max(100),
    slug: z
      .string()
      .trim()
      .min(2)
      .max(50)
      .regex(/^[a-z0-9-]+$/, 'Slug must contain only lowercase alphanumeric characters and hyphens'),
    adminEmail: z.string().trim().email('Invalid email address'),
    adminPassword: z.string().min(12, 'Password must be at least 12 characters').max(128, 'Password must not exceed 128 characters'),
    adminFullName: z.string().trim().min(2, 'Full name must be at least 2 characters').max(100),
    /**
     * Client-generated RSA-256 public key in PEM format.
     * Generated client-side using Web Crypto. Server never receives private key.
     */
    publicKeyPem: z
      .string()
      .trim()
      .min(50, 'Valid RSA public key in PEM format is required')
      .max(8192, 'Public key exceeds maximum allowed length')
      .refine(
        (pem) => !pem.includes('PRIVATE KEY'),
        'Private keys must NEVER be sent to the server'
      )
      .refine(
        (pem) => pem.includes('-----BEGIN') && pem.includes('PUBLIC KEY-----') && pem.includes('-----END'),
        'publicKeyPem must be a valid PEM-encoded public key'
      ),
  })
  .strict();

export type RegisterOrgInput = z.infer<typeof registerOrgSchema>;

export const loginSchema = z
  .object({
    email: z.string().trim().email('Invalid email address'),
    password: z.string().min(1, 'Password is required').max(128, 'Password exceeds maximum length'),
  })
  .strict();

export type LoginInput = z.infer<typeof loginSchema>;

export const refreshTokenSchema = z
  .object({
    refreshToken: z.string().trim().min(1, 'Refresh token is required'),
  })
  .strict();

export type RefreshTokenInput = z.infer<typeof refreshTokenSchema>;

export const refreshBodySchema = z
  .object({
    refreshToken: z.string().trim().min(1, 'Refresh token must be non-empty').max(2048, 'Refresh token exceeds maximum length').optional(),
  })
  .strict();

export type RefreshBodyInput = z.infer<typeof refreshBodySchema>;

export const switchOrgSchema = z
  .object({
    targetOrgId: z
      .string()
      .trim()
      .regex(OBJECT_ID_REGEX, 'Target organization ID must be a valid 24-character ObjectId'),
  })
  .strict();

export type SwitchOrgInput = z.infer<typeof switchOrgSchema>;
