import assert from "node:assert/strict";
import test from "node:test";
import { DB_POOL_CONFIG, createPoolConfig } from "../../../lib/db/src/pool-config.ts";

test("pool config sets explicit limits, connect timeout, keepalive, and idle timeout above pg-pool default", () => {
  const config = createPoolConfig("postgres://user:pass@localhost:5432/kb");

  assert.equal(config.connectionString, "postgres://user:pass@localhost:5432/kb");
  assert.equal(config.max, DB_POOL_CONFIG.max);
  assert.equal(config.max, 10);
  assert.equal(config.idleTimeoutMillis, 30_000);
  assert.equal(config.connectionTimeoutMillis, 10_000);
  assert.equal(config.keepAlive, true);
  assert.equal(config.keepAliveInitialDelayMillis, 10_000);
});
