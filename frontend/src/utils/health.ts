export type ServiceCheckState = 'ok' | 'unavailable';

export interface SystemReadiness {
  status: 'ready' | 'degraded' | 'shutting_down' | 'unreachable';
  service: string;
  degradedReasons?: string[];
  checks: {
    mongodb: ServiceCheckState;
    redis: ServiceCheckState;
    latenciesMs?: {
      mongodb: number | null;
      redis: number | null;
    };
  };
  tenantPool?: {
    activeConnections: number;
    maxConnections: number;
    busyConnections: number;
  };
  timestamp: string;
  errorMessage?: string;
}

/**
 * Normalizes /ready JSON payloads (including 503 degraded/shutting_down responses) and network failures
 * into a safe, predictable SystemReadiness structure for dashboard monitoring.
 */
export function normalizeReadinessPayload(payload: unknown, httpOk: boolean): SystemReadiness {
  if (!payload || typeof payload !== 'object') {
    return {
      status: 'unreachable',
      service: 'ledgerguard-api',
      checks: { mongodb: 'unavailable', redis: 'unavailable' },
      timestamp: new Date().toISOString(),
      errorMessage: 'Unexpected non-JSON readiness response from backend API',
    };
  }

  const record = payload as Record<string, unknown>;
  const rawChecks = (record.checks && typeof record.checks === 'object' ? record.checks : {}) as Record<string, unknown>;
  const mongodb: ServiceCheckState = rawChecks.mongodb === 'ok' ? 'ok' : 'unavailable';
  const redis: ServiceCheckState = rawChecks.redis === 'ok' ? 'ok' : 'unavailable';
  const rawStatus = record.status;
  const degradedReasons = Array.isArray(record.degradedReasons)
    ? record.degradedReasons.filter((r): r is string => typeof r === 'string' && r.length > 0)
    : undefined;

  const status: SystemReadiness['status'] =
    rawStatus === 'shutting_down'
      ? 'shutting_down'
      : rawStatus === 'ready' && httpOk
      ? 'ready'
      : rawStatus === 'degraded' || mongodb === 'unavailable' || redis === 'unavailable'
      ? 'degraded'
      : 'unreachable';

  return {
    status,
    service: typeof record.service === 'string' ? record.service : 'ledgerguard-api',
    ...(degradedReasons && degradedReasons.length > 0 ? { degradedReasons } : {}),
    checks: {
      mongodb,
      redis,
      ...(rawChecks.latenciesMs && typeof rawChecks.latenciesMs === 'object'
        ? {
            latenciesMs: rawChecks.latenciesMs as { mongodb: number | null; redis: number | null },
          }
        : {}),
    },
    ...(record.tenantPool && typeof record.tenantPool === 'object'
      ? {
          tenantPool: record.tenantPool as {
            activeConnections: number;
            maxConnections: number;
            busyConnections: number;
          },
        }
      : {}),
    timestamp: typeof record.timestamp === 'string' ? record.timestamp : new Date().toISOString(),
  };
}
