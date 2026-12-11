import React, { useState, useRef, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';
import { usageApi } from '../api/apiClient';
import { formatCurrency, formatApiError, validateUsageUnits } from '../utils/format';
import { Play, Sparkles, Layers, CheckCircle, AlertCircle, ArrowRight, X } from 'lucide-react';

interface Tier {
  upToUnits: number | null;
  unitPriceMinor: number | string;
}

const FALLBACK_RESOURCES = [
  { resource: 'api_calls', label: 'API Calls (Graduated Tier)' },
  { resource: 'compute_minutes', label: 'Compute Minutes (CPU/RAM)' },
  { resource: 'storage_gb', label: 'Storage GB (Disk Usage)' },
  { resource: 'bandwidth_egress', label: 'Bandwidth Egress (GB)' },
  { resource: 'ai_tokens', label: 'AI Tokens (LLM Inference)' },
];

export const UsageMeterForm: React.FC = () => {
  const { currentOrg } = useAuth();
  const orgId = currentOrg?.id;
  const queryClient = useQueryClient();

  const [resource, setResource] = useState<string>('api_calls');
  const [units, setUnits] = useState<number>(2500);
  const [settleImmediately, setSettleImmediately] = useState<boolean>(true);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const actionLockRef = useRef(false);

  // Clear previous tenant notification banner when switching organizations
  useEffect(() => {
    setFeedback(null);
  }, [orgId]);

  // Fetch active graduated pricing plans scoped to organization
  const {
    data: pricingData,
    isLoading: isPricingLoading,
    error: pricingError,
    refetch: refetchPricing,
  } = useQuery({
    queryKey: ['pricingPlans', orgId],
    queryFn: usageApi.getPricingPlans,
    enabled: !!orgId,
    staleTime: 300000,
  });

  const availablePlans = pricingData?.plans || [];
  const selectedPlan = availablePlans.find((p) => p.resource === resource);
  const currency = selectedPlan?.currency || 'USD';

  // Calculate live client-side graduated pricing preview from server tiers
  const calculatePreview = (inputUnits: number, tiers: Tier[] = []) => {
    let remaining = inputUnits;
    let totalCostMinor = 0;
    const breakdown: Array<{ tierIndex: number; units: number; price: number; costMinor: number }> = [];

    let previousBound = 0;
    for (let i = 0; i < tiers.length; i++) {
      const tier = tiers[i]!;
      const tierLimit = tier.upToUnits;
      const tierCapacity = tierLimit === null ? Infinity : tierLimit - previousBound;
      const unitsInTier = Math.min(Math.max(0, remaining), tierCapacity);
      const unitPrice = Number(tier.unitPriceMinor);
      const tierCostMinor = unitsInTier * unitPrice;

      if (unitsInTier > 0) {
        breakdown.push({
          tierIndex: i + 1,
          units: unitsInTier,
          price: unitPrice / 100,
          costMinor: tierCostMinor,
        });
      }

      totalCostMinor += tierCostMinor;
      remaining -= unitsInTier;
      if (tierLimit !== null) previousBound = tierLimit;
      if (remaining <= 0) break;
    }

    return { totalCostMinor, breakdown };
  };

  const preview = calculatePreview(units, selectedPlan?.tiers as Tier[]);

  const invalidateDashboardQueries = () => {
    queryClient.invalidateQueries({ queryKey: ['balance'] });
    queryClient.invalidateQueries({ queryKey: ['transactions'] });
    queryClient.invalidateQueries({ queryKey: ['analytics'] });
    queryClient.invalidateQueries({ queryKey: ['usageRecords'] });
    queryClient.invalidateQueries({ queryKey: ['auditLogs'] });
  };

  // Mutation: Record usage
  const recordMutation = useMutation({
    mutationFn: async () => {
      setFeedback(null);
      return usageApi.recordUsage({
        resource,
        units,
        settleImmediately,
        metadata: { source: 'dashboard_playground' },
      });
    },
    onSuccess: (data) => {
      invalidateDashboardQueries();

      const costMinor = data.usageRecord?.costMinor ?? 0;
      const isSettled = Boolean(data.usageRecord?.billed || data.transaction);
      const txId = data.transaction?._id?.toString();
      setFeedback({
        type: 'success',
        message: isSettled
          ? `Settled ${formatCurrency(costMinor, currency)} for ${units.toLocaleString()} ${resource} ${
              txId ? `(TX: ${txId.substring(0, 8)}...)` : ''
            }`
          : `Ingested ${units.toLocaleString()} unbilled ${resource} units (${formatCurrency(costMinor, currency)} accrued)`,
      });
    },
    onError: (err: unknown) => {
      setFeedback({
        type: 'error',
        message: formatApiError(err, 'Failed to record usage event'),
      });
    },
    onSettled: () => {
      actionLockRef.current = false;
    },
  });

  // Mutation: Batch settle
  const settleMutation = useMutation({
    mutationFn: async () => {
      setFeedback(null);
      return usageApi.aggregateAndSettle();
    },
    onSuccess: (data) => {
      invalidateDashboardQueries();

      if (data.settledCount === 0) {
        setFeedback({
          type: 'success',
          message: 'No unbilled usage records pending settlement.',
        });
        return;
      }

      const txId = data.transaction?._id?.toString();
      setFeedback({
        type: 'success',
        message: `Settled ${data.settledCount} records totaling ${formatCurrency(data.totalAmountMinor, currency)} ${
          txId ? `(TX: ${txId.substring(0, 8)}...)` : 'in atomic transaction'
        }`,
      });
    },
    onError: (err: unknown) => {
      setFeedback({
        type: 'error',
        message: formatApiError(err, 'Failed to settle unbilled usage'),
      });
    },
    onSettled: () => {
      actionLockRef.current = false;
    },
  });

  const isBusy = recordMutation.isPending || settleMutation.isPending;

  const handleRecordClick = () => {
    if (actionLockRef.current || isBusy) return;
    const validationError = validateUsageUnits(units);
    if (validationError) {
      setFeedback({ type: 'error', message: validationError });
      return;
    }
    actionLockRef.current = true;
    recordMutation.mutate();
  };

  const handleSettleClick = () => {
    if (actionLockRef.current || isBusy) return;
    actionLockRef.current = true;
    settleMutation.mutate();
  };

  const resourceOptions =
    availablePlans.length > 0
      ? availablePlans.map((p) => ({
          resource: p.resource,
          label: `${p.resource.replace(/_/g, ' ')} (${p.pricingModel})`,
        }))
      : FALLBACK_RESOURCES;

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg backdrop-blur-sm">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
        <div>
          <div className="flex items-center gap-2">
            <Play className="h-4 w-4 text-emerald-400" />
            <h3 className="text-sm font-semibold text-white">Usage Ingestion Playground</h3>
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            Meter usage with real-time graduated pricing and RSA-SHA256 request signing
          </p>
        </div>

        <button
          type="button"
          onClick={handleSettleClick}
          disabled={isBusy}
          className="rounded-lg bg-slate-800 border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-750 hover:text-white transition-colors flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed self-start sm:self-auto"
        >
          <Layers className="h-3.5 w-3.5 text-indigo-400" />
          <span>{settleMutation.isPending ? 'Settling...' : 'Batch Settle Unbilled'}</span>
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Resource Selection */}
        <div>
          <label className="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
            Resource Metric
          </label>
          <select
            value={resource}
            disabled={isBusy}
            onChange={(e) => setResource(e.target.value)}
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-medium text-slate-200 capitalize focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:opacity-60"
          >
            {resourceOptions.map((opt) => (
              <option key={opt.resource} value={opt.resource} className="capitalize">
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* Units Input */}
        <div>
          <label className="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
            Usage Quantity (Units)
          </label>
          <input
            type="number"
            min={1}
            max={1000000000}
            step={100}
            disabled={isBusy}
            value={units}
            onChange={(e) => setUnits(Math.max(1, parseInt(e.target.value, 10) || 1))}
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-mono font-medium text-white focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:opacity-60"
          />
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {[100, 1000, 5000, 10000].map((preset) => (
              <button
                key={preset}
                type="button"
                disabled={isBusy}
                onClick={() => setUnits(preset)}
                className={`rounded px-1.5 py-0.5 text-[10px] font-mono border transition-colors disabled:opacity-50 ${
                  units === preset
                    ? 'bg-indigo-600/30 border-indigo-500/50 text-indigo-200'
                    : 'bg-slate-800/70 border-slate-700/60 text-slate-400 hover:text-slate-200'
                }`}
              >
                {preset.toLocaleString()}
              </button>
            ))}
          </div>
        </div>

        {/* Immediate Settlement Toggle */}
        <div className="flex flex-col justify-end">
          <label className="flex items-center gap-2 cursor-pointer mb-2.5">
            <input
              type="checkbox"
              disabled={isBusy}
              checked={settleImmediately}
              onChange={(e) => setSettleImmediately(e.target.checked)}
              className="h-4 w-4 rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-indigo-500 focus:ring-offset-slate-900"
            />
            <span className="text-xs text-slate-300 font-medium">Settle into Ledger Immediately</span>
          </label>

          <button
            type="button"
            onClick={handleRecordClick}
            disabled={isBusy || units <= 0}
            className="w-full flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-md shadow-indigo-600/30 hover:bg-indigo-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Sparkles className="h-4 w-4" />
            <span>{recordMutation.isPending ? 'Signing & Ingesting...' : 'Record & Post Transaction'}</span>
          </button>
        </div>
      </div>

      {/* Live Graduated Tier Pricing Preview */}
      <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/70 p-3.5">
        <div className="flex items-center justify-between text-xs mb-2">
          <span className="font-semibold text-slate-300 flex items-center gap-1.5">
            <Layers className="h-3.5 w-3.5 text-indigo-400" />
            Graduated Tier Preview
          </span>
          <span className="font-mono font-bold text-emerald-400 text-sm">
            {isPricingLoading ? 'Calculating...' : `Est. Cost: ${formatCurrency(preview.totalCostMinor, currency)}`}
          </span>
        </div>

        {pricingError ? (
          <div className="flex items-center justify-between gap-2 text-[11px] text-rose-400">
            <span>{formatApiError(pricingError, 'Unable to load pricing plan tiers from backend.')}</span>
            <button
              type="button"
              onClick={() => refetchPricing()}
              className="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-slate-700 shrink-0"
            >
              Retry
            </button>
          </div>
        ) : isPricingLoading ? (
          <div className="h-8 rounded bg-slate-800/60 animate-pulse" />
        ) : availablePlans.length === 0 ? (
          <p className="text-[11px] text-slate-400">
            No custom pricing tiers configured on backend; default resource metrics are available above.
          </p>
        ) : preview.breakdown.length === 0 ? (
          <p className="text-[11px] text-slate-500">Enter a unit quantity above to calculate cost.</p>
        ) : (
          <div className="space-y-1">
            {preview.breakdown.map((item) => (
              <div key={item.tierIndex} className="flex items-center justify-between text-[11px] font-mono text-slate-400">
                <div className="flex items-center gap-2">
                  <span className="rounded bg-slate-800 px-1 py-0.5 text-[10px] text-slate-300">
                    Tier {item.tierIndex}
                  </span>
                  <span>
                    {item.units.toLocaleString()} units @ ${item.price.toFixed(4)}/unit
                  </span>
                </div>
                <div className="flex items-center gap-1.5 font-medium text-slate-200">
                  <ArrowRight className="h-3 w-3 text-slate-600" />
                  <span>{formatCurrency(item.costMinor, currency)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Result / Error Notification */}
      {feedback && (
        <div
          className={`mt-3 flex items-center justify-between gap-2 rounded-xl border p-3 text-xs ${
            feedback.type === 'success'
              ? 'bg-emerald-950/40 border-emerald-500/30 text-emerald-300'
              : 'bg-rose-950/40 border-rose-500/30 text-rose-300'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {feedback.type === 'success' ? (
              <CheckCircle className="h-4 w-4 shrink-0 text-emerald-400" />
            ) : (
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
            )}
            <span className="leading-snug">{feedback.message}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setFeedback(null)}
            className="rounded p-0.5 opacity-70 hover:opacity-100 transition-opacity shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};
