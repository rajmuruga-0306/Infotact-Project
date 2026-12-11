import React, { useState, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import { ledgerApi, usageApi } from '../api/apiClient';
import { formatCurrency, formatDateTime, formatApiError } from '../utils/format';
import { Transaction, LedgerEntry, UsageRecord, AuditLog } from '@ledgerguard/shared';
import {
  ListFilter,
  CheckCircle2,
  XCircle,
  Clock,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  RefreshCw,
  Hash,
  AlertCircle,
  ShieldCheck,
} from 'lucide-react';

type FeedTab = 'transactions' | 'usageRecords' | 'auditLogs';

export const LiveLedgerFeed: React.FC = () => {
  const { currentOrg } = useAuth();
  const orgId = currentOrg?.id;
  const { lastEvent } = useSocket();

  const [activeTab, setActiveTab] = useState<FeedTab>('transactions');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Pagination & Filter States
  const [txPage, setTxPage] = useState(1);
  const [txStatus, setTxStatus] = useState<string>('');
  const [txType, setTxType] = useState<string>('');

  const [usagePage, setUsagePage] = useState(1);
  const [usageBilled, setUsageBilled] = useState<'all' | 'true' | 'false'>('all');

  const [auditPage, setAuditPage] = useState(1);

  // Reset tenant-local pagination, filters, and expanded row when organization changes
  useEffect(() => {
    setExpandedId(null);
    setTxPage(1);
    setTxStatus('');
    setTxType('');
    setUsagePage(1);
    setUsageBilled('all');
    setAuditPage(1);
  }, [orgId]);

  const {
    data: txData,
    isLoading: isTxLoading,
    error: txError,
    refetch: refetchTx,
    isFetching: isTxFetching,
  } = useQuery({
    queryKey: ['transactions', orgId, txPage, txStatus, txType],
    queryFn: () =>
      ledgerApi.getTransactions({
        page: txPage,
        limit: 10,
        ...(txStatus ? { status: txStatus } : {}),
        ...(txType ? { type: txType } : {}),
      }),
    enabled: !!orgId,
    refetchInterval: 15000,
  });

  const {
    data: usageData,
    isLoading: isUsageLoading,
    error: usageError,
    refetch: refetchUsage,
    isFetching: isUsageFetching,
  } = useQuery({
    queryKey: ['usageRecords', orgId, usagePage, usageBilled],
    queryFn: () =>
      usageApi.getUsageRecords({
        page: usagePage,
        limit: 10,
        ...(usageBilled !== 'all' ? { billed: usageBilled === 'true' } : {}),
      }),
    enabled: !!orgId,
    refetchInterval: 15000,
  });

  const {
    data: auditData,
    isLoading: isAuditLoading,
    error: auditError,
    refetch: refetchAudit,
    isFetching: isAuditFetching,
  } = useQuery({
    queryKey: ['auditLogs', orgId, auditPage],
    queryFn: () => usageApi.getAuditLogs({ page: auditPage, limit: 10 }),
    enabled: !!orgId && activeTab === 'auditLogs',
    refetchInterval: 30000,
  });

  const {
    data: txDetailData,
    isLoading: isTxDetailLoading,
    error: txDetailError,
    refetch: refetchTxDetail,
  } = useQuery({
    queryKey: ['transactionDetail', orgId, expandedId],
    queryFn: () => ledgerApi.getTransactionById(expandedId!),
    enabled: !!orgId && !!expandedId && activeTab === 'transactions',
  });

  const expandedEntries: LedgerEntry[] = txDetailData?.entries || [];

  const transactions: Transaction[] = txData?.transactions || [];
  const txPagination = txData?.pagination || { page: txPage, limit: 10, total: 0, totalPages: 1 };

  const usageRecords: UsageRecord[] = usageData?.records || [];
  const usagePagination = usageData?.pagination || { page: usagePage, limit: 10, total: 0, totalPages: 1 };

  const auditLogs: AuditLog[] = auditData?.logs || [];
  const auditPagination = auditData?.pagination || { page: auditPage, limit: 10, total: 0, totalPages: 1 };

  const isFetching = isTxFetching || isUsageFetching || isAuditFetching;

  const toggleExpand = (id: string) => {
    setExpandedId((prev) => (prev === id ? null : id));
  };

  const handleRefresh = () => {
    if (activeTab === 'transactions') refetchTx();
    else if (activeTab === 'usageRecords') refetchUsage();
    else refetchAudit();
  };

  const renderPagination = (
    page: number,
    totalPages: number,
    totalItems: number,
    onPageChange: (nextPage: number) => void
  ) => (
    <div className="mt-4 pt-3 border-t border-slate-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] text-slate-400">
      <span>
        Showing page <span className="font-mono text-slate-200">{page}</span> of{' '}
        <span className="font-mono text-slate-200">{totalPages}</span> ({totalItems} total entries)
      </span>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => onPageChange(Math.max(1, page - 1))}
          disabled={page <= 1 || isFetching}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-700/70 bg-slate-800/70 px-2.5 py-1 text-slate-300 hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
          Prev
        </button>
        <button
          type="button"
          onClick={() => onPageChange(Math.min(totalPages, page + 1))}
          disabled={page >= totalPages || isFetching}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-700/70 bg-slate-800/70 px-2.5 py-1 text-slate-300 hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          Next
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg backdrop-blur-sm">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
        <div>
          <div className="flex items-center gap-2">
            <ListFilter className="h-4 w-4 text-indigo-400" />
            <h3 className="text-sm font-semibold text-white">
              {activeTab === 'transactions'
                ? 'Historical Ledger & Live Feed'
                : activeTab === 'usageRecords'
                ? 'Historical Metered Usage'
                : 'Tenant Security & Billing Audit Trail'}
            </h3>
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            {activeTab === 'transactions'
              ? 'Cryptographically sealed and balanced journal entries'
              : activeTab === 'usageRecords'
              ? 'Metered resource consumption and settlement state'
              : 'Immutable organization audit logs'}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {/* Tab Switcher */}
          <div className="flex items-center rounded-lg bg-slate-800 p-0.5 border border-slate-700/60">
            <button
              type="button"
              onClick={() => setActiveTab('transactions')}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                activeTab === 'transactions'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Transactions
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('usageRecords')}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                activeTab === 'usageRecords'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Metered Usage
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('auditLogs')}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                activeTab === 'auditLogs'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Audit Trail
            </button>
          </div>

          {lastEvent && (
            <span className="hidden xl:inline-flex items-center text-[10px] text-emerald-400 font-mono bg-emerald-950/40 border border-emerald-500/20 px-2 py-0.5 rounded">
              ⚡ {lastEvent.name}
            </span>
          )}
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isFetching}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-700/60 text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            title="Refresh feed"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Contextual Filters */}
      {activeTab === 'transactions' && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
          <select
            aria-label="Filter by transaction status"
            value={txStatus}
            onChange={(e) => {
              setTxStatus(e.target.value);
              setTxPage(1);
            }}
            className="rounded-lg border border-slate-700/80 bg-slate-950 px-2.5 py-1 text-xs text-slate-300 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All Statuses</option>
            <option value="POSTED">POSTED</option>
            <option value="FAILED">FAILED</option>
            <option value="ROLLED_BACK">ROLLED_BACK</option>
            <option value="PENDING">PENDING</option>
          </select>

          <select
            aria-label="Filter by transaction type"
            value={txType}
            onChange={(e) => {
              setTxType(e.target.value);
              setTxPage(1);
            }}
            className="rounded-lg border border-slate-700/80 bg-slate-950 px-2.5 py-1 text-xs text-slate-300 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All Types</option>
            <option value="charge">Charge</option>
            <option value="refund">Refund</option>
          </select>
        </div>
      )}

      {activeTab === 'usageRecords' && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
          <select
            aria-label="Filter by billing status"
            value={usageBilled}
            onChange={(e) => {
              setUsageBilled(e.target.value as 'all' | 'true' | 'false');
              setUsagePage(1);
            }}
            className="rounded-lg border border-slate-700/80 bg-slate-950 px-2.5 py-1 text-xs text-slate-300 focus:border-indigo-500 focus:outline-none"
          >
            <option value="all">All Billing States</option>
            <option value="true">Billed Only</option>
            <option value="false">Unbilled Buffer Only</option>
          </select>
        </div>
      )}

      {activeTab === 'transactions' ? (
        <>
          {txError ? (
            <div className="py-12 flex flex-col items-center justify-center text-xs text-rose-400 gap-2">
              <AlertCircle className="h-6 w-6 text-rose-500" />
              <span>
                Failed to load ledger transactions: {formatApiError(txError)}
              </span>
              <button
                type="button"
                onClick={() => refetchTx()}
                className="mt-1 rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition-colors"
              >
                Retry
              </button>
            </div>
          ) : isTxLoading ? (
            <div className="py-12 flex flex-col items-center justify-center text-xs text-slate-500 gap-2">
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
              <span>Loading ledger feed...</span>
            </div>
          ) : transactions.length === 0 ? (
            <div className="py-12 flex flex-col items-center justify-center gap-2 text-center text-xs text-slate-500">
              <span>No transactions match the selected filters.</span>
              {(txStatus || txType) && (
                <button
                  type="button"
                  onClick={() => {
                    setTxStatus('');
                    setTxType('');
                    setTxPage(1);
                  }}
                  className="rounded-md border border-slate-700 bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition-colors"
                >
                  Clear Filters
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    <tr>
                      <th className="py-3 px-3">Status</th>
                      <th className="py-3 px-3">Resource / Type</th>
                      <th className="py-3 px-3 font-mono">Amount</th>
                      <th className="py-3 px-3">Timestamp</th>
                      <th className="py-3 px-3 text-right">Details</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-mono">
                    {transactions.map((tx) => {
                      const isExpanded = expandedId === tx._id;
                      const isSuccess = tx.status === 'POSTED' || tx.status === 'SUCCEEDED';
                      const isFailed = tx.status === 'FAILED';
                      const isCharge = tx.type === 'charge';

                      return (
                        <React.Fragment key={tx._id}>
                          <tr
                            onClick={() => toggleExpand(tx._id)}
                            className="cursor-pointer hover:bg-slate-800/40 transition-colors"
                          >
                            <td className="py-3 px-3">
                              <div className="flex items-center gap-1.5">
                                {isSuccess && <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />}
                                {isFailed && <XCircle className="h-4 w-4 text-rose-400 shrink-0" />}
                                {!isSuccess && !isFailed && <Clock className="h-4 w-4 text-amber-400 shrink-0" />}
                                <span
                                  className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                                    isSuccess
                                      ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                                      : isFailed
                                      ? 'bg-rose-500/10 text-rose-400 border-rose-500/20'
                                      : 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                                  }`}
                                >
                                  {tx.status}
                                </span>
                              </div>
                            </td>

                            <td className="py-3 px-3 font-sans">
                              <div className="font-medium text-slate-200 capitalize">
                                {tx.resource.replace(/_/g, ' ')}
                              </div>
                              <div className="text-[10px] text-slate-400 uppercase tracking-wider font-mono">
                                {tx.type}
                              </div>
                            </td>

                            <td className="py-3 px-3 font-bold text-white">
                              <span className={isCharge ? 'text-slate-200' : 'text-emerald-400'}>
                                {isCharge ? '-' : '+'}
                                {formatCurrency(tx.amountMinor, tx.currency)}
                              </span>
                            </td>

                            <td className="py-3 px-3 text-[11px] text-slate-400 font-sans whitespace-nowrap">
                              {formatDateTime(tx.createdAt)}
                            </td>

                            <td className="py-3 px-3 text-right">
                              <button
                                type="button"
                                className="text-slate-400 hover:text-white transition-colors"
                                aria-label="Toggle double-entry details"
                              >
                                {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                              </button>
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr className="bg-slate-950/60 font-sans">
                              <td colSpan={5} className="p-4 border-l-2 border-indigo-500">
                                <div className="space-y-3">
                                  <div className="flex items-center justify-between text-xs">
                                    <span className="font-semibold text-white flex items-center gap-1.5">
                                      <Hash className="h-3.5 w-3.5 text-indigo-400" />
                                      Balanced Double-Entry Journal
                                    </span>
                                    <span className="text-[10px] font-mono text-slate-400">TX ID: {tx._id}</span>
                                  </div>

                                  {isTxDetailLoading ? (
                                    <div className="flex items-center gap-2 rounded-lg bg-slate-900 border border-slate-800 p-3 text-xs text-slate-400">
                                      <div className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
                                      <span>Loading double-entry journal lines...</span>
                                    </div>
                                  ) : txDetailError ? (
                                    <div className="flex items-center justify-between gap-2 rounded-lg bg-rose-950/30 border border-rose-500/30 p-2.5 text-xs text-rose-300">
                                      <span>{formatApiError(txDetailError, 'Unable to load journal entries.')}</span>
                                      <button
                                        type="button"
                                        onClick={() => refetchTxDetail()}
                                        className="rounded bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                                      >
                                        Retry
                                      </button>
                                    </div>
                                  ) : expandedEntries.length > 0 ? (
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 font-mono text-[11px]">
                                      {expandedEntries.map((entry) => {
                                        const isDebit = entry.direction === 'DEBIT';
                                        return (
                                          <div
                                            key={entry._id}
                                            className="rounded-lg bg-slate-900 border border-slate-800 p-2.5"
                                          >
                                            <div
                                              className="text-slate-400 text-[10px] uppercase tracking-wider truncate"
                                              title={entry.accountRef}
                                            >
                                              Account: {entry.accountRef}
                                            </div>
                                            <div className="mt-1 flex items-center justify-between">
                                              <span
                                                className={`${isDebit ? 'text-rose-400' : 'text-emerald-400'} font-semibold`}
                                              >
                                                {entry.direction} ({isDebit ? '-' : '+'})
                                              </span>
                                              <span className="text-white font-bold">
                                                {formatCurrency(Number(entry.amountMinor), tx.currency)}
                                              </span>
                                            </div>
                                            <div className="mt-1 text-[10px] text-slate-500">
                                              Balance after: {formatCurrency(Number(entry.balanceAfterMinor), tx.currency)}
                                            </div>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  ) : (
                                    <div className="rounded-lg bg-slate-900 border border-slate-800 p-2.5 text-[11px] text-slate-400">
                                      No persisted double-entry journal lines recorded (status: {tx.status}).
                                    </div>
                                  )}

                                  <div className="rounded-lg bg-slate-900/80 border border-slate-800 p-2 text-[10px] font-mono text-slate-400 space-y-1">
                                    <div>
                                      <span className="text-slate-500">Idempotency-Key:</span>{' '}
                                      <span className="text-slate-300">{tx.idempotencyKey}</span>
                                    </div>
                                    <div className="truncate">
                                      <span className="text-slate-500">Request-Hash:</span>{' '}
                                      <span className="text-slate-300">{tx.requestHash}</span>
                                    </div>
                                    <div>
                                      <span className="text-slate-500">Signature Key ID:</span>{' '}
                                      <span className="text-indigo-300">{tx.signatureKeyId}</span>
                                    </div>
                                    {tx.failureReason && (
                                      <div className="text-rose-400 font-semibold">
                                        <span>Failure Reason:</span> {tx.failureReason}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {renderPagination(txPagination.page, txPagination.totalPages, txPagination.total, setTxPage)}
            </>
          )}
        </>
      ) : activeTab === 'usageRecords' ? (
        <>
          {usageError ? (
            <div className="py-12 flex flex-col items-center justify-center text-xs text-rose-400 gap-2">
              <AlertCircle className="h-6 w-6 text-rose-500" />
              <span>
                Failed to load usage records: {formatApiError(usageError)}
              </span>
              <button
                type="button"
                onClick={() => refetchUsage()}
                className="mt-1 rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition-colors"
              >
                Retry
              </button>
            </div>
          ) : isUsageLoading ? (
            <div className="py-12 flex flex-col items-center justify-center text-xs text-slate-500 gap-2">
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
              <span>Loading usage records...</span>
            </div>
          ) : usageRecords.length === 0 ? (
            <div className="py-12 flex flex-col items-center justify-center gap-2 text-center text-xs text-slate-500">
              <span>No usage records match the selected filters.</span>
              {usageBilled !== 'all' && (
                <button
                  type="button"
                  onClick={() => {
                    setUsageBilled('all');
                    setUsagePage(1);
                  }}
                  className="rounded-md border border-slate-700 bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition-colors"
                >
                  Clear Filters
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    <tr>
                      <th className="py-3 px-3">Billing Status</th>
                      <th className="py-3 px-3">Resource</th>
                      <th className="py-3 px-3 font-mono">Units</th>
                      <th className="py-3 px-3 font-mono">Cost</th>
                      <th className="py-3 px-3">Timestamp</th>
                      <th className="py-3 px-3 text-right">Settlement Link</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-mono">
                    {usageRecords.map((rec) => {
                      const isBilled = rec.billed;
                      return (
                        <tr key={rec._id} className="hover:bg-slate-800/40 transition-colors">
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-1.5">
                              {isBilled ? (
                                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                              ) : (
                                <Clock className="h-4 w-4 text-amber-400 shrink-0" />
                              )}
                              <span
                                className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                                  isBilled
                                    ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                                    : 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                                }`}
                              >
                                {isBilled ? 'BILLED' : 'UNBILLED'}
                              </span>
                            </div>
                          </td>

                          <td className="py-3 px-3 font-sans">
                            <div className="font-medium text-slate-200 capitalize">
                              {rec.resource.replace(/_/g, ' ')}
                            </div>
                          </td>

                          <td className="py-3 px-3 text-slate-300 font-bold">{rec.units.toLocaleString()}</td>

                          <td className="py-3 px-3 font-bold text-white">{formatCurrency(rec.costMinor)}</td>

                          <td className="py-3 px-3 text-[11px] text-slate-400 font-sans whitespace-nowrap">
                            {formatDateTime(rec.ts)}
                          </td>

                          <td className="py-3 px-3 text-right font-sans">
                            {rec.transactionId ? (
                              <span className="text-[10px] font-mono text-indigo-400" title={rec.transactionId}>
                                TX: {rec.transactionId.substring(0, 8)}...
                              </span>
                            ) : (
                              <span className="text-[10px] text-slate-500 italic">Accrued in buffer</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {renderPagination(usagePagination.page, usagePagination.totalPages, usagePagination.total, setUsagePage)}
            </>
          )}
        </>
      ) : (
        /* Audit Trail Tab */
        <>
          {auditError ? (
            <div className="py-12 flex flex-col items-center justify-center text-xs text-rose-400 gap-2">
              <AlertCircle className="h-6 w-6 text-rose-500" />
              <span>
                Failed to load audit logs: {formatApiError(auditError)}
              </span>
              <button
                type="button"
                onClick={() => refetchAudit()}
                className="mt-1 rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition-colors"
              >
                Retry
              </button>
            </div>
          ) : isAuditLoading ? (
            <div className="py-12 flex flex-col items-center justify-center text-xs text-slate-500 gap-2">
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
              <span>Loading tenant audit logs...</span>
            </div>
          ) : auditLogs.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500">
              No audit log events recorded for this organization yet.
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    <tr>
                      <th className="py-3 px-3">Outcome</th>
                      <th className="py-3 px-3">Action</th>
                      <th className="py-3 px-3">Request ID</th>
                      <th className="py-3 px-3">Timestamp</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-mono">
                    {auditLogs.map((log) => (
                      <tr key={log._id} className="hover:bg-slate-800/40 transition-colors">
                        <td className="py-3 px-3">
                          <span
                            className={`inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                              log.outcome === 'SUCCESS'
                                ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                                : log.outcome === 'BLOCKED'
                                ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                                : 'bg-rose-500/10 text-rose-400 border-rose-500/20'
                            }`}
                          >
                            <ShieldCheck className="h-3 w-3" />
                            {log.outcome}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-slate-200 font-semibold">{log.action}</td>
                        <td className="py-3 px-3 text-slate-400 text-[11px]">{log.requestId}</td>
                        <td className="py-3 px-3 text-[11px] text-slate-400 font-sans whitespace-nowrap">
                          {formatDateTime(log.ts)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {renderPagination(auditPagination.page, auditPagination.totalPages, auditPagination.total, setAuditPage)}
            </>
          )}
        </>
      )}
    </div>
  );
};
