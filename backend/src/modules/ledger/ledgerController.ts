import { Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { createTransactionSchema, transactionQuerySchema } from '@ledgerguard/shared';
import { LedgerService, ledgerService } from './ledgerService.js';
import { Redis } from 'ioredis';
import { sanitizeErrorMessage } from '../../utils/sanitizeError.js';

export class LedgerController {
  constructor(
    private service: LedgerService = ledgerService,
    private redisClient?: Redis
  ) {}

  setRedisClient(client: Redis) {
    this.redisClient = client;
  }

  createTransaction = async (req: Request, res: Response): Promise<void> => {
    const requestId = req.requestId || 'unknown';

    if (!req.auth || !req.tenant) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Authentication and tenant context required', requestId },
      });
      return;
    }

    const rawIdemHeader = req.headers['idempotency-key'] ?? req.headers['x-idempotency-key'];
    const idempotencyKey = typeof rawIdemHeader === 'string' ? rawIdemHeader.trim() : '';

    if (!idempotencyKey) {
      res.status(400).json({
        error: { code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Idempotency-Key header is required', requestId },
      });
      return;
    }

    if (idempotencyKey.length > 128 || /[\x00-\x1F\x7F]/.test(idempotencyKey)) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Idempotency-Key header must be 1-128 printable characters without control characters',
          requestId,
        },
      });
      return;
    }

    // Validate body
    const parseResult = createTransactionSchema.safeParse(req.body);
    if (!parseResult.success) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: parseResult.error.errors.map((e) => e.message).join(', '),
          requestId,
        },
      });
      return;
    }

    // Compute request payload hash (using rawBody buffer or canonical JSON)
    const rawBody = req.rawBody ? req.rawBody.toString('utf-8') : JSON.stringify(req.body);
    const requestHash = createHash('sha256').update(rawBody).digest('hex');

    const signatureKeyId = (req.headers['x-key-id'] as string) || 'default_key';
    const simulateFailureHeader = req.headers['x-simulate-failure'] as string | undefined;

    try {
      const transaction = await this.service.processTransaction({
        input: parseResult.data,
        idempotencyKey: idempotencyKey.trim(),
        requestHash,
        signatureKeyId,
        actorId: req.auth.userId,
        orgId: req.auth.orgId,
        models: req.tenant.models,
        simulateFailureHeader,
        clientIp: req.ip || '127.0.0.1',
        requestId,
        redisClient: this.redisClient,
      });

      res.status(transaction.status === 'POSTED' ? 201 : 200).json(transaction);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);

      let statusCode = 400;
      let errorCode = 'TRANSACTION_FAILED';

      if (message.includes('SIMULATION_PROHIBITED_IN_PRODUCTION')) {
        statusCode = 400;
        errorCode = 'SIMULATION_PROHIBITED_IN_PRODUCTION';
      } else if (message.includes('INVALID_AMOUNT')) {
        statusCode = 400;
        errorCode = 'INVALID_AMOUNT';
      } else if (message.includes('INVALID_ORIGINAL_TRANSACTION_ID')) {
        statusCode = 400;
        errorCode = 'INVALID_ORIGINAL_TRANSACTION_ID';
      } else if (message.includes('MISSING_ORIGINAL_TRANSACTION')) {
        statusCode = 400;
        errorCode = 'MISSING_ORIGINAL_TRANSACTION';
      } else if (message.includes('IDEMPOTENCY_PAYLOAD_MISMATCH')) {
        statusCode = 409;
        errorCode = 'IDEMPOTENCY_PAYLOAD_MISMATCH';
      } else if (message.includes('TRANSACTION_IN_FLIGHT')) {
        statusCode = 409;
        errorCode = 'TRANSACTION_IN_FLIGHT';
      } else if (message.includes('INSUFFICIENT_FUNDS')) {
        statusCode = 402;
        errorCode = 'INSUFFICIENT_FUNDS';
      } else if (message.includes('MONTHLY_LIMIT_EXCEEDED')) {
        statusCode = 402;
        errorCode = 'MONTHLY_LIMIT_EXCEEDED';
      } else if (message.includes('REFUND_EXCEEDS_ORIGINAL_AMOUNT')) {
        statusCode = 422;
        errorCode = 'REFUND_EXCEEDS_ORIGINAL_AMOUNT';
      } else if (message.includes('CURRENCY_MISMATCH')) {
        statusCode = 422;
        errorCode = 'CURRENCY_MISMATCH';
      } else if (message.includes('INVALID_REFUND_TARGET')) {
        statusCode = 422;
        errorCode = 'INVALID_REFUND_TARGET';
      } else if (message.includes('ACCOUNT_NOT_FOUND')) {
        statusCode = 404;
        errorCode = 'ACCOUNT_NOT_FOUND';
      } else if (message.includes('ORIGINAL_TRANSACTION_NOT_FOUND')) {
        statusCode = 404;
        errorCode = 'ORIGINAL_TRANSACTION_NOT_FOUND';
      } else if (message.includes('LOCK_SERVICE_UNAVAILABLE')) {
        statusCode = 503;
        errorCode = 'LOCK_SERVICE_UNAVAILABLE';
      } else if (message.includes('LOCK_LOST')) {
        statusCode = 500;
        errorCode = 'LOCK_LOST';
      }

      const isKnownDomainError = errorCode !== 'TRANSACTION_FAILED';
      const safeMessage =
        statusCode >= 500 || !isKnownDomainError
          ? sanitizeErrorMessage(err, 'Ledger transaction could not be processed')
          : sanitizeErrorMessage(message, message);

      res.status(statusCode).json({
        error: {
          code: errorCode,
          message: safeMessage,
          requestId,
        },
      });
    }
  };

  getTransactions = async (req: Request, res: Response): Promise<void> => {
    const requestId = req.requestId || 'unknown';

    if (!req.tenant) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Tenant context required', requestId },
      });
      return;
    }

    const queryParse = transactionQuerySchema.safeParse(req.query);
    if (!queryParse.success) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: queryParse.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; '),
          requestId,
        },
      });
      return;
    }

    try {
      const result = await this.service.getTransactions(req.tenant.models, queryParse.data);
      res.status(200).json(result);
    } catch (err: unknown) {
      res.status(500).json({
        error: { code: 'QUERY_FAILED', message: sanitizeErrorMessage(err, 'Failed to retrieve transactions'), requestId },
      });
    }
  };

  getTransactionById = async (req: Request, res: Response): Promise<void> => {
    const requestId = req.requestId || 'unknown';

    if (!req.tenant) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Tenant context required', requestId },
      });
      return;
    }

    const txId = req.params.id;
    if (!txId || !Types.ObjectId.isValid(txId)) {
      res.status(400).json({
        error: { code: 'INVALID_TRANSACTION_ID', message: 'Invalid transaction ID format', requestId },
      });
      return;
    }

    try {
      const result = await this.service.getTransactionById(req.tenant.models, txId);
      res.status(200).json(result);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const isNotFound = message.includes('NOT_FOUND');
      res.status(isNotFound ? 404 : 500).json({
        error: {
          code: isNotFound ? 'NOT_FOUND' : 'QUERY_FAILED',
          message: isNotFound ? message : sanitizeErrorMessage(err, 'Failed to retrieve transaction'),
          requestId,
        },
      });
    }
  };

  getBalance = async (req: Request, res: Response): Promise<void> => {
    const requestId = req.requestId || 'unknown';

    if (!req.tenant) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Tenant context required', requestId },
      });
      return;
    }

    try {
      const balance = await this.service.getBalance(req.tenant.models);
      res.status(200).json(balance);
    } catch (err: unknown) {
      res.status(500).json({
        error: { code: 'BALANCE_FETCH_FAILED', message: sanitizeErrorMessage(err, 'Failed to retrieve balance'), requestId },
      });
    }
  };
}

export const ledgerController = new LedgerController();
