import type pg from "pg";

export const DB_POOL_CONFIG = {
  max: 10,
  // Keep idle connections warm longer than pg-pool's 10s default eviction,
  // bound connect waits, and enable TCP keepalive against cloud proxy drops.
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
} as const satisfies Omit<pg.PoolConfig, "connectionString">;

export function createPoolConfig(connectionString: string): pg.PoolConfig {
  return {
    connectionString,
    ...DB_POOL_CONFIG,
  };
}
