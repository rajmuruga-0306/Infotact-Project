import { getStoredKeyPair, signClientRequest } from '../utils/crypto';
import { normalizeReadinessPayload, SystemReadiness } from '../utils/health';
import type {
  LoginInput,
  LoginResponse,
  RegisterOrgInput,
  RegisterOrgResponse,
  BalanceResponse,
  Transaction,
  LedgerEntry,
  AuditLog,
  AnalyticsSummary,
  SpendOverTimePoint,
  ResourceUsageBreakdown,
  StatusBreakdown,
  UsageRecord,
  ResourcePricingPlan,
  CreateTransactionInput,
  RecordUsageInput,
} from '@ledgerguard/shared';

const TOKEN_KEY = 'lg_access_token';

/**
 * Resolves the target request URL while keeping canonical `/api/v1/...` path for cryptographic signing.
 * Supports same-origin / Vite proxy (`VITE_API_URL` unset) and split-origin production deployments.
 */
export function resolveApiUrl(path: string, configuredBase?: string): string {
  const envBase =
    configuredBase !== undefined
      ? configuredBase
      : (import.meta as { env?: { VITE_API_URL?: string } }).env?.VITE_API_URL;
  const configured = envBase?.trim();
  if (!configured) {
    return path;
  }
  const normalizedBase = configured.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  return `${normalizedBase}${path}`;
}

export function getAccessToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setAccessToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // Local storage unavailable
  }
}

export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly requestId?: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface RequestOptions extends RequestInit {
  body?: any;
  skipAuth?: boolean;
  skipSignature?: boolean;
  timeoutMs?: number;
  _isRetryAfterRefresh?: boolean;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const READINESS_TIMEOUT_MS = 5000;

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;

  const externalSignal = init.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (err: unknown) {
    if (timedOut) {
      throw new ApiError(
        'REQUEST_TIMEOUT',
        'Request timed out while waiting for the LedgerGuard backend API.',
        408
      );
    }
    throw new ApiError(
      'NETWORK_UNREACHABLE',
      'Unable to reach the LedgerGuard backend API. Verify the server is running and accessible.',
      0
    );
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

type RefreshOutcome =
  | { status: 'ok'; accessToken: string }
  | { status: 'unauthorized' }
  | { status: 'network_error' };

let inFlightRefresh: Promise<RefreshOutcome> | null = null;

/**
 * Performs a single-flight access token refresh using the HttpOnly refresh cookie.
 * Prevents concurrent 401 responses from racing token rotation and triggering reuse detection.
 * Distinguishes rejected sessions (401/403) from transient network or service outages.
 */
async function refreshAccessTokenSingleFlight(): Promise<RefreshOutcome> {
  if (inFlightRefresh) {
    return inFlightRefresh;
  }

  inFlightRefresh = (async (): Promise<RefreshOutcome> => {
    try {
      const response = await fetchWithTimeout(
        resolveApiUrl('/api/v1/auth/refresh'),
        {
          method: 'POST',
          headers: {
            'X-Requested-With': 'XMLHttpRequest',
          },
          credentials: 'include',
        },
        READINESS_TIMEOUT_MS
      );

      if (response.status === 401 || response.status === 403) {
        setAccessToken(null);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('lg:session-expired'));
        }
        return { status: 'unauthorized' };
      }

      if (!response.ok) {
        return { status: 'network_error' };
      }

      const data = (await response.json()) as { accessToken?: string };
      if (data.accessToken) {
        setAccessToken(data.accessToken);
        return { status: 'ok', accessToken: data.accessToken };
      }
      return { status: 'unauthorized' };
    } catch {
      return { status: 'network_error' };
    } finally {
      inFlightRefresh = null;
    }
  })();

  return inFlightRefresh;
}

