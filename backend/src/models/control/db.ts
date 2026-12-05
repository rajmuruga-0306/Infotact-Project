import mongoose, { Connection } from 'mongoose';
import { env } from '../../config/env.js';
import { getOrganizationModel, IOrganization } from './Organization.js';
import { getUserModel, IUser } from './User.js';
import { getOrganizationMembershipModel, IOrganizationMembership } from './OrganizationMembership.js';
import { getPlatformAuditLogModel, IPlatformAuditLog } from './PlatformAuditLog.js';

let controlConn: Connection | null = null;

export interface ControlModels {
  Organization: mongoose.Model<IOrganization>;
  User: mongoose.Model<IUser>;
  OrganizationMembership: mongoose.Model<IOrganizationMembership>;
  PlatformAuditLog: mongoose.Model<IPlatformAuditLog>;
}

export function setControlDbConnection(conn: Connection | null): void {
  controlConn = conn;
}

/**
 * Returns the singleton connection to the control database (ledgerguard_control).
 * If a custom URI is provided (e.g. during integration tests), it creates or reuses a dedicated connection.
 */
export function getControlDbConnection(customUri?: string): Connection {
  if (customUri) {
    return mongoose.createConnection(customUri, {
      maxPoolSize: 5,
      minPoolSize: 0,
      autoIndex: true,
    });
  }

  if (!controlConn) {
    controlConn = mongoose.createConnection(env.MONGODB_URI, {
      dbName: env.CONTROL_DB_NAME,
      maxPoolSize: 5,
      minPoolSize: 0,
      autoIndex: true,
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 45000,
    });

    controlConn.on('error', (err) => {
      if (process.env.NODE_ENV !== 'test') {
        // eslint-disable-next-line no-console
        console.error('[Control DB Error]:', err instanceof Error ? err.message : 'Connection error');
      }
    });

    controlConn.on('disconnected', () => {
      if (process.env.NODE_ENV !== 'test') {
        // eslint-disable-next-line no-console
        console.warn('[Control DB]: Disconnected from MongoDB');
      }
    });
  }

  return controlConn;
}

/**
 * Establishes and verifies connectivity to the control database, initializing indexes.
 */
export async function connectControlDb(): Promise<Connection> {
  const conn = getControlDbConnection();
  await conn.asPromise();
  await Promise.all([
    getOrganizationModel(conn).init(),
    getUserModel(conn).init(),
    getOrganizationMembershipModel(conn).init(),
    getPlatformAuditLogModel(conn).init(),
  ]);
  return conn;
}

/**
 * Returns Control DB readiness status and round-trip ping latency (bounded by timeoutMs),
 * without exposing connection URIs or credentials.
 */
export async function getControlDbHealthStatus(
  timeoutMs: number = 2000
): Promise<{ status: 'ok' | 'unavailable'; latencyMs: number | null }> {
  const start = Date.now();
  try {
    if (!controlConn || controlConn.readyState !== 1 || !controlConn.db) {
      return { status: 'unavailable', latencyMs: null };
    }

    await Promise.race([
      controlConn.db.admin().ping(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DB_PING_TIMEOUT')), timeoutMs)),
    ]);

    return { status: 'ok', latencyMs: Date.now() - start };
  } catch {
    return { status: 'unavailable', latencyMs: null };
  }
}

/**
 * Checks whether the control database connection is ready and responsive.
 */
export async function checkControlDbHealth(): Promise<boolean> {
  const health = await getControlDbHealthStatus();
  return health.status === 'ok';
}

/**
 * Returns initialized control models bound to the specified or default control connection.
 */
export function getControlModels(conn?: Connection): ControlModels {
  const activeConn = conn || getControlDbConnection();
  return {
    Organization: getOrganizationModel(activeConn),
    User: getUserModel(activeConn),
    OrganizationMembership: getOrganizationMembershipModel(activeConn),
    PlatformAuditLog: getPlatformAuditLogModel(activeConn),
  };
}

/**
 * Closes the control database connection.
 */
export async function closeControlDbConnection(): Promise<void> {
  if (controlConn) {
    await controlConn.close();
    controlConn = null;
  }
}
