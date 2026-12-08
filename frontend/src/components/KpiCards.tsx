import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';
import { ledgerApi, usageApi } from '../api/apiClient';
import { formatCurrency, formatApiError } from '../utils/format';
import { Wallet, ShieldCheck, Gauge, Activity, ArrowUpRight, ArrowDownRight, RefreshCw, AlertCircle } from 'lucide-react';

interface KpiCardsProps {
  range: '7d' | '30d' | '12m';
}

export const KpiCards: React.FC<KpiCardsProps> = ({ range }) => {
  const { currentOrg } = useAuth();
  const orgId = currentOrg?.id;

  const {
    data: balance,
    isLoading: isBalanceLoading,
    isFetching: isBalanceFetching,
    error: balanceError,
    refetch: refetchBalance,
  } = useQuery({
    queryKey: ['balance', orgId],
    queryFn: ledgerApi.getBalance,
    enabled: !!orgId,
    refetchInterval: 30000,
  });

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

  const isLoading = isBalanceLoading || isAnalyticsLoading;
  const currency = balance?.currency || analytics?.summary?.currency || 'USD';

  // Monthly limit progress calculation
  const monthlySpendMinor = Number(balance?.currentMonthSpendMinor || 0);
  const monthlyLimitMinor = Number(balance?.monthlyLimitMinor || 0);
  const limitUsedPercent =
    monthlyLimitMinor > 0 ? Math.min(100, Math.round((monthlySpendMinor / monthlyLimitMinor) * 100)) : 0;

  let limitBarColor = 'bg-emerald-500';
  let limitTextColor = 'text-emerald-400';
  if (limitUsedPercent >= 90) {
    limitBarColor = 'bg-rose-500 animate-pulse';
    limitTextColor = 'text-rose-400 font-bold';
  } else if (limitUsedPercent >= 80) {
    limitBarColor = 'bg-amber-500';
    limitTextColor = 'text-amber-400 font-semibold';
  }

  const totalTxCount = analytics?.summary?.totalTransactions ?? 0;
  const successRate = analytics?.summary?.transactionSuccessRate;
  const totalMeteredUnits = (analytics?.resourceBreakdown || []).reduce((acc, item) => acc + item.totalUnits, 0);
  const balanceVal = Number(balance?.balanceMinor || 0);
  const isNegative = balanceVal < 0;

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {/* 1. Current Account Balance */}
      <div className="relative overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg backdrop-blur-sm">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">Ledger Balance</span>
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
            <Wallet className="h-4 w-4" />
          </div>
        </div>
        <div className="mt-3">
          {balanceError ? (
            <div className="space-y-1">
              <span
                title={formatApiError(balanceError, 'Failed to fetch ledger balance')}
                className="text-rose-400 text-xs font-medium flex items-center gap-1.5 py-1"
              >
                <AlertCircle className="h-4 w-4 shrink-0" /> Sync Error
              </span>
              <button
                type="button"
                onClick={() => refetchBalance()}
                className="text-[11px] font-medium text-indigo-400 hover:text-indigo-300 underline"
              >
                Retry sync
              </button>
            </div>
          ) : isLoading ? (
            <div className="h-8 w-28 rounded-lg bg-slate-800 animate-pulse" />
          ) : (
            <div className="flex items-baseline gap-2 flex-wrap">
              <span className="text-2xl font-bold tracking-tight text-white font-mono">
                {formatCurrency(balance?.balanceMinor, currency)}
              </span>
              <span
                className={`inline-flex items-center text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
                  isNegative
                    ? 'bg-rose-500/10 text-rose-400 border-rose-500/20'
                    : 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                }`}
              >
                {isNegative ? (
                  <>
                    <ArrowDownRight className="h-3 w-3 mr-0.5" /> DEBIT
                  </>
                ) : (
                  <>
                    <ArrowUpRight className="h-3 w-3 mr-0.5" /> CREDIT
                  </>
                )}
              </span>
            </div>
          )}
          <p className="mt-1.5 text-xs text-slate-400">
            {balanceError
              ? formatApiError(balanceError, 'Failed to fetch ledger balance')
              : 'Double-entry posted account balance'}
          </p>
        </div>
        {isBalanceFetching && !isBalanceLoading && (
          <div className="absolute top-2 right-2">
            <RefreshCw className="h-3 w-3 animate-spin text-slate-500" />
          </div>
        )}
      </div>

      {/* 2. Available Credit Buffer */}
      <div className="relative overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg backdrop-blur-sm">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">Available Buffer</span>
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
            <ShieldCheck className="h-4 w-4" />
          </div>
        </div>
        <div className="mt-3">
          {balanceError ? (
            <span className="text-rose-400 text-xs font-medium flex items-center gap-1.5 py-1">
              <AlertCircle className="h-4 w-4 shrink-0" /> Unavailable
            </span>
          ) : isLoading ? (
            <div className="h-8 w-28 rounded-lg bg-slate-800 animate-pulse" />
          ) : (
            <div className="text-2xl font-bold tracking-tight text-white font-mono">
              {formatCurrency(balance?.availableMinor, currency)}
            </div>
          )}
          <p className="mt-1.5 text-xs text-slate-400">
            Balance + {formatCurrency(balance?.creditLimitMinor, currency)} credit limit
          </p>
        </div>
      </div>

      {/* 3. Monthly Spend & Quota Warning */}
      <div className="relative overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg backdrop-blur-sm">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">Monthly Quota</span>
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-500/10 text-amber-400 border border-amber-500/20">
            <Gauge className="h-4 w-4" />
          </div>
        </div>
        <div className="mt-3">
          {balanceError ? (
            <span className="text-rose-400 text-xs font-medium flex items-center gap-1.5 py-1">
              <AlertCircle className="h-4 w-4 shrink-0" /> Unavailable
            </span>
          ) : isLoading ? (
            <div className="h-8 w-28 rounded-lg bg-slate-800 animate-pulse" />
          ) : (
            <div className="flex items-baseline justify-between">
              <span className="text-2xl font-bold tracking-tight text-white font-mono">
                {formatCurrency(balance?.currentMonthSpendMinor, currency)}
              </span>
              <span className={`text-xs font-mono ${limitTextColor}`}>{limitUsedPercent}%</span>
            </div>
          )}
          {/* Progress Bar */}
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full transition-all duration-500 rounded-full ${limitBarColor}`}
              style={{ width: `${limitUsedPercent}%` }}
            />
          </div>
          <div className="mt-1.5 flex justify-between text-[11px] text-slate-400">
            <span>{balance?.currentMonth || 'Current month'}</span>
            <span>Limit: {formatCurrency(balance?.monthlyLimitMinor, currency)}</span>
          </div>
        </div>
      </div>

      {/* 4. Usage Volume & Ledger Health */}
      <div className="relative overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg backdrop-blur-sm">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Usage & Health ({range.toUpperCase()})
          </span>
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-cyan-500/10 text-cyan-400 border border-cyan-500/20">
            <Activity className="h-4 w-4" />
          </div>
        </div>
        <div className="mt-3">
          {analyticsError ? (
            <div className="space-y-1">
              <span
                title={formatApiError(analyticsError, 'Failed to fetch usage analytics')}
                className="text-rose-400 text-xs font-medium flex items-center gap-1.5 py-1"
              >
                <AlertCircle className="h-4 w-4 shrink-0" /> Unavailable
              </span>
              <button
                type="button"
                onClick={() => refetchAnalytics()}
                className="text-[11px] font-medium text-indigo-400 hover:text-indigo-300 underline"
              >
                Retry analytics
              </button>
            </div>
          ) : isLoading ? (
            <div className="h-8 w-28 rounded-lg bg-slate-800 animate-pulse" />
          ) : (
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-2xl font-bold tracking-tight text-white font-mono">
                {totalMeteredUnits.toLocaleString()} <span className="text-xs font-normal text-slate-400">units</span>
              </span>
              <span className="text-xs font-mono text-cyan-400 font-semibold">
                {successRate !== undefined ? `${successRate}% ok` : '—'}
              </span>
            </div>
          )}
          <p className="mt-1.5 text-xs text-slate-400">
            {analyticsError
              ? formatApiError(analyticsError, 'Failed to load usage summary')
              : `${formatCurrency(analytics?.summary?.totalSpendMinor, currency)} across ${totalTxCount} txns`}
          </p>
        </div>
        {isAnalyticsFetching && !isAnalyticsLoading && (
          <div className="absolute top-2 right-2">
            <RefreshCw className="h-3 w-3 animate-spin text-slate-500" />
          </div>
        )}
      </div>
    </div>
  );
};
