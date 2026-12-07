import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';
import { usageApi } from '../api/apiClient';
import { formatCurrency, formatApiError } from '../utils/format';
import { CheckCircle2, Clock, XCircle, RotateCcw, AlertCircle, PieChart as PieIcon, RefreshCw } from 'lucide-react';

interface BillingSummaryCardProps {
  range: '7d' | '30d' | '12m';
}

const STATUS_META: Record<string, { label: string; colorClass: string; barClass: string; icon: React.ReactNode }> = {
  POSTED: {
    label: 'Posted',
    colorClass: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20',
    barClass: 'bg-emerald-500',
    icon: <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />,
  },
  SUCCEEDED: {
    label: 'Succeeded',
    colorClass: 'text-cyan-400 bg-cyan-500/10 border-cyan-500/20',
    barClass: 'bg-cyan-500',
    icon: <CheckCircle2 className="h-3.5 w-3.5 text-cyan-400" />,
  },
  PENDING: {
    label: 'Pending',
    colorClass: 'text-amber-400 bg-amber-500/10 border-amber-500/20',
    barClass: 'bg-amber-500',
    icon: <Clock className="h-3.5 w-3.5 text-amber-400" />,
  },
  ROLLED_BACK: {
    label: 'Rolled Back',
    colorClass: 'text-orange-400 bg-orange-500/10 border-orange-500/20',
    barClass: 'bg-orange-500',
    icon: <RotateCcw className="h-3.5 w-3.5 text-orange-400" />,
  },
  FAILED: {
    label: 'Failed',
    colorClass: 'text-rose-400 bg-rose-500/10 border-rose-500/20',
    barClass: 'bg-rose-500',
    icon: <XCircle className="h-3.5 w-3.5 text-rose-400" />,
  },
};

