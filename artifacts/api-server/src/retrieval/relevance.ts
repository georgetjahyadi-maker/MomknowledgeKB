// Query-only noise: the KB already concerns Singapore, so requiring that word
// would exclude MOM pages that state the rules without repeating the country.
const QUERY_NOISE = new Set(
  "a an the and or in on at to of for is are was be been i my me we you your it this that what which how when where do does can could would should please tell about singapore".split(" "),
);

function stem(word: string): string {
  return word.length > 4 ? word.replace(/ies$/, "y").replace(/s$/, "") : word;
}

export function terms(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).map(stem);
}

export function queryTerms(query: string): string[] {
  return [...new Set(
    (query.toLowerCase().match(/[a-z0-9]+/g) ?? [])
      .filter(word => !QUERY_NOISE.has(word))
      .map(stem),
  )];
}

export function relevance(query: string, chunk: {
  url: string; content: string; sectionHeading: string | null;
}): number {
  const wanted = queryTerms(query);
  if (!wanted.length) return 0;
  let path = "";
  let momPage = false;
  try {
    const url = new URL(chunk.url);
    path = decodeURIComponent(url.pathname);
    momPage = (url.hostname === "mom.gov.sg" || url.hostname === "www.mom.gov.sg") &&
      !/\.(pdf|docx?|xlsx?|pptx?)$/i.test(path) &&
      !path.startsWith("/-/media/");
  } catch { /* Uploaded or invalid URLs carry no website preference. */ }
  const body = new Set(terms(chunk.content));
  const metadata = new Set(terms(`${path} ${chunk.sectionHeading ?? ""}`));
  const coverage = wanted.filter(word => body.has(word)).length / wanted.length;
  const topic = wanted.filter(word => metadata.has(word)).length / wanted.length;
  // Prefer MOM guidance only when its actual text matches the question.
  const websitePreference = momPage && coverage >= 0.5 ? 0.6 * coverage : 0;
  return 0.9 * coverage + 2.4 * topic * coverage + websitePreference;
}

export function nearDuplicate(a: string, b: string): boolean {
  const left = terms(a);
  const right = terms(b);
  if (left.join(" ") === right.join(" ")) return true;
  if (Math.min(left.length, right.length) < 50) return false;
  const shingles = (words: string[]) => new Set(
    words.slice(0, -3).map((_, index) => words.slice(index, index + 4).join(" ")),
  );
  const x = shingles(left);
  const y = shingles(right);
  let shared = 0;
  for (const value of x) if (y.has(value)) shared++;
  return shared / (x.size + y.size - shared) >= 0.8;
}
