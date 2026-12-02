import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    hookTimeout: 60000,
    testTimeout: 30000,
    // Limit concurrent test file workers so simultaneous MongoMemoryServer / RedisMemoryServer
    // spawns do not saturate CPU or exceed startup timeouts in CI or local Windows environments.
    pool: 'forks',
    poolOptions: {
      forks: {
        maxForks: 2,
        minForks: 1,
      },
    },
  },
});