export async function apiFetch<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});

  // 1. Authorization header
  if (!options.skipAuth) {
    const token = getAccessToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }

  // 2. Prepare body
  let requestBody: string | undefined;
  if (options.body !== undefined) {
    if (typeof options.body === 'string') {
      requestBody = options.body;
    } else {
      requestBody = JSON.stringify(options.body);
      headers.set('Content-Type', 'application/json');
    }
  }

  // 3. Cryptographic Zero-Knowledge Signature for ledger and usage routes
  const requiresSignature =
    !options.skipSignature && (path.startsWith('/api/v1/ledger') || path.startsWith('/api/v1/usage'));

  if (requiresSignature) {
    const keyPair = getStoredKeyPair();
    if (keyPair) {
      const signedHeaders = await signClientRequest({
        method,
        path,
        body: options.body,
        privateKeyPem: keyPair.privateKeyPem,
        keyId: keyPair.keyId,
      });

      headers.set('X-Signature', signedHeaders['X-Signature']);
      headers.set('X-Key-Id', signedHeaders['X-Key-Id']);
      headers.set('X-Timestamp', signedHeaders['X-Timestamp']);
      headers.set('X-Nonce', signedHeaders['X-Nonce']);
    }
  }

  const response = await fetchWithTimeout(
    resolveApiUrl(path),
    {
      ...options,
      method,
      headers,
      body: requestBody,
      credentials: 'include', // Sends HttpOnly refreshToken cookie
    },
    options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  );

  // Transparent single-flight token refresh on 401 for authenticated routes
  if (
    response.status === 401 &&
    !options.skipAuth &&
    !options._isRetryAfterRefresh &&
    !path.startsWith('/api/v1/auth/login') &&
    !path.startsWith('/api/v1/auth/refresh') &&
    !path.startsWith('/api/v1/auth/register-org')
  ) {
    const refreshOutcome = await refreshAccessTokenSingleFlight();
    if (refreshOutcome.status === 'ok') {
      return apiFetch<T>(path, { ...options, _isRetryAfterRefresh: true });
    }
    if (refreshOutcome.status === 'network_error') {
      throw new ApiError(
        'NETWORK_UNREACHABLE',
        'Unable to verify or refresh session because the backend API is temporarily unavailable.',
        0
      );
    }
  }

  if (!response.ok) {
    let errorCode = 'REQUEST_FAILED';
    let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
    let requestId: string | undefined;

    try {
      const errorJson = await response.json();
      if (errorJson?.error) {
        errorCode = errorJson.error.code || errorCode;
        errorMessage = errorJson.error.message || errorMessage;
        requestId = errorJson.error.requestId;
      }
    } catch {
      // Non-JSON response
    }

    throw new ApiError(errorCode, errorMessage, response.status, requestId);
  }

  // Parse JSON response
  try {
    return (await response.json()) as T;
  } catch {
    return {} as T;
  }
}

/* =========================================================
 * Auth API
 * ========================================================= */
export const authApi = {
  async registerOrg(input: RegisterOrgInput): Promise<RegisterOrgResponse> {
    return apiFetch<RegisterOrgResponse>('/api/v1/auth/register-org', {
      method: 'POST',
      body: input,
      skipAuth: true,
      skipSignature: true,
    });
  },

  async login(input: LoginInput): Promise<LoginResponse> {
    const res = await apiFetch<LoginResponse>('/api/v1/auth/login', {
      method: 'POST',
      body: input,
      skipAuth: true,
      skipSignature: true,
    });
    if (res.accessToken) {
      setAccessToken(res.accessToken);
    }
    return res;
  },

  async getMe(): Promise<{
    user: { id: string; email: string; fullName: string };
    currentOrganization: { id: string; name: string; slug: string; role: string; isCurrent: boolean; keyId?: string };
    organizations: Array<{ id: string; name: string; slug: string; role: string; isCurrent: boolean; keyId?: string }>;
  }> {
    return apiFetch('/api/v1/auth/me', {
      skipSignature: true,
    });
  },

  async switchOrg(targetOrgId: string): Promise<{
    accessToken: string;
    expiresIn: number;
    organization: { id: string; name: string; slug: string; role: string };
  }> {
    const res = await apiFetch<{
      accessToken: string;
      expiresIn: number;
      organization: { id: string; name: string; slug: string; role: string };
    }>('/api/v1/auth/switch-org', {
      method: 'POST',
      body: { targetOrgId },
      skipSignature: true,
    });
    if (res.accessToken) {
      setAccessToken(res.accessToken);
    }
    return res;
  },

  async logout(): Promise<void> {
    try {
      await apiFetch('/api/v1/auth/logout', {
        method: 'POST',
        skipSignature: true,
      });
    } finally {
      setAccessToken(null);
    }
  },
};

/* =========================================================
 * Ledger API
 * ========================================================= */
