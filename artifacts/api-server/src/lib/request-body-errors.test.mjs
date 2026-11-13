import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { requestBodyErrorHandler } from "./request-body-errors.ts";

test("JSON parser failures return JSON before the ingestion handler runs", async () => {
  const app = express();
  let calls = 0;
  app.use((req, _res, next) => { req.log = { warn() {} }; next(); });
  app.use(express.json());
  app.use(requestBodyErrorHandler);
  app.post("/api/kb/ingest", (_req, res) => { calls++; res.json({ accepted: true }); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/kb/ingest`;
    for (const [body, status, message] of [
      [JSON.stringify({ urls: ["https://example.com/" + "a".repeat(177830)] }), 413, /too large/],
      ["{invalid JSON", 400, /valid JSON/],
    ]) {
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      assert.equal(response.status, status);
      assert.match(response.headers.get("content-type"), /application\/json/);
      assert.match((await response.json()).error, message);
    }
    assert.equal(calls, 0);
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls: ["https://www.mom.gov.sg/faq/"], sourceId: 50 }) });
    assert.equal(response.status, 200);
    assert.equal(calls, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
