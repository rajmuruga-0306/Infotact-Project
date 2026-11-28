import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { RedisMemoryServer } from 'redis-memory-server';
import { generateKeyPairSync } from 'node:crypto';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load existing backend .env if present
dotenv.config({ path: path.resolve(__dirname, '../.env') });

let redisServer: RedisMemoryServer | null = null;
let replSet: MongoMemoryReplSet | null = null;

async function start() {
  console.log('==================================================================');
  console.log('   LEDGERGUARD — LOCAL DEVELOPMENT & DEMO RUNNER');
  console.log('   (Zero-config: In-memory MongoDB Replica Set & Redis Server)');
  console.log('==================================================================\n');

  if (!process.env.REDIS_URL) {
    console.log('[DevRunner] Starting in-memory Redis server...');
    redisServer = new RedisMemoryServer();
    const redisHost = await redisServer.getHost();
    const redisPort = await redisServer.getPort();
    process.env.REDIS_URL = `redis://${redisHost}:${redisPort}`;
    console.log(`[DevRunner] Redis ready at ${process.env.REDIS_URL}`);
  } else {
    console.log(`[DevRunner] Using configured REDIS_URL: ${process.env.REDIS_URL}`);
  }

  if (!process.env.MONGODB_URI) {
    console.log('[DevRunner] Starting in-memory MongoDB Replica Set (ACID enabled)...');
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    process.env.MONGODB_URI = replSet.getUri();
    console.log(`[DevRunner] MongoDB Replica Set ready at ${process.env.MONGODB_URI}`);
  } else {
    console.log(`[DevRunner] Using configured MONGODB_URI: ${process.env.MONGODB_URI}`);
  }

  if (!process.env.JWT_PRIVATE_KEY || !process.env.JWT_PUBLIC_KEY) {
    console.log('[DevRunner] Generating ephemeral RS256 Gateway keypair...');
    const keys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    process.env.JWT_KEY_ID = 'lg-gw-local-1';
    process.env.JWT_PRIVATE_KEY = Buffer.from(keys.privateKey).toString('base64');
    process.env.JWT_PUBLIC_KEY = Buffer.from(keys.publicKey).toString('base64');
    console.log('[DevRunner] RS256 Keypair ready.');
  }

  process.env.NODE_ENV = process.env.NODE_ENV || 'development';
  process.env.PORT = process.env.PORT || '7860';
  process.env.DEMO_MODE = 'true';
  process.env.CORS_ORIGINS = process.env.CORS_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173';

  console.log('[DevRunner] Initializing Control database models and indexes...');
  const { getControlModels } = await import('../dist/models/control/index.js');
  const models = getControlModels();
  await Promise.all([
    models.Organization.init(),
    models.User.init(),
    models.OrganizationMembership.init(),
    models.PlatformAuditLog.init(),
  ]);
  console.log('[DevRunner] Control models and indexes initialized.');

  console.log('[DevRunner] Launching LedgerGuard backend server & WebSockets...\n');
  await import('../dist/server.js');
}

const cleanup = async () => {
  console.log('\n[DevRunner] Shutting down in-memory services...');
  try {
    if (redisServer) await redisServer.stop();
    if (replSet) await replSet.stop();
  } catch {
    // Ignore cleanup errors on shutdown
  }
  process.exit(0);
};

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

start().catch((err) => {
  console.error('[DevRunner Fatal Error]:', err);
  cleanup();
});
