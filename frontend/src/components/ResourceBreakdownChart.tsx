import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';
import { usageApi } from '../api/apiClient';
import { formatCurrency, formatApiError } from '../utils/format';
import { PieChart, Pie, Cell, ResponsiveContainer, Tooltip } from 'recharts';
import { Layers, Database, AlertCircle, RefreshCw } from 'lucide-react';

const RESOURCE_COLORS: Record<string, string> = {
  api_calls: '#6366f1',
  compute_minutes: '#06b6d4',
  storage_gb: '#10b981',
  ai_tokens: '#a855f7',
  bandwidth_egress: '#f59e0b',
  network_egress_gb: '#f43f5e',
};

const DEFAULT_COLORS = ['#6366f1', '#06b6d4', '#10b981', '#a855f7', '#f59e0b', '#ec4899'];

interface ResourceBreakdownChartProps {
  range: '7d' | '30d' | '12m';
}

export const ResourceBreakdownChart: React.FC<ResourceBreakdownChartProps> = ({ range }) => {
  const { currentOrg } = useAuth();
  const orgId = currentOrg?.id;

  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['analytics', orgId, range],
    queryFn: () => usageApi.getAnalytics(range),
    enabled: !!orgId,
    refetchInterval: 30000,
  });

  const currency = data?.summary?.currency || 'USD';
  const rawBreakdown = data?.resourceBreakdown || [];

  const chartData = rawBreakdown.map((item, index) => ({
    name: item.resource.replace(/_/g, ' '),
    rawName: item.resource,
    units: item.totalUnits,
    costMinor: Number(item.totalCostMinor || 0),
    cost: Number(item.totalCostMinor || 0) / 100,
    percentage: item.percentage,
    color: RESOURCE_COLORS[item.resource] || DEFAULT_COLORS[index % DEFAULT_COLORS.length],
  }));

  const totalUnits = chartData.reduce((sum, item) => sum + item.units, 0);
  const totalCostMinor = chartData.reduce((sum, item) => sum + item.costMinor, 0);

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg backdrop-blur-sm h-full flex flex-col justify-between">
      <div>
        <div className="flex items-center justify-between mb-1">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-cyan-400" />
            <h3 className="text-sm font-semibold text-white">Resource Spend Breakdown</h3>
          </div>
          {isFetching && !isLoading && (
            <RefreshCw className="h-3 w-3 animate-spin text-slate-500" />
          )}
        </div>
        <p className="text-xs text-slate-400 mb-4">
          Metered service distribution ({range.toUpperCase()})
        </p>
      </div>

      {error ? (
        <div className="flex h-56 flex-col items-center justify-center text-xs text-rose-400 gap-2 text-center px-4">
          <AlertCircle className="h-7 w-7 text-rose-500" />
          <span className="font-medium">
            Failed to load breakdown: {formatApiError(error, 'Unable to load resource breakdown')}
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
        <div className="flex h-56 flex-col items-center justify-center text-xs text-slate-500 gap-2">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-cyan-500 border-t-transparent" />
          <span>Loading resource breakdown...</span>
        </div>
      ) : chartData.length === 0 ? (
        <div className="flex h-56 flex-col items-center justify-center text-xs text-slate-500 text-center px-4">
          <Database className="h-8 w-8 text-slate-600 mb-2" />
          <span>No resource usage logged in the {range.toUpperCase()} window</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2 gap-4 items-center">
          {/* Donut Chart */}
          <div className="h-48 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={chartData}
                  cx="50%"
                  cy="50%"
                  innerRadius={52}
                  outerRadius={76}
                  paddingAngle={4}
                  dataKey="cost"
                >
                  {chartData.map((entry, index) => (
                    <Cell key={`cell-${index}`} fill={entry.color} stroke="#0f172a" strokeWidth={2} />
                  ))}
                </Pie>
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0f172a',
                    borderColor: '#334155',
                    borderRadius: '0.75rem',
                    fontSize: '12px',
                    boxShadow: '0 20px 25px -5px rgb(0 0 0 / 0.5)',
                  }}
                  formatter={(val: number, _name, item) => [
                    `${formatCurrency(Math.round(val * 100), currency)} (${item?.payload?.percentage ?? 0}%)`,
                    item?.payload?.name || 'Cost',
                  ]}
                />
              </PieChart>
            </ResponsiveContainer>
          </div>

          {/* Legend / Table */}
          <div className="space-y-2.5">
            {chartData.map((item) => (
              <div key={item.rawName} className="space-y-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 truncate">
                    <div
                      className="h-2.5 w-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: item.color }}
                    />
                    <span className="font-medium text-slate-300 capitalize truncate">{item.name}</span>
                  </div>
                  <span className="font-mono font-medium text-white shrink-0">
                    {formatCurrency(item.costMinor, currency)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[10px] font-mono text-slate-400 pl-4">
                  <span>{item.units.toLocaleString()} units</span>
                  <span>{item.percentage}%</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mt-4 pt-3 border-t border-slate-800 text-[11px] text-slate-400 flex justify-between font-mono">
        <span>{totalUnits.toLocaleString()} total units</span>
        <span>{formatCurrency(totalCostMinor, currency)}</span>
      </div>
    </div>
  );
};
