import { useState } from 'react';
import { useQuery, useQueryClient, useIsFetching } from '@tanstack/react-query';
import { useAuth } from './context/AuthContext';
import { SocketProvider } from './context/SocketContext';
import { systemApi } from './api/apiClient';
import { Navbar } from './components/Navbar';
import { AlertsBanner } from './components/AlertsBanner';
import { KpiCards } from './components/KpiCards';
import { BillingSummaryCard } from './components/BillingSummaryCard';
import { SpendChart, AnalyticsTimeRange } from './components/SpendChart';
import { ResourceBreakdownChart } from './components/ResourceBreakdownChart';
import { LiveLedgerFeed } from './components/LiveLedgerFeed';
import { UsageMeterForm } from './components/UsageMeterForm';
import { AuthForms } from './components/AuthForms';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Shield, Lock, RefreshCw, Building2, AlertTriangle } from 'lucide-react';

export default function App() {
  const { user, accessToken, currentOrg, isLoading } = useAuth();
  const queryClient = useQueryClient();
  const isFetchingAny = useIsFetching() > 0;
  const [range, setRange] = useState<AnalyticsTimeRange>('30d');

  const { data: readiness, refetch: refetchReadiness } = useQuery({
    queryKey: ['systemReadiness'],
    queryFn: systemApi.getReadiness,
    enabled: Boolean(user && accessToken && currentOrg),
    refetchInterval: 30000,
    retry: false,
  });

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-100">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
          <span className="text-xs font-mono text-slate-400">Loading LedgerGuard session...</span>
        </div>
      </div>
    );
  }

  if (!user || !accessToken || !currentOrg) {
    return <AuthForms />;
  }

  const handleRefreshAll = () => {
    queryClient.invalidateQueries();
  };

  return (
    <ErrorBoundary>
      <SocketProvider>
        <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col antialiased">
        {/* Navigation Bar */}
        <Navbar />

        {/* Dashboard Content */}
        <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
          {/* Organization Analytics Toolbar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-2xl border border-slate-800/80 bg-slate-900/60 px-4 py-3">
            <div className="flex items-center gap-2.5 text-xs">
              <Building2 className="h-4 w-4 text-indigo-400 shrink-0" />
              <span className="font-semibold text-white">{currentOrg.name}</span>
              <span className="hidden sm:inline text-slate-500 font-mono">({currentOrg.slug})</span>
              <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-mono text-slate-300 border border-slate-700/60">
                {currentOrg.role}
              </span>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              {/* Quick Section Navigation */}
              <nav aria-label="Dashboard sections" className="hidden md:flex items-center gap-1 rounded-lg bg-slate-900/90 p-0.5 border border-slate-800">
                <a
                  href="#overview"
                  className="rounded-md px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800 hover:text-white transition-colors"
                >
                  Overview
                </a>
                <a
                  href="#analytics"
                  className="rounded-md px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800 hover:text-white transition-colors"
                >
                  Analytics
                </a>
                <a
                  href="#ledger"
                  className="rounded-md px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800 hover:text-white transition-colors"
                >
                  Usage & Ledger
                </a>
              </nav>

              <div className="flex items-center rounded-lg bg-slate-800 p-0.5 border border-slate-700/60">
                {(['7d', '30d', '12m'] as AnalyticsTimeRange[]).map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => setRange(r)}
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

              <button
                type="button"
                onClick={handleRefreshAll}
                disabled={isFetchingAny}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/70 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition-colors disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isFetchingAny ? 'animate-spin' : ''}`} />
                <span>{isFetchingAny ? 'Syncing...' : 'Refresh All'}</span>
              </button>
            </div>
          </div>

          {/* Backend Service Connectivity & Readiness Warning */}
          {readiness && readiness.status !== 'ready' && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-950/30 px-4 py-3 text-xs text-amber-200">
              <div className="flex items-start sm:items-center gap-2.5">
                <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
                <span>
                  {readiness.status === 'unreachable'
                    ? 'Backend API is currently unreachable. Real-time billing updates may be delayed.'
                    : readiness.status === 'shutting_down'
                    ? 'Backend API is draining active connections for maintenance or restart.'
                    : `System degraded — MongoDB: ${readiness.checks.mongodb}, Redis: ${readiness.checks.redis}${
                        readiness.degradedReasons?.length ? ` (${readiness.degradedReasons.join(', ')})` : ''
                      }.`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  refetchReadiness();
                  handleRefreshAll();
                }}
                className="self-start sm:self-auto rounded-lg border border-amber-500/40 bg-amber-900/40 px-3 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-900/70 transition-colors"
              >
                Recheck Health
              </button>
            </div>
          )}

          {/* Real-time Alerts Banner */}
          <AlertsBanner />

          {/* Key Metric KPI Cards */}
          <section id="overview" className="scroll-mt-20 space-y-6">
            <KpiCards range={range} />
            <BillingSummaryCard range={range} />
          </section>

          {/* Analytics & Trend Charts Grid */}
          <section id="analytics" className="scroll-mt-20 grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2">
              <SpendChart range={range} onRangeChange={setRange} />
            </div>
            <div className="lg:col-span-1">
              <ResourceBreakdownChart range={range} />
            </div>
          </section>

          {/* Ledger & Usage Engine Row */}
          <section id="ledger" className="scroll-mt-20 grid grid-cols-1 lg:grid-cols-2 gap-6">
            <UsageMeterForm />
            <LiveLedgerFeed />
          </section>
        </main>

        {/* Footer */}
        <footer className="border-t border-slate-900 bg-slate-950/60 py-6 mt-12">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-500">
            <div className="flex items-center gap-2">
              <Shield className="h-4 w-4 text-indigo-400" />
              <span>LedgerGuard Engine • Multi-Tenant Zero-Knowledge Billing System</span>
            </div>
            <div className="flex items-center gap-4 font-mono text-[11px]">
              <span className="flex items-center gap-1 text-slate-400">
                <Lock className="h-3 w-3 text-emerald-400" /> RSA-SHA256 Signed
              </span>
              <span>Node.js 24 LTS</span>
              <span className="text-emerald-400">ACID Transactions</span>
            </div>
          </div>
        </footer>
      </div>
    </SocketProvider>
    </ErrorBoundary>
  );
}
