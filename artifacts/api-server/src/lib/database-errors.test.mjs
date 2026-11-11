import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { handlePoolErrors, acquireLockForRequest } from "./database-errors.ts";

function fixture() {
  const logs = [], responses = [], headers = [];
  return {
    logs, responses, headers,
    log: { error(context, message) { logs.push({ context, message }); } },
    response: {
      setHeader(name, value) { headers.push([name, value]); },
      status(status) { return { json(body) { responses.push({ status, body }); } }; },
    },
  };
}

test("idle pool connection errors are handled without terminating the process", () => {
  const pool = new EventEmitter(), f = fixture();
  handlePoolErrors(pool, f.log);
  assert.doesNotThrow(() => pool.emit("error", new Error("Connection terminated unexpectedly")));
  assert.equal(f.logs.length, 1);
  assert.equal(f.logs[0].context.databaseError, "Connection terminated unexpectedly");
  assert.doesNotThrow(() => pool.emit("error", new Error("Second failed connection")));
  assert.equal(f.logs.length, 2);
});

test("a successful lock acquisition preserves the client", async () => {
  const f = fixture(), client = {};
  assert.equal(await acquireLockForRequest(async () => client, f.response, f.log), client);
  assert.equal(f.responses.length, 0);
});

test("a busy ingestion remains a conflict, not a database outage", async () => {
  const f = fixture();
  assert.equal(await acquireLockForRequest(async () => null, f.response, f.log), null);
  assert.equal(f.responses[0].status, 409);
  assert.equal(f.logs.length, 0);
});

test("database acquisition failure returns a retryable 503 without exposing details", async () => {
  const f = fixture();
  const client = await acquireLockForRequest(async () => {
    throw new Error("internal database connection details");
  }, f.response, f.log);
  assert.equal(client, null);
  assert.equal(f.responses[0].status, 503);
  assert.deepEqual(f.headers, [["Retry-After", "10"]]);
  assert.match(f.responses[0].body.error, /was not started/);
  assert.doesNotMatch(JSON.stringify(f.responses), /internal database/);
  assert.equal(f.logs.length, 1);
});
