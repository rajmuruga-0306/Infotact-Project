/**
 * Formats integer minor currency units (e.g. cents/paise) into a localized currency string.
 */
export function formatCurrency(minor: number | string | undefined | null, currency = 'USD'): string {
  if (minor === undefined || minor === null) return formatCurrency(0, currency);
  const numeric = Number(minor);
  if (!Number.isFinite(numeric)) return formatCurrency(0, currency);

  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currency || 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(numeric / 100);
}

/**
 * Formats an ISO timestamp string for historical billing tables (date + time).
 */
export function formatDateTime(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

const FRIENDLY_ERROR_MESSAGES: Record<string, string> = {
  NETWORK_UNREACHABLE: 'Unable to reach the LedgerGuard backend API. Check your connection and try again.',
  REQUEST_TIMEOUT: 'The request timed out while waiting for the LedgerGuard backend API. Please retry.',
  AUTH_SERVICE_UNAVAILABLE: 'Authentication service is temporarily unavailable. Please try again shortly.',
  SERVICE_UNAVAILABLE: 'A required backend security service is temporarily unavailable.',
  SESSION_REVOKED: 'Your session has been revoked or signed out. Please sign in again.',
  TOKEN_REVOKED: 'Your session has been revoked. Please sign in again.',
  TOKEN_REUSE_DETECTED: 'Session terminated for security due to duplicate token reuse. Please sign in again.',
  RATE_LIMIT_EXCEEDED: 'Too many requests sent in a short window. Please wait a moment before retrying.',
  INSUFFICIENT_FUNDS: 'Available account balance and credit limit are insufficient for this charge.',
  MONTHLY_LIMIT_EXCEEDED: 'This operation exceeds the configured monthly spending limit.',
  CONCURRENT_METERING_IN_PROGRESS: 'Another usage event for this resource is currently processing. Please retry.',
  CONCURRENT_SETTLEMENT_IN_PROGRESS: 'A billing settlement run is already in progress for this organization.',
  INVALID_SIGNATURE: 'Cryptographic RSA request signature verification failed. Verify your browser keypair.',
  TIMESTAMP_EXPIRED: 'Request timestamp rejected due to clock skew (>300s). Verify your system clock.',
  FORBIDDEN: 'Your current organization role does not permit this action.',
  CROSS_TENANT_ACCESS_FORBIDDEN: 'Cross-tenant access denied for security isolation.',
};

const NON_RETRYABLE_STATUS_CODES = new Set([400, 401, 402, 403, 404, 409, 422, 429]);
const NON_RETRYABLE_CODES = new Set([
  'NETWORK_UNREACHABLE',
  'REQUEST_TIMEOUT',
  'UNAUTHORIZED',
  'TOKEN_REVOKED',
  'TOKEN_REUSE_DETECTED',
  'SESSION_REVOKED',
  'INVALID_SIGNATURE',
  'FORBIDDEN',
  'CROSS_TENANT_ACCESS_FORBIDDEN',
]);

/**
 * Determines whether a failed React Query request should be retried.
 * Avoids repeated requests for client/auth/signature errors or unreachable backends.
 */
export function shouldRetryApiError(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1) {
    return false;
  }

  if (error && typeof error === 'object') {
    const record = error as { status?: unknown; code?: unknown };
    if (typeof record.status === 'number' && NON_RETRYABLE_STATUS_CODES.has(record.status)) {
      return false;
    }
    if (typeof record.code === 'string' && NON_RETRYABLE_CODES.has(record.code)) {
      return false;
    }
  }

  return true;
}

/**
 * Identifies terminal authentication/authorization failures that should clear local session state.
 */
export function isSessionRejectedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const record = error as { status?: unknown; code?: unknown };
  if (record.status === 401 || record.status === 403) {
    return true;
  }
  return (
    typeof record.code === 'string' &&
    ['UNAUTHORIZED', 'TOKEN_REVOKED', 'TOKEN_REUSE_DETECTED', 'MISSING_REFRESH_TOKEN', 'SESSION_REVOKED'].includes(
      record.code
    )
  );
}

/**
 * Converts API and network errors into concise, user-friendly feedback without exposing internals.
 */
export function formatApiError(err: unknown, fallback = 'Request failed. Please try again.'): string {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && err.trim() ? err : fallback;
  }

  const record = err as { code?: unknown; message?: unknown; requestId?: unknown };
  const code = typeof record.code === 'string' ? record.code : undefined;
  const rawMessage = typeof record.message === 'string' ? record.message.trim() : '';
  const friendly = code && FRIENDLY_ERROR_MESSAGES[code] ? FRIENDLY_ERROR_MESSAGES[code] : rawMessage || fallback;

  if (typeof record.requestId === 'string' && record.requestId && record.requestId !== 'unknown') {
    return `${friendly} (Ref: ${record.requestId.slice(0, 8)})`;
  }
  return friendly;
}

/**
 * Normalizes an organization name or input into a URL-safe lowercase tenant slug.
 */
export function sanitizeTenantSlug(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
}

/**
 * Validates organization registration fields on the client before WebCrypto key generation.
 */
export function validateRegistrationInputs(params: {
  name: string;
  slug: string;
  adminFullName: string;
  adminEmail: string;
  adminPassword: string;
}): string | null {
  if (params.name.trim().length < 2) {
    return 'Organization name must be at least 2 characters.';
  }
  if (!/^[a-z0-9-]{2,50}$/.test(params.slug.trim())) {
    return 'Tenant slug must be 2–50 lowercase letters, numbers, or hyphens.';
  }
  if (params.adminFullName.trim().length < 2) {
    return 'Admin full name must be at least 2 characters.';
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(params.adminEmail.trim())) {
    return 'Please enter a valid admin email address.';
  }
  if (params.adminPassword.length < 12) {
    return 'Master password must be at least 12 characters.';
  }
  return null;
}

/**
 * Validates usage quantity before signing and submitting a metering request.
 */
export function validateUsageUnits(units: number): string | null {
  if (!Number.isFinite(units) || units <= 0) {
    return 'Usage quantity must be greater than zero.';
  }
  if (units > 1_000_000_000) {
    return 'Usage quantity cannot exceed 1,000,000,000 units per event.';
  }
  return null;
}

/**
 * Resolves a canonical API route path against an optional configured VITE_API_URL base
 * while preserving the `/api/v1/...` path for RSA request signing.
 */
export function resolveApiEndpointUrl(path: string, configuredBase?: string): string {
  const configured = configuredBase?.trim();
  if (!configured) {
    return path;
  }
  const normalizedBase = configured.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  return `${normalizedBase}${path}`;
}
