import { Request, Response, NextFunction } from 'express';
import { Connection, Types } from 'mongoose';
import { getControlModels, IOrganization } from '../models/control/index.js';
import { TenantModels } from '../models/tenant/index.js';
import { tenantConnectionManager, TenantConnectionManager } from './tenantConnectionManager.js';
import { sanitizeErrorMessage } from '../utils/sanitizeError.js';

export interface TenantContext {
  org: IOrganization;
  dbConn: Connection;
  models: TenantModels;
}

// Extend Express Request interface to include tenant context
declare global {
  namespace Express {
    interface Request {
      tenant?: TenantContext;
    }
  }
}

export interface TenantContextMiddlewareOptions {
  connectionManager?: TenantConnectionManager;
  controlDbConn?: Connection;
}

/**
 * Middleware that resolves the active tenant organization from req.auth.orgId,
 * acquires/pools the tenant's isolated MongoDB database connection,
 * and attaches { org, dbConn, models } to req.tenant.
 * Automatically releases the connection in-flight counter upon HTTP response finish.
 */
export function createTenantContextMiddleware(options: TenantContextMiddlewareOptions = {}) {
  const manager = options.connectionManager || tenantConnectionManager;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const requestId = req.requestId || 'unknown';

    if (!req.auth?.orgId) {
      res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication context with active orgId is required',
          requestId,
        },
      });
      return;
    }

    const orgId = req.auth.orgId;

    if (!Types.ObjectId.isValid(orgId)) {
      res.status(400).json({
        error: {
          code: 'INVALID_ORG_ID',
          message: `Invalid organization ID format: '${orgId}'`,
          requestId,
        },
      });
      return;
    }

    try {
      // 1. Resolve Organization from control DB
      const controlModels = getControlModels(options.controlDbConn);
      const org = await controlModels.Organization.findById(orgId);

      if (!org) {
        res.status(404).json({
          error: {
            code: 'TENANT_NOT_FOUND',
            message: `Organization '${orgId}' not found`,
            requestId,
          },
        });
        return;
      }

      if (org.status !== 'ACTIVE') {
        res.status(403).json({
          error: {
            code: 'TENANT_SUSPENDED',
            message: `Organization '${org.slug}' is currently ${org.status.toLowerCase()}`,
            requestId,
          },
        });
        return;
      }

      // 2. Prevent explicit cross-tenant spoofing via header overrides (including array/duplicate headers)
      const headerCandidates = [
        req.headers['x-tenant-id'],
        req.headers['x-org-id'],
        req.headers['x-organization-id'],
      ].filter((val) => val !== undefined);

      for (const candidate of headerCandidates) {
        if (typeof candidate !== 'string') {
          res.status(403).json({
            error: {
              code: 'CROSS_TENANT_ACCESS_FORBIDDEN',
              message: 'Cross-tenant access forbidden: malformed tenant override header',
              requestId,
            },
          });
          return;
        }
        const trimmed = candidate.trim();
        if (trimmed !== '' && trimmed !== orgId && trimmed !== org.slug) {
          res.status(403).json({
            error: {
              code: 'CROSS_TENANT_ACCESS_FORBIDDEN',
              message: `Cross-tenant access forbidden: requested tenant header '${trimmed}' does not match authenticated token organization '${org.slug}'`,
              requestId,
            },
          });
          return;
        }
      }

      // 3. Require valid authenticated user ObjectId and verify active user + membership in control DB
      if (!req.auth.userId || !Types.ObjectId.isValid(req.auth.userId)) {
        res.status(401).json({
          error: {
            code: 'INVALID_USER_CONTEXT',
            message: 'Authenticated user identifier is missing or invalid',
            requestId,
          },
        });
        return;
      }

      const [userRecord, membership] = await Promise.all([
        controlModels.User.findById(req.auth.userId),
        controlModels.OrganizationMembership.findOne({
          userId: req.auth.userId,
          orgId: org._id,
        }),
      ]);

      if (!userRecord || !userRecord.isActive) {
        res.status(403).json({
          error: {
            code: 'USER_INACTIVE',
            message: 'User account is inactive or no longer exists',
            requestId,
          },
        });
        return;
      }

      if (!membership) {
        res.status(403).json({
          error: {
            code: 'CROSS_TENANT_ACCESS_FORBIDDEN',
            message: `User '${req.auth.userId}' does not have authorized membership in organization '${org.slug}'`,
            requestId,
          },
        });
        return;
      }

      if (membership.status !== 'ACTIVE') {
        res.status(403).json({
          error: {
            code: 'MEMBERSHIP_SUSPENDED',
            message: `User membership in organization '${org.slug}' is suspended`,
            requestId,
          },
        });
        return;
      }

      // Synchronize and enforce real-time DB membership role
      if (req.auth.role !== membership.role) {
        req.auth.role = membership.role;
      }

      // 4. Acquire isolated tenant database connection from pool
      const pooled = await manager.acquireConnection(org);

      // 5. Attach tenant context to request
      req.tenant = {
        org,
        dbConn: pooled.conn,
        models: pooled.models,
      };

      // 6. Hook response cleanup to decrement active in-flight operations
      let released = false;
      const releaseOnce = () => {
        if (!released) {
          released = true;
          manager.releaseConnection(orgId);
        }
      };

      res.on('finish', releaseOnce);
      res.on('close', releaseOnce);

      next();
    } catch (err: unknown) {
      // eslint-disable-next-line no-console
      console.error(`[TenantContext Error for org '${orgId}']`, sanitizeErrorMessage(err, 'Tenant connection failure'));
      res.status(500).json({
        error: {
          code: 'TENANT_CONNECTION_ERROR',
          message: sanitizeErrorMessage(err, 'Failed to connect to tenant database'),
          requestId,
        },
      });
    }
  };
}

export const tenantContext = createTenantContextMiddleware();
