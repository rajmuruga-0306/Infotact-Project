import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';
import { usageApi } from '../api/apiClient';
import { formatCurrency, formatApiError } from '../utils/format';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import { TrendingUp, Calendar, AlertCircle, RefreshCw } from 'lucide-react';

export type AnalyticsTimeRange = '7d' | '30d' | '12m';

interface SpendChartProps {
  range: AnalyticsTimeRange;
  onRangeChange: (range: AnalyticsTimeRange) => void;
}

export const SpendChart: React.FC<SpendChartProps> = ({ range, onRangeChange }) => {
  const { currentOrg } = useAuth();
  const orgId = currentOrg?.id;

  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['analytics', orgId, range],
    queryFn: () => usageApi.getAnalytics(range),
    enabled: !!orgId,
    refetchInterval: 30000,
  });

  const currency = data?.summary?.currency || 'USD';
  const chartData = (data?.spendOverTime || []).map((point) => ({
    date: point.date,
    spend: Number(point.spendMinor) / 100,
    count: point.count,
  }));

  const totalPeriodSpendMinor = data?.summary?.totalSpendMinor ?? 0;

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg backdrop-blur-sm h-full flex flex-col justify-between">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
        <div>
          <div className="flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-indigo-400" />
            <h3 className="text-sm font-semibold text-white">Spend & Billing Trends</h3>
            {isFetching && !isLoading && (
              <RefreshCw className="h-3 w-3 animate-spin text-slate-500" />
            )}
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            Net posted spend ({range.toUpperCase()}):{' '}
            <span className="font-mono font-medium text-slate-200">
              {isLoading ? '...' : formatCurrency(totalPeriodSpendMinor, currency)}
            </span>{' '}
            <span className="text-slate-500">
              ({data?.summary?.totalTransactions ?? 0} transactions)
            </span>
          </p>
        </div>

        {/* Range Selector */}
        <div className="flex items-center rounded-lg bg-slate-800 p-0.5 border border-slate-700/60 self-start sm:self-auto">
          {(['7d', '30d', '12m'] as AnalyticsTimeRange[]).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => onRangeChange(r)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                range === r
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {r.toUpperCase()}
            </button>
          ))}
        </div>
      </div>

      {/* Chart Canvas */}
      <div className="h-64 w-full">
        {error ? (
          <div className="flex h-full flex-col items-center justify-center text-xs text-rose-400 gap-2 text-center px-4">
            <AlertCircle className="h-7 w-7 text-rose-500" />
            <span className="font-medium">
              Failed to load analytics: {formatApiError(error, 'Unable to load spend analytics')}
            </span>
            <button
              type="button"
              onClick={() => refetch()}
              className="mt-1 rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition-colors"
            >
              Retry
            </button>
          </div>
        ) : isLoading ? (
          <div className="flex h-full flex-col items-center justify-center text-xs text-slate-500 gap-2">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
            <span>Loading billing & spend analytics...</span>
          </div>
        ) : chartData.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-xs text-slate-500 text-center px-4">
            <Calendar className="h-8 w-8 text-slate-600 mb-2" />
            <span>No posted charge data available for the {range.toUpperCase()} period</span>
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={chartData} margin={{ top: 10, right: 10, left: -15, bottom: 0 }}>
              <defs>
                <linearGradient id="spendGradient" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#6366f1" stopOpacity={0.4} />
                  <stop offset="95%" stopColor="#6366f1" stopOpacity={0.0} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="#334155" opacity={0.4} />
              <XAxis
                dataKey="date"
                stroke="#64748b"
                fontSize={11}
                tickLine={false}
                tickFormatter={(val: string) => {
                  if (range === '12m') return val;
                  const parts = val.split('-');
                  return parts.length >= 3 ? `${parts[1]}/${parts[2]}` : val;
                }}
              />
              <YAxis
                stroke="#64748b"
                fontSize={11}
                tickLine={false}
                axisLine={false}
                tickFormatter={(val: number) =>
                  new Intl.NumberFormat('en-US', {
                    style: 'currency',
                    currency: currency || 'USD',
                    maximumFractionDigits: 0,
                  }).format(val)
                }
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#0f172a',
                  borderColor: '#334155',
                  borderRadius: '0.75rem',
                  fontSize: '12px',
                  boxShadow: '0 20px 25px -5px rgb(0 0 0 / 0.5)',
                }}
                formatter={(val: number, _name, item) => [
                  `${formatCurrency(Math.round(val * 100), currency)} (${item?.payload?.count ?? 0} txns)`,
                  'Spend',
                ]}
                labelFormatter={(label) => `Period: ${label}`}
              />
              <Area
                type="monotone"
                dataKey="spend"
                stroke="#6366f1"
                strokeWidth={2}
                fillOpacity={1}
                fill="url(#spendGradient)"
              />
            </AreaChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  );
};