export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export const ledgerApi = {
  async getBalance(): Promise<BalanceResponse> {
    return apiFetch<BalanceResponse>('/api/v1/ledger/balance');
  },

  async getTransactions(params?: {
    page?: number;
    limit?: number;
    status?: string;
    type?: string;
    startDate?: string;
    endDate?: string;
  }): Promise<{
    transactions: Transaction[];
    pagination: PaginationMeta;
  }> {
    const query = new URLSearchParams();
    if (params?.page) query.set('page', String(params.page));
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.status) query.set('status', params.status);
    if (params?.type) query.set('type', params.type);
    if (params?.startDate) query.set('startDate', params.startDate);
    if (params?.endDate) query.set('endDate', params.endDate);

    const queryString = query.toString();
    const path = `/api/v1/ledger/transactions${queryString ? `?${queryString}` : ''}`;
    return apiFetch(path);
  },

  async getTransactionById(id: string): Promise<{
    transaction: Transaction;
    entries: LedgerEntry[];
  }> {
    return apiFetch(`/api/v1/ledger/transactions/${encodeURIComponent(id.trim())}`);
  },

  async createTransaction(
    input: CreateTransactionInput,
    idempotencyKey: string = window.crypto.randomUUID()
  ): Promise<Transaction> {
    return apiFetch<Transaction>('/api/v1/ledger/transactions', {
      method: 'POST',
      body: input,
      headers: {
        'Idempotency-Key': idempotencyKey,
      },
    });
  },
};

/* =========================================================
 * Usage & Analytics API
 * ========================================================= */
export interface AnalyticsData {
  summary: AnalyticsSummary;
  spendOverTime: SpendOverTimePoint[];
  resourceBreakdown: ResourceUsageBreakdown[];
  statusBreakdown: StatusBreakdown[];
}

export const usageApi = {
  async getAnalytics(range: '7d' | '30d' | '12m' = '30d'): Promise<AnalyticsData> {
    return apiFetch<AnalyticsData>(`/api/v1/usage/analytics?range=${range}`);
  },

  async getUsageRecords(params?: {
    resource?: string;
    billed?: boolean;
    page?: number;
    limit?: number;
    startDate?: string;
    endDate?: string;
  }): Promise<{
    records: UsageRecord[];
    pagination: PaginationMeta;
  }> {
    const query = new URLSearchParams();
    if (params?.resource) query.set('resource', params.resource);
    if (params?.billed !== undefined) query.set('billed', String(params.billed));
    if (params?.page) query.set('page', String(params.page));
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.startDate) query.set('startDate', params.startDate);
    if (params?.endDate) query.set('endDate', params.endDate);

    const queryString = query.toString();
    const path = `/api/v1/usage/records${queryString ? `?${queryString}` : ''}`;
    return apiFetch(path);
  },

  async getPricingPlans(): Promise<{ plans: ResourcePricingPlan[] }> {
    return apiFetch<{ plans: ResourcePricingPlan[] }>('/api/v1/usage/pricing-plans');
  },

  async getAuditLogs(params?: {
    page?: number;
    limit?: number;
    action?: string;
    outcome?: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
  }): Promise<{
    logs: AuditLog[];
    pagination: PaginationMeta;
  }> {
    const query = new URLSearchParams();
    if (params?.page) query.set('page', String(params.page));
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.action) query.set('action', params.action);
    if (params?.outcome) query.set('outcome', params.outcome);

    const queryString = query.toString();
    const path = `/api/v1/usage/audit-logs${queryString ? `?${queryString}` : ''}`;
    return apiFetch(path);
  },

  async recordUsage(
    input: RecordUsageInput,
    idempotencyKey?: string
  ): Promise<{
    usageRecord: UsageRecord;
    transaction: Transaction | null;
  }> {
    const payload = {
      ...input,
      idempotencyKey: idempotencyKey || input.idempotencyKey || window.crypto.randomUUID(),
    };
    return apiFetch('/api/v1/usage/record', {
      method: 'POST',
      body: payload,
    });
  },

  async aggregateAndSettle(
    resource?: string,
    idempotencyKey: string = window.crypto.randomUUID()
  ): Promise<{
    settledCount: number;
    totalAmountMinor: number | string;
    transaction: Transaction | null;
  }> {
    return apiFetch('/api/v1/usage/aggregate-and-settle', {
      method: 'POST',
      body: {
        ...(resource ? { resource } : {}),
        idempotencyKey,
      },
    });
  },
};

/* =========================================================
 * System Health & Readiness API
 * ========================================================= */
export const systemApi = {
  async getReadiness(): Promise<SystemReadiness> {
    try {
      const response = await fetchWithTimeout(
        resolveApiUrl('/ready'),
        {
          method: 'GET',
          credentials: 'omit',
        },
        READINESS_TIMEOUT_MS
      );
      const json = await response.json();
      return normalizeReadinessPayload(json, response.ok);
    } catch {
      return {
        status: 'unreachable',
        service: 'ledgerguard-api',
        checks: { mongodb: 'unavailable', redis: 'unavailable' },
        timestamp: new Date().toISOString(),
        errorMessage: 'Backend API server is unreachable',
      };
    }
  },
};
