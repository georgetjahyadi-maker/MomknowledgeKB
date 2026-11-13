import assert from "node:assert/strict";
import test from "node:test";
import { rerank } from "./reranker.ts";
import { queryTerms } from "./relevance.ts";

const query = "What are the annual leave entitlements in Singapore?";
const page = {
  id: 1, documentId: 1,
  url: "https://www.mom.gov.sg/employment-practices/leave/annual-leave/eligibility-and-entitlement",
  content: "Annual leave entitlement starts at 7 days and increases to 14 days.",
  sectionHeading: "Annual leave eligibility and entitlement", rank: 12, bm25Score: 1,
};
const pdf = {
  ...page, id: 2, documentId: 2, rank: 1,
  url: "https://www.mom.gov.sg/-/media/mom/documents/kets-template.pdf",
  sectionHeading: null, content: "Annual leave entitlement: refer to employee handbook.",
};

test("relevant MOM guidance beats an incidental template even with a lower search rank", () => {
  const results = rerank([pdf, page], [{ ...pdf, vectorScore: 1 }], [], 6, query);
  assert.equal(results[0].id, page.id);
});

test("unrelated MOM page does not beat an answering PDF", () => {
  const unrelated = { ...page, content: "Work pass renewals and applications.", sectionHeading: "Work passes",
    url: "https://www.mom.gov.sg/passes-and-permits", rank: 2 };
  const direct = { ...pdf, sectionHeading: "Annual leave entitlements", content: page.content };
  assert.equal(rerank([unrelated, direct], [], [], 6, query)[0].id, pdf.id);
});

test("specific entitlement guidance can outrank a higher-ranked topic index", () => {
  const overview = { ...page, id: 5, rank: 1, sectionHeading: null,
    url: "https://www.mom.gov.sg/employment-practices/leave",
    content: "Annual leave eligibility and entitlements. Sick leave eligibility and entitlements." };
  const direct = { ...page, rank: 8 };
  assert.equal(rerank([overview, direct], [], [], 6, query)[0].id, page.id);
});

test("documents remain available when no webpage answers the question", () => {
  assert.equal(rerank([pdf], [], [], 6, query)[0].id, pdf.id);
});

test("repeated template text does not consume multiple context slots", () => {
  const repeated = { ...pdf, id: 3, url: pdf.url.replace(".pdf", ".docx"), rank: 2 };
  assert.equal(rerank([pdf, repeated, page], [], [], 6, query).length, 2);
});

test("graph weight is capped and cannot override directly matching guidance", () => {
  const graph = { ...pdf, id: 4, graphWeight: 100,
    content: "Salary payment records.", url: "https://www.mom.gov.sg/salary", sectionHeading: null };
  assert.equal(rerank([page], [], [graph], 6, query)[0].id, page.id);
});

test("lookalike domains get no MOM preference", () => {
  const fake = { ...page, id: 3, url: page.url.replace("www.mom.gov.sg", "www.mom.gov.sg.example.com") };
  assert.equal(rerank([fake, page], [], [], 6, query)[0].id, page.id);
});

test("question wording and Singapore do not exclude the entitlement passage", () => {
  assert.deepEqual(queryTerms(query), ["annual", "leave", "entitlement"]);
});

test("different supporting passages from the same page are retained", () => {
  const prorated = { ...page, id: 3, content: "Pro-rated leave is based on completed months of service." };
  assert.equal(rerank([page, prorated], [], [], 6, query).length, 2);
});
