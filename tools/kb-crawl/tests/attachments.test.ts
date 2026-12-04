import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {mkdtemp,rm,readFile} from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { tmpdir } from "node:os";
import {join} from "node:path";
import {captureAnalysis} from "../src/capture-analysis.js";
import { extractAttachment,extractAttachmentData } from "../src/acquire-attachment.js";

function pdf(contents: string, pageCount = 1): Buffer {
  const pageObjects = Array.from({ length: pageCount }, (_, index) => index + 5);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pageCount} /Kids [${pageObjects.map(page => `${page} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${contents.length} >>\nstream\n${contents}\nendstream`,
    ...pageObjects.map(() => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>"),
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset.toString().padStart(10, "0") + " 00000 n \n";
  });
  const xref = body.length;
  body += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets.join("")}`;
  body += `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

test("extracts brief native PDF text without vision", async () => {
  const source = pdf("BT /F1 12 Tf 20 100 Td (One day.) Tj ET");
  assert.equal(await extractAttachment("pdf", source, "application/pdf", AbortSignal.timeout(30_000)), "One day.");
});

test("extracts text from a DOCX with multiple paragraphs", async () => {
  const source = await readFile(new URL("./fixtures/attachment.docx", import.meta.url));
  const text = await extractAttachment(
    "docx", source, "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    AbortSignal.timeout(1_000),
  );
  assert.equal(text, "Leave policy\n\nEmployees may apply for leave.");
});

test("extracts plain text using its encoding and preserves paragraph breaks", async () => {
  const source = Buffer.from("\uFEFFPractical guide\r\n\r\nLeave applies.", "utf16le");
  assert.equal(await extractAttachment("txt", source, "text/plain", AbortSignal.timeout(1_000)), "Practical guide\n\nLeave applies.");
  await assert.rejects(extractAttachment("txt", Buffer.from("<html>Access denied</html>"), "text/html; charset=utf-8", AbortSignal.timeout(1_000)), /Expected plain text/);
});

test("renders PDF vision batches of five pages and rejects incomplete responses", async t => {
  if (spawnSync("pdftoppm", ["-v"]).status !== 0) {
    t.skip("pdftoppm is unavailable");
    return;
  }
  const requests: number[] = [];
  const failures: unknown[] = [];
  let incompleteResponse = false;
  let failLast = false;
  const server = createServer(async (request, response) => {
    try {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
      assert.equal(request.headers.authorization, "Bearer fixture-token");
      const images = body.messages[0].content.filter((block: { type: string }) => block.type === "image");
      for (const image of images) {
        const png = Buffer.from(image.source.data, "base64");
        assert.equal(png.readUInt32BE(16), 625);
        assert.equal(png.readUInt32BE(20), 625);
      }
      requests.push(images.length);
      const part = images.map((_: unknown, index: number) => `Page text ${index + 1}.`);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({
        content: [{ type: "text", text: JSON.stringify((incompleteResponse || (failLast && images.length === 1)) ? part.slice(1) : part) }],
        stop_reason: "end_turn",
      }));
    } catch (error) {
      failures.push(error);
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL;
  const key = process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY;
  delete process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY;
  const token = process.env.AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN;
  process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL = `http://127.0.0.1:${address.port}`;
  process.env.AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN = "fixture-token";
  t.after(() => {
    if (url === undefined) delete process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL;
    else process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL = url;
    if(key !== undefined) process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY=key;
    if (token === undefined) delete process.env.AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN;
    else process.env.AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN = token;
  });

  const source = pdf("0 0 20 20 re f BT /F1 12 Tf 20 100 Td (1) Tj ET", 6);
  const text = await extractAttachment("pdf", source, "application/pdf", AbortSignal.timeout(30_000));
  assert.deepEqual(requests, [5, 1]);
  assert.equal(text.split("\n\n").length, 6);
  assert.deepEqual(failures, []);
  const dir=await mkdtemp(join(tmpdir(),"ocr-resume-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const memo=(await captureAnalysis(dir,true)).result;
  const run=()=>extractAttachmentData("pdf",source,"application/pdf",AbortSignal.timeout(30_000),memo,"fixture");
  requests.length=0;
  failLast=true;
  await assert.rejects(run(), /PDF pages 6–6/);
  assert.deepEqual(requests,[5,1,1]);
  failLast=false;
  assert.equal((await run()).pageCount,6);
  assert.deepEqual(requests,[5,1,1,1]);
  incompleteResponse = true;
  await assert.rejects(extractAttachment("pdf", source, "application/pdf", AbortSignal.timeout(30_000)), /did not return complete text for PDF pages 1–5/);
});