export const BillingSummaryCard: React.FC<BillingSummaryCardProps> = ({ range }) => {
  const { currentOrg } = useAuth();
  const orgId = currentOrg?.id;

  const {
    data: analytics,
    isLoading: isAnalyticsLoading,
    isFetching: isAnalyticsFetching,
    error: analyticsError,
    refetch: refetchAnalytics,
  } = useQuery({
    queryKey: ['analytics', orgId, range],
    queryFn: () => usageApi.getAnalytics(range),
    enabled: !!orgId,
    refetchInterval: 30000,
  });

  const {
    data: unbilledData,
    isLoading: isUnbilledLoading,
    error: unbilledError,
    refetch: refetchUnbilled,
  } = useQuery({
    queryKey: ['usageRecords', orgId, 'unbilledSummary'],
    queryFn: () => usageApi.getUsageRecords({ billed: false, page: 1, limit: 100 }),
    enabled: !!orgId,
    refetchInterval: 30000,
  });

  const currency = analytics?.summary?.currency || 'USD';
  const statusBreakdown = analytics?.statusBreakdown || [];
  const totalTx = analytics?.summary?.totalTransactions ?? 0;
  const totalSpendMinor = analytics?.summary?.totalSpendMinor ?? 0;
  const totalMeteredUnits = (analytics?.resourceBreakdown || []).reduce((sum, item) => sum + item.totalUnits, 0);

  const unbilledRecords = unbilledData?.records || [];
  const unbilledTotalCount = unbilledData?.pagination?.total ?? unbilledRecords.length;
  const unbilledAccruedMinor = unbilledRecords.reduce((sum, rec) => sum + Number(rec.costMinor || 0), 0);

  const isLoading = isAnalyticsLoading || isUnbilledLoading;
  const error = analyticsError || unbilledError;

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg backdrop-blur-sm">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
        <div>
          <div className="flex items-center gap-2">
            <PieIcon className="h-4 w-4 text-indigo-400" />
            <h3 className="text-sm font-semibold text-white">Billing Summary & Transaction Status</h3>
            {isAnalyticsFetching && !isLoading && (
              <RefreshCw className="h-3 w-3 animate-spin text-slate-500" />
            )}
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            Period billing breakdown, transaction outcomes, and pending settlement buffer ({range.toUpperCase()})
          </p>
        </div>
      </div>

      {error ? (
        <div className="py-8 flex flex-col items-center justify-center text-xs text-rose-400 gap-2">
          <AlertCircle className="h-6 w-6 text-rose-500" />
          <span>Failed to load billing summary: {formatApiError(error, 'Unable to load summary')}</span>
          <button
            type="button"
            onClick={() => {
              refetchAnalytics();
              refetchUnbilled();
            }}
            className="mt-1 rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition-colors"
          >
            Retry
          </button>
        </div>
      ) : isLoading ? (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 animate-pulse">
          {[1, 2, 3].map((idx) => (
            <div key={idx} className="h-24 rounded-xl bg-slate-800/60 border border-slate-800" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Period Totals Summary */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Period Totals ({range.toUpperCase()})
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="text-[11px] text-slate-400">Net Posted Spend</div>
                <div className="text-lg font-bold font-mono text-white">
                  {formatCurrency(totalSpendMinor, currency)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-400">Metered Units</div>
                <div className="text-lg font-bold font-mono text-cyan-400">
                  {totalMeteredUnits.toLocaleString()}
                </div>
              </div>
            </div>
            <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between text-[11px] text-slate-400">
              <span>Total Transactions</span>
              <span className="font-mono font-semibold text-slate-200">{totalTx}</span>
            </div>
          </div>

          {/* Unbilled Buffer Summary */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Unbilled Usage Buffer
              </span>
              <span
                className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${
                  unbilledTotalCount > 0
                    ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                    : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                }`}
              >
                {unbilledTotalCount > 0 ? `${unbilledTotalCount} PENDING` : 'SETTLED'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="text-[11px] text-slate-400">Accrued Unbilled</div>
                <div className="text-lg font-bold font-mono text-amber-300">
                  {formatCurrency(unbilledAccruedMinor, currency)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-400">Buffered Events</div>
                <div className="text-lg font-bold font-mono text-white">{unbilledTotalCount}</div>
              </div>
            </div>
            <div className="pt-2 border-t border-slate-800/80 text-[11px] text-slate-400">
              {unbilledTotalCount > 0
                ? 'Ready for consolidated atomic settlement via Usage Playground.'
                : 'All metered usage records have been settled to the ledger.'}
            </div>
          </div>

          {/* Transaction Status Distribution */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Transaction Status Distribution
            </div>
            {statusBreakdown.length === 0 ? (
              <div className="py-4 text-center text-xs text-slate-500">
                No transactions recorded in this period.
              </div>
            ) : (
              <div className="space-y-2.5">
                {/* Stacked Ratio Bar */}
                <div className="flex h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  {statusBreakdown.map((item) => {
                    const meta = STATUS_META[item.status] || {
                      label: item.status,
                      colorClass: 'text-slate-300 bg-slate-800 border-slate-700',
                      barClass: 'bg-slate-500',
                      icon: <Clock className="h-3.5 w-3.5 text-slate-400" />,
                    };
                    return (
                      <div
                        key={item.status}
                        className={`${meta.barClass} transition-all duration-300`}
                        style={{ width: `${Math.max(item.percentage, 3)}%` }}
                        title={`${meta.label}: ${item.count} (${item.percentage}%)`}
                      />
                    );
                  })}
                </div>

                {/* Status Badges */}
                <div className="flex flex-wrap gap-2">
                  {statusBreakdown.map((item) => {
                    const meta = STATUS_META[item.status] || {
                      label: item.status,
                      colorClass: 'text-slate-300 bg-slate-800 border-slate-700',
                      barClass: 'bg-slate-500',
                      icon: <Clock className="h-3.5 w-3.5 text-slate-400" />,
                    };
                    return (
                      <div
                        key={item.status}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] font-mono ${meta.colorClass}`}
                      >
                        {meta.icon}
                        <span>{meta.label}:</span>
                        <span className="font-bold">{item.count}</span>
                        <span className="opacity-75">({item.percentage}%)</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
