/**
 * Redacts sensitive infrastructure details (connection URIs, passwords, private keys)
 * from error messages before returning API responses.
 */
export function sanitizeErrorMessage(rawMessage: unknown, fallback = 'An unexpected error occurred'): string {
  const msg = rawMessage instanceof Error ? rawMessage.message : typeof rawMessage === 'string' ? rawMessage : '';
  if (!msg) {
    return fallback;
  }

  if (process.env.NODE_ENV === 'production') {
    return fallback;
  }

  return msg
    .replace(/mongodb(\+srv)?:\/\/[^\s'"]+/gi, 'mongodb://[REDACTED]')
    .replace(/rediss?:\/\/[^\s'"]+/gi, 'redis://[REDACTED]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
}
