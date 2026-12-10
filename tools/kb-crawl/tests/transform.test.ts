import assert from "node:assert/strict";
import { test } from "node:test";
import { transform, transformAttachment } from "../src/transform.js";

test("custom wrappers preserve sections, list structure and inline spacing", async () => {
  const html = '<main><guide-card><section id="leave"><div><h2>Leave</h2></div>' +
    '<p>A <guide-term>working</guide-term> day.</p><guide-body><h3>Exceptions</h3>' +
    '<ul><li>First</li></ul></guide-body></section></guide-card></main>';
  const { document, chunks } = await transform("https://example.org/a", html);
  assert.deepEqual(document.blocks.map(block => block.type), ["heading", "paragraph", "heading", "list"]);
  assert.equal(chunks[0].text, "Leave\n\nA working day.");
  assert.equal(chunks[1].anchor, "leave");
  assert.deepEqual(chunks[1].sectionPath, ["Leave", "Exceptions"]);
});

test("content hashes track the extracted body independently of the source URL", async () => {
  const first = await transform("https://example.org/a", "<p>Leave allowance.</p>");
  const copy = await transform("https://example.org/b", "<div><p>Leave  allowance.</p></div>");
  const changed = await transform("https://example.org/a", "<p>New allowance.</p>");
  const attachment = await transformAttachment("https://example.org/leave.txt", "Leave allowance.");
  assert.equal(first.document.contentHash, copy.document.contentHash);
  assert.equal(first.document.contentHash, attachment.document.contentHash);
  assert.notEqual(first.document.id, copy.document.id);
  assert.equal(first.document.id, changed.document.id);
  assert.notEqual(first.document.contentHash, changed.document.contentHash);
});


test("a changed section anchor or heading level changes the document content hash", async () => {
  const url = "https://example.org/leave";
  const hashes = await Promise.all([
    '<h2 id="eligibility">Eligibility</h2>',
    '<h3 id="eligibility">Eligibility</h3>',
    '<h2 id="criteria">Eligibility</h2>',
  ].map(async heading => (await transform(url, heading + "<p>Eligible staff.</p>")).document.contentHash));
  assert.equal(new Set(hashes).size, 3);
});

test("attachment metadata and blocks retain the decoded title, PDF pages and nested lists", async () => {
  const {document,chunks}=await transformAttachment("https://example.org/Leave%20guide.pdf","# Eligibility\n- Apply\n  1. Submit form",3);
  assert.equal(document.title,"Leave guide.pdf");
  assert.equal(document.type,"pdf");
  assert.equal(document.pageCount,3);
  assert.deepEqual(document.blocks.map(b=>b.type),["heading","list"]);
  assert.deepEqual(chunks[0].sectionPath,["Eligibility"]);
});
