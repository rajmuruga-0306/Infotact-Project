import { createHash, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import {
  RecordUsageInput,
  BatchRecordUsageInput,
  AggregateAndSettleInput,
  UsageRecordsQueryInput,
  AnalyticsQueryInput,
  AuditLogQueryInput,
  toBigIntMinor,
  serializeMinorUnit,
} from '@ledgerguard/shared';
import { TenantModels } from '../../models/tenant/index.js';
import { IUsageRecord } from '../../models/tenant/UsageRecord.js';
import { ITransaction } from '../../models/tenant/Transaction.js';
import { ledgerService, LedgerService } from '../ledger/ledgerService.js';
import { defaultPricingEngine, PricingEngine } from './pricingEngine.js';
import { acquireDistributedLock, releaseDistributedLock, startLockWatchdog, verifyLockOwnership } from '../../redis/lock.js';
import { getRedisClient } from '../../redis/client.js';
import { broadcastUsageUpdated } from '../../websocket/index.js';

export interface RecordUsageParams {
  input: RecordUsageInput;
  actorId: string;
  orgId: string;
  signatureKeyId: string;
  models: TenantModels;
  requestId: string;
  clientIp: string;
  redisClient?: Redis;
  simulateFailureHeader?: string | undefined;
}

export interface BatchRecordUsageParams {
  input: BatchRecordUsageInput;
  actorId: string;
  orgId: string;
  signatureKeyId: string;
  models: TenantModels;
  requestId: string;
  clientIp: string;
  redisClient?: Redis;
  simulateFailureHeader?: string | undefined;
}

export interface AggregateAndSettleParams {
  input: AggregateAndSettleInput;
  actorId: string;
  orgId: string;
  signatureKeyId: string;
  models: TenantModels;
  requestId: string;
  clientIp: string;
  redisClient?: Redis;
}

export class UsageService {
  constructor(
    private readonly pricingEngine: PricingEngine = defaultPricingEngine,
    private readonly ledger: LedgerService = ledgerService
  ) {}

  /**
   * Computes the cumulative units consumed for a given resource within the current calendar month.
   */
  async getCumulativeMonthlyUnits(models: TenantModels, resource: string): Promise<number> {
    const startOfMonth = new Date();
    startOfMonth.setUTCDate(1);
    startOfMonth.setUTCHours(0, 0, 0, 0);

    const agg = await models.UsageRecord.aggregate([
      {
        $match: {
          resource,
          ts: { $gte: startOfMonth },
        },
      },
      {
        $group: {
          _id: null,
          totalUnits: { $sum: '$units' },
        },
      },
    ]);

    return agg[0]?.totalUnits || 0;
  }

  private assertIdempotencyPayloadMatch(
    existing: IUsageRecord,
    input: RecordUsageInput,
    shouldSettle: boolean
  ): void {
    const costMatches =
      input.costMinor === undefined || existing.costMinor === toBigIntMinor(input.costMinor);

    if (
      existing.resource !== input.resource ||
      existing.units !== input.units ||
      existing.billed !== shouldSettle ||
      !costMatches
    ) {
      throw new Error(
        `IDEMPOTENCY_PAYLOAD_MISMATCH: Idempotency key '${input.idempotencyKey}' was previously used with different parameters (existing resource: ${existing.resource}, units: ${existing.units}, billed: ${existing.billed}; incoming resource: ${input.resource}, units: ${input.units}, settleImmediately: ${shouldSettle})`
      );
    }
  }

  /**
   * Records a single usage event with graduated tiered pricing and optional immediate ledger settlement.
   */
  async recordUsage(params: RecordUsageParams): Promise<{ usageRecord: IUsageRecord; transaction: ITransaction | null }> {
    const { input, actorId, orgId, signatureKeyId, models, requestId, clientIp, redisClient = getRedisClient(), simulateFailureHeader } = params;
    const shouldSettle = input.settleImmediately !== false;

    // 1. Pre-lock Idempotency Check with Payload Immutability Validation
    if (input.idempotencyKey) {
      const existing = await models.UsageRecord.findOne({ idempotencyKey: input.idempotencyKey });
      if (existing) {
        this.assertIdempotencyPayloadMatch(existing, input, shouldSettle);
        let existingTxn: ITransaction | null = null;
        if (existing.transactionId) {
          existingTxn = await models.Transaction.findById(existing.transactionId);
        }
        return { usageRecord: existing, transaction: existingTxn };
      }
    }

    // 2. Concurrency Lock per Tenant Resource to safely serialize cumulative tier threshold transitions
    const meterLockKey = `lock:meter:${orgId}:${input.resource}`;
    const meterLock = await acquireDistributedLock(meterLockKey, 15000, redisClient);

    if (!meterLock.acquired) {
      // Check if an existing record was saved by the winning concurrent thread (post-contest idempotency)
      if (input.idempotencyKey) {
        const postContest = await models.UsageRecord.findOne({ idempotencyKey: input.idempotencyKey });
        if (postContest) {
          this.assertIdempotencyPayloadMatch(postContest, input, shouldSettle);
          let postContestTxn: ITransaction | null = null;
          if (postContest.transactionId) {
            postContestTxn = await models.Transaction.findById(postContest.transactionId);
          }
          return { usageRecord: postContest, transaction: postContestTxn };
        }
      }
      throw new Error(
        `CONCURRENT_METERING_IN_PROGRESS: A metering operation for resource '${input.resource}' in org '${orgId}' is currently in progress`
      );
    }

    // Start active heartbeat watchdog to maintain lock lease across DB and ledger operations
    const watchdog = startLockWatchdog(meterLock.key, meterLock.token, meterLock.ttlMs, undefined, undefined, redisClient);

    try {
      // Post-lock Idempotency re-check (in case record was persisted right before lock acquisition)
      if (input.idempotencyKey) {
        const existingUnderLock = await models.UsageRecord.findOne({ idempotencyKey: input.idempotencyKey });
        if (existingUnderLock) {
          this.assertIdempotencyPayloadMatch(existingUnderLock, input, shouldSettle);
          let existingTxn: ITransaction | null = null;
          if (existingUnderLock.transactionId) {
            existingTxn = await models.Transaction.findById(existingUnderLock.transactionId);
          }
          return { usageRecord: existingUnderLock, transaction: existingTxn };
        }
      }

      // 3. Determine cumulative units in current billing month
      const currentUnits = await this.getCumulativeMonthlyUnits(models, input.resource);

      // 4. Calculate tiered cost
      let costMinor: bigint;
      let rateTierApplied: unknown = null;

      if (input.costMinor !== undefined) {
        costMinor = toBigIntMinor(input.costMinor);
      } else {
        const calculated = this.pricingEngine.calculateCost(input.resource, currentUnits, input.units);
        costMinor = calculated.totalCostMinor;
        rateTierApplied = calculated.breakdown;
      }

      let postedTxn: ITransaction | null = null;

      // 5. Immediate Settlement via Double-Entry Ledger Engine
      if (shouldSettle && costMinor > 0n) {
        const txnIdempotencyKey = input.idempotencyKey
          ? `txn:meter:${input.idempotencyKey}`
          : `txn:meter:${randomUUID()}`;

        const requestHash = createHash('sha256')
          .update(JSON.stringify({ resource: input.resource, units: input.units, costMinor: costMinor.toString() }))
          .digest('hex');

        postedTxn = await this.ledger.processTransaction({
          input: {
            type: 'charge',
            amountMinor: serializeMinorUnit(costMinor),
            currency: 'USD',
            resource: input.resource,
          },
          idempotencyKey: txnIdempotencyKey,
          requestHash,
          signatureKeyId,
          actorId,
          orgId,
          models,
          clientIp,
          requestId,
          redisClient,
          simulateFailureHeader,
        });
      }

      // 6. Pre-save lock ownership verification to prevent split-brain tier calculation races
      const isMeterLockOwned = await verifyLockOwnership(meterLockKey, meterLock.token, watchdog, redisClient);
      if (!isMeterLockOwned) {
        throw new Error(`LOCK_LOST: Metering lock for resource '${input.resource}' in org '${orgId}' was lost during processing`);
      }

      // Persist UsageRecord (protected with automatic orphaned-charge rollback if save fails)
      const usageDoc = new models.UsageRecord({
        resource: input.resource,
        units: input.units,
        costMinor,
        ts: input.ts ? new Date(input.ts) : new Date(),
        idempotencyKey: input.idempotencyKey,
        billed: shouldSettle,
        transactionId: postedTxn?._id,
        rateTierApplied,
        metadata: input.metadata,
      });

      try {
        await usageDoc.save();
      } catch (saveErr: unknown) {
        if (postedTxn) {
          try {
            await this.ledger.processTransaction({
              input: {
                type: 'refund',
                amountMinor: serializeMinorUnit(costMinor),
                currency: 'USD',
                resource: input.resource,
                originalTransactionId: postedTxn._id.toString(),
              },
              idempotencyKey: `refund:orphan:${postedTxn.idempotencyKey}`,
              requestHash: createHash('sha256').update(`refund:orphan:${postedTxn._id}`).digest('hex'),
              signatureKeyId,
              actorId,
              orgId,
              models,
              clientIp,
              requestId,
              redisClient,
              metadata: {
                reason: 'AUTO_REFUND_ORPHANED_USAGE_CHARGE',
                originalTransactionId: postedTxn._id.toString(),
                error: saveErr instanceof Error ? saveErr.message : String(saveErr),
              },
            });
          } catch (refundErr: unknown) {
            // eslint-disable-next-line no-console
            console.error('[Critical]: Failed to refund orphaned charge after usageDoc save failure', refundErr);
          }
        }
        throw saveErr;
      }

      // Broadcast WebSocket usage update
      try {
        broadcastUsageUpdated(orgId, {
          resource: input.resource,
          units: input.units,
          costMinor: Number(costMinor),
          ts: usageDoc.ts.toISOString(),
        });
      } catch {
        // Non-blocking socket broadcast
      }

      // 7. Write to TenantAuditLog
      await models.TenantAuditLog.create({
        ts: new Date(),
        actorId,
        action: 'USAGE_RECORDED',
        requestId,
        ip: clientIp,
        outcome: 'SUCCESS',
        details: {
          usageRecordId: usageDoc._id.toString(),
          resource: input.resource,
          units: input.units,
          costMinor: serializeMinorUnit(costMinor),
          billed: shouldSettle,
          transactionId: postedTxn?._id?.toString(),
        },
      });

      return { usageRecord: usageDoc, transaction: postedTxn };
    } finally {
      if (meterLock.token) {
        await releaseDistributedLock(meterLockKey, meterLock.token, watchdog, redisClient);
      }
    }
  }

  /**
   * Records a batch of usage records.
   */
  async recordUsageBatch(params: BatchRecordUsageParams): Promise<{ count: number; totalCostMinor: number | string; records: IUsageRecord[] }> {
    const { input, actorId, orgId, signatureKeyId, models, requestId, clientIp, redisClient = getRedisClient() } = params;

    const records: IUsageRecord[] = [];
    let cumulativeCostMinor = 0n;

    for (const item of input.records) {
      const res = await this.recordUsage({
        input: item,
        actorId,
        orgId,
        signatureKeyId,
        models,
        requestId,
        clientIp,
        redisClient,
        simulateFailureHeader: params.simulateFailureHeader,
      });
      records.push(res.usageRecord);
      cumulativeCostMinor += res.usageRecord.costMinor;
    }

    return {
      count: records.length,
      totalCostMinor: serializeMinorUnit(cumulativeCostMinor),
      records,
    };
  }

  private assertSettlementScopeMatch(
    existingTxn: ITransaction,
    expectedScope: { resource: string; startDate: string | null; endDate: string | null },
    idempotencyKey?: string
  ): void {
    const existingScope = existingTxn.metadata?.settlementScope as
      | { resource?: string; startDate?: string | null; endDate?: string | null }
      | undefined;

    const resourceMatches = existingTxn.resource === expectedScope.resource;
    const startMatches = !existingScope || (existingScope.startDate ?? null) === expectedScope.startDate;
    const endMatches = !existingScope || (existingScope.endDate ?? null) === expectedScope.endDate;

    if (!resourceMatches || !startMatches || !endMatches) {
      throw new Error(
        `IDEMPOTENCY_PAYLOAD_MISMATCH: Settlement idempotency key '${idempotencyKey}' was previously used with a different settlement scope`
      );
    }
  }

  /**
   * Aggregates all unbilled usage records and settles them into a single consolidated ledger charge.
   */
  async aggregateAndSettle(params: AggregateAndSettleParams): Promise<{
    settledCount: number;
    totalAmountMinor: number | string;
    transaction: ITransaction | null;
  }> {
    const { input, actorId, orgId, signatureKeyId, models, requestId, clientIp, redisClient = getRedisClient() } = params;
    const expectedResource = input.resource || 'aggregated_usage_settlement';
    const expectedScope = {
      resource: expectedResource,
      startDate: input.startDate ?? null,
      endDate: input.endDate ?? null,
    };

    // Pre-lock idempotency fast-path if settlement is already posted and all records are billed
    if (input.idempotencyKey) {
      const preExisting = await models.Transaction.findOne({ idempotencyKey: `settle:${orgId}:${input.idempotencyKey}` });
      if (preExisting && (preExisting.status === 'POSTED' || preExisting.status === 'SUCCEEDED')) {
        this.assertSettlementScopeMatch(preExisting, expectedScope, input.idempotencyKey);
        const settledRecordIds = (preExisting.metadata?.settledRecordIds as string[]) || [];
        const stillUnbilledCount =
          settledRecordIds.length > 0
            ? await models.UsageRecord.countDocuments({ _id: { $in: settledRecordIds }, billed: false })
            : 0;
        if (stillUnbilledCount === 0) {
          return {
            settledCount:
              settledRecordIds.length > 0
                ? settledRecordIds.length
                : await models.UsageRecord.countDocuments({ transactionId: preExisting._id }),
            totalAmountMinor: serializeMinorUnit(preExisting.amountMinor),
            transaction: preExisting,
          };
        }
      }
    }

    // Acquire tenant-wide settlement mutex so overlapping scopes/keys cannot double-bill unbilled records
    const settleLockKey = `lock:settle:${orgId}`;
    const settleLock = await acquireDistributedLock(settleLockKey, 30000, redisClient);

    if (!settleLock.acquired) {
      if (input.idempotencyKey) {
        const postContest = await models.Transaction.findOne({ idempotencyKey: `settle:${orgId}:${input.idempotencyKey}` });
        if (postContest && (postContest.status === 'POSTED' || postContest.status === 'SUCCEEDED')) {
          this.assertSettlementScopeMatch(postContest, expectedScope, input.idempotencyKey);
          const settledRecordIds = (postContest.metadata?.settledRecordIds as string[]) || [];
          return {
            settledCount:
              settledRecordIds.length > 0
                ? settledRecordIds.length
                : await models.UsageRecord.countDocuments({ transactionId: postContest._id }),
            totalAmountMinor: serializeMinorUnit(postContest.amountMinor),
            transaction: postContest,
          };
        }
      }
      throw new Error('CONCURRENT_SETTLEMENT_IN_PROGRESS: A billing settlement run is already in progress for this tenant');
    }

    const watchdog = startLockWatchdog(settleLock.key, settleLock.token, settleLock.ttlMs, undefined, undefined, redisClient);

    try {
      // 1. Post-lock check if a settlement transaction already exists for this idempotencyKey (retry recovery)
      let existingTxn: ITransaction | null = null;
      if (input.idempotencyKey) {
        const checkKey = `settle:${orgId}:${input.idempotencyKey}`;
        existingTxn = await models.Transaction.findOne({ idempotencyKey: checkKey });
      }

      const filter: Record<string, unknown> = { billed: false };
      if (input.resource) {
        filter.resource = input.resource;
      }
      if (input.startDate || input.endDate) {
        filter.ts = {};
        if (input.startDate) (filter.ts as Record<string, unknown>).$gte = new Date(input.startDate);
        if (input.endDate) (filter.ts as Record<string, unknown>).$lte = new Date(input.endDate);
      }

      // If an existing POSTED settlement transaction exists, validate scope & recover any unbilled records that belonged to it
      if (existingTxn && existingTxn.status === 'POSTED') {
        this.assertSettlementScopeMatch(existingTxn, expectedScope, input.idempotencyKey);
        const settledRecordIds = (existingTxn.metadata?.settledRecordIds as string[]) || [];
        if (settledRecordIds.length > 0) {
          await models.UsageRecord.updateMany(
            { _id: { $in: settledRecordIds }, billed: false },
            { $set: { billed: true, transactionId: existingTxn._id } }
          );
        }
        return {
          settledCount: settledRecordIds.length > 0
            ? settledRecordIds.length
            : await models.UsageRecord.countDocuments({ transactionId: existingTxn._id }),
          totalAmountMinor: serializeMinorUnit(existingTxn.amountMinor),
          transaction: existingTxn,
        };
      }

      const unbilledRecords = await models.UsageRecord.find(filter);

      if (unbilledRecords.length === 0) {
        return { settledCount: 0, totalAmountMinor: 0, transaction: null };
      }

      let totalCostMinor = 0n;
      for (const rec of unbilledRecords) {
        if (!Number.isFinite(rec.units) || rec.units <= 0 || rec.costMinor < 0n) {
          throw new Error(
            `INVALID_USAGE_RECORD: Usage record '${rec._id}' contains invalid units (${rec.units}) or negative costMinor (${rec.costMinor})`
          );
        }
        totalCostMinor += rec.costMinor;
      }

      let postedTxn: ITransaction | null = null;

      if (totalCostMinor > 0n) {
        const sortedIds = unbilledRecords.map((r) => r._id.toString()).sort();
        const batchHash = createHash('sha256').update(sortedIds.join(',')).digest('hex');

        // Deterministic idempotency key: uses client-supplied key if available, else batch digest
        const txnIdempotencyKey = input.idempotencyKey
          ? `settle:${orgId}:${input.idempotencyKey}`
          : `settle:${orgId}:batch_${batchHash}`;

        // Check if transaction was already posted under this deterministic batch key (retry recovery when idempotencyKey was omitted)
        if (!existingTxn) {
          const batchTxn = await models.Transaction.findOne({ idempotencyKey: txnIdempotencyKey });
          if (batchTxn && (batchTxn.status === 'POSTED' || batchTxn.status === 'SUCCEEDED')) {
            const unbilledIds = unbilledRecords.map((r) => r._id);
            await models.UsageRecord.updateMany(
              { _id: { $in: unbilledIds }, billed: false },
              { $set: { billed: true, transactionId: batchTxn._id } }
            );
            return {
              settledCount: unbilledRecords.length,
              totalAmountMinor: serializeMinorUnit(batchTxn.amountMinor),
              transaction: batchTxn,
            };
          }
        }

        const lockStillOwnedBeforeCharge = await verifyLockOwnership(settleLockKey, settleLock.token, watchdog, redisClient);
        if (!lockStillOwnedBeforeCharge) {
          throw new Error('LOCK_LOST: Settlement lock ownership was lost before ledger charge. Settlement run aborted.');
        }

        const requestHash = createHash('sha256')
          .update(JSON.stringify({ unbilledCount: unbilledRecords.length, totalCostMinor: totalCostMinor.toString() }))
          .digest('hex');

        postedTxn = await this.ledger.processTransaction({
          input: {
            type: 'charge',
            amountMinor: serializeMinorUnit(totalCostMinor),
            currency: 'USD',
            resource: expectedResource,
          },
          idempotencyKey: txnIdempotencyKey,
          requestHash,
          signatureKeyId,
          actorId,
          orgId,
          models,
          clientIp,
          requestId,
          redisClient,
          metadata: {
            settledRecordIds: sortedIds,
            settlementScope: expectedScope,
          },
        });

        // Verify settlement lock ownership before marking records
        const isSettleLockOwned = await verifyLockOwnership(settleLockKey, settleLock.token, watchdog, redisClient);
        if (!isSettleLockOwned) {
          throw new Error('LOCK_LOST: Settlement lock ownership was lost during processing. Settlement run aborted.');
        }

        // Mark records as billed with the transaction ID; auto-refund orphaned charge if persistence fails
        const unbilledIds = unbilledRecords.map((r) => r._id);
        try {
          await models.UsageRecord.updateMany(
            { _id: { $in: unbilledIds }, billed: false },
            { $set: { billed: true, transactionId: postedTxn._id } }
          );
        } catch (updateErr: unknown) {
          try {
            await this.ledger.processTransaction({
              input: {
                type: 'refund',
                amountMinor: serializeMinorUnit(totalCostMinor),
                currency: 'USD',
                resource: expectedResource,
                originalTransactionId: postedTxn._id.toString(),
              },
              idempotencyKey: `refund:orphan_settle:${postedTxn.idempotencyKey}`,
              requestHash: createHash('sha256').update(`refund:orphan_settle:${postedTxn._id}`).digest('hex'),
              signatureKeyId,
              actorId,
              orgId,
              models,
              clientIp,
              requestId,
              redisClient,
              metadata: {
                reason: 'AUTO_REFUND_ORPHANED_SETTLEMENT_CHARGE',
                originalTransactionId: postedTxn._id.toString(),
              },
            });
          } catch (refundErr: unknown) {
            // eslint-disable-next-line no-console
            console.error(
              '[Critical]: Failed to refund orphaned settlement charge after updateMany failure',
              refundErr instanceof Error ? refundErr.message : 'Refund error'
            );
          }
          throw updateErr;
        }
      } else {
        // Mark zero-cost buffered records as billed so they are not re-aggregated repeatedly
        const unbilledIds = unbilledRecords.map((r) => r._id);
        await models.UsageRecord.updateMany(
          { _id: { $in: unbilledIds }, billed: false },
          { $set: { billed: true } }
        );
      }

      await models.TenantAuditLog.create({
        ts: new Date(),
        actorId,
        action: 'USAGE_SETTLED',
        requestId,
        ip: clientIp,
        outcome: 'SUCCESS',
        details: {
          settledCount: unbilledRecords.length,
          totalAmountMinor: serializeMinorUnit(totalCostMinor),
          transactionId: postedTxn?._id?.toString(),
        },
      });

      return {
        settledCount: unbilledRecords.length,
        totalAmountMinor: serializeMinorUnit(totalCostMinor),
        transaction: postedTxn,
      };
    } finally {
      if (settleLock.token) {
        await releaseDistributedLock(settleLockKey, settleLock.token, watchdog, redisClient);
      }
    }
  }

  /**
   * Executes high-performance MongoDB aggregation pipelines to compile analytics dashboard metrics.
   */
  async getAnalytics(models: TenantModels, query: AnalyticsQueryInput) {
    const range = query.range || '30d';
    let rangeDays = 30;
    let isMonthly = false;

    if (range === '7d') {
      rangeDays = 7;
    } else if (range === '12m') {
      rangeDays = 365;
      isMonthly = true;
    }

    const startDate = new Date(Date.now() - rangeDays * 24 * 60 * 60 * 1000);

    // 1. Account Summary
    const account = await models.Account.findOne({ accountRef: 'PRIMARY' });
    const balanceMinor = account?.balanceMinor ?? 0n;
    const creditLimitMinor = account?.creditLimitMinor ?? 0n;
    const monthlyLimitMinor = account?.monthlyLimitMinor ?? 0n;
    const currentMonthSpendMinor = account?.currentMonthSpendMinor ?? 0n;

    const limitUsedPercent =
      monthlyLimitMinor > 0n
        ? Math.min(100, Math.round(Number((currentMonthSpendMinor * 10000n) / monthlyLimitMinor) / 100))
        : 0;

    // 2. Transactions in range: Total Spend and Success Rate
    const txnsInRange = await models.Transaction.find({ createdAt: { $gte: startDate } });
    const totalTransactions = txnsInRange.length;
    let totalSpendMinor = 0n;
    let successfulCount = 0;

    for (const t of txnsInRange) {
      if (t.status === 'POSTED') {
        successfulCount++;
        if (t.type === 'charge') {
          totalSpendMinor += t.amountMinor;
        } else if (t.type === 'refund') {
          totalSpendMinor -= t.amountMinor;
        }
      }
    }

    const transactionSuccessRate =
      totalTransactions > 0 ? Math.round((successfulCount / totalTransactions) * 100) : 100;

    // 3. Spend Over Time Aggregation
    const dateFormat = isMonthly ? '%Y-%m' : '%Y-%m-%d';
    const spendOverTimeAgg = await models.Transaction.aggregate([
      {
        $match: {
          createdAt: { $gte: startDate },
          status: 'POSTED',
          type: 'charge',
        },
      },
      {
        $group: {
          _id: { $dateToString: { format: dateFormat, date: '$createdAt' } },
          spendMinor: { $sum: '$amountMinor' },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ]);

    const spendOverTime = spendOverTimeAgg.map((item) => ({
      date: item._id as string,
      spendMinor: typeof item.spendMinor === 'bigint' ? serializeMinorUnit(item.spendMinor) : item.spendMinor,
      count: item.count as number,
    }));

    // 4. Resource Usage Breakdown Aggregation
    const resourceAgg = await models.UsageRecord.aggregate([
      {
        $match: {
          ts: { $gte: startDate },
        },
      },
      {
        $group: {
          _id: '$resource',
          totalUnits: { $sum: '$units' },
          totalCostMinor: { $sum: '$costMinor' },
        },
      },
    ]);

    let grandTotalUsageCost = 0n;
    for (const r of resourceAgg) {
      grandTotalUsageCost += BigInt(r.totalCostMinor || 0);
    }

    const resourceBreakdown = resourceAgg.map((r) => {
      const cost = BigInt(r.totalCostMinor || 0);
      const percentage =
        grandTotalUsageCost > 0n
          ? Math.round(Number((cost * 10000n) / grandTotalUsageCost) / 100)
          : 0;

      return {
        resource: r._id as string,
        totalUnits: r.totalUnits as number,
        totalCostMinor: serializeMinorUnit(cost),
        percentage,
      };
    });

    // 5. Status Breakdown & Exact Unbilled Buffer Aggregation
    const [statusAgg, unbilledAgg] = await Promise.all([
      models.Transaction.aggregate([
        {
          $match: {
            createdAt: { $gte: startDate },
          },
        },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
          },
        },
      ]),
      models.UsageRecord.aggregate([
        {
          $match: {
            billed: false,
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            amountMinor: { $sum: '$costMinor' },
          },
        },
      ]),
    ]);

    const statusBreakdown = statusAgg.map((s) => ({
      status: s._id as string,
      count: s.count as number,
      percentage: totalTransactions > 0 ? Math.round((s.count / totalTransactions) * 100) : 0,
    }));

    const unbilledCount = (unbilledAgg[0]?.count as number) || 0;
    const unbilledAmountMinor = BigInt(unbilledAgg[0]?.amountMinor || 0);

    return {
      summary: {
        totalSpendMinor: serializeMinorUnit(totalSpendMinor),
        balanceMinor: serializeMinorUnit(balanceMinor),
        creditLimitMinor: serializeMinorUnit(creditLimitMinor),
        monthlyLimitMinor: serializeMinorUnit(monthlyLimitMinor),
        limitUsedPercent,
        transactionSuccessRate,
        totalTransactions,
        unbilledCount,
        unbilledAmountMinor: serializeMinorUnit(unbilledAmountMinor),
        currency: account?.currency || 'USD',
      },
      spendOverTime,
      resourceBreakdown,
      statusBreakdown,
    };
  }

  /**
   * Retrieves paginated usage records.
   */
  async getUsageRecords(models: TenantModels, query: UsageRecordsQueryInput) {
    const filter: Record<string, unknown> = {};
    if (query.resource) {
      filter.resource = query.resource;
    }
    if (query.billed !== undefined) {
      filter.billed = query.billed;
    }
    if (query.startDate || query.endDate) {
      filter.ts = {};
      if (query.startDate) (filter.ts as Record<string, unknown>).$gte = new Date(query.startDate);
      if (query.endDate) (filter.ts as Record<string, unknown>).$lte = new Date(query.endDate);
    }

    const skip = (query.page - 1) * query.limit;
    const [records, total] = await Promise.all([
      models.UsageRecord.find(filter).sort({ ts: -1 }).skip(skip).limit(query.limit),
      models.UsageRecord.countDocuments(filter),
    ]);

    return {
      records,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit) || 1,
      },
    };
  }

  /**
   * Retrieves paginated tenant audit logs.
   */
  async getTenantAuditLogs(models: TenantModels, query: AuditLogQueryInput) {
    const filter: Record<string, unknown> = {};
    if (query.action) {
      filter.action = query.action;
    }
    if (query.outcome) {
      filter.outcome = query.outcome;
    }
    if (query.startDate || query.endDate) {
      filter.ts = {};
      if (query.startDate) (filter.ts as Record<string, unknown>).$gte = new Date(query.startDate);
      if (query.endDate) (filter.ts as Record<string, unknown>).$lte = new Date(query.endDate);
    }

    const skip = (query.page - 1) * query.limit;
    const [logs, total] = await Promise.all([
      models.TenantAuditLog.find(filter).sort({ ts: -1 }).skip(skip).limit(query.limit),
      models.TenantAuditLog.countDocuments(filter),
    ]);

    return {
      logs,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit) || 1,
      },
    };
  }

  /**
   * Returns active pricing plans for resources.
   */
  getPricingPlans() {
    return [
      this.pricingEngine.getPlan('api_calls'),
      this.pricingEngine.getPlan('compute_minutes'),
      this.pricingEngine.getPlan('storage_gb'),
      this.pricingEngine.getPlan('bandwidth_egress'),
      this.pricingEngine.getPlan('ai_tokens'),
    ];
  }
}

export const usageService = new UsageService();
