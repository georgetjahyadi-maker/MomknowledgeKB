import { anthropic } from "@workspace/integrations-anthropic-ai";

export interface PreprocessResult {
  queries: string[];
  entities: string[];
}

const SYSTEM_PROMPT = `You are a Singapore employment law expert. Given a user query, return a JSON object with:
- "queries": array of 3 SHORT search strings (2-4 words each) using MOM/Employment Act regulatory vocabulary. Must be concise keyword phrases for BM25 search. No long sentences.
- "entities": array of 3-4 specific Singapore MOM regulatory concept names. Map colloquial terms to their official Singapore employment law equivalents:
  • "father" / "dad" → "paternity leave"
  • "mother" / "mom" → "maternity leave"
  • "child" / "baby" / "infant" → "childcare leave" or "infant care leave"
  • "fired" / "dismissed" / "let go" → "termination" or "dismissal"
  • "bonus" / "annual bonus" → "annual wage supplement"
  • "paid time off" → the specific leave type (annual leave, sick leave, etc.)
  Use the most specific official term (e.g. "paternity leave" not "employment act").

Example — query "what leave can a father take?":
{"queries":["paternity leave eligibility","government-paid paternity leave","shared parental leave"],"entities":["paternity leave","government-paid paternity leave","childcare leave","shared parental leave"]}

Respond with raw JSON only. No explanation.`;

export async function preprocessQuery(
  query: string,
  timeoutMs = 5000
): Promise<PreprocessResult | null> {
  try {
    const apiCall = anthropic.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 200,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: query }],
    });

    const timeout = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), timeoutMs)
    );
    const response = await Promise.race([apiCall, timeout]);

    if (response === null) return null;

    const text =
      response.content[0]?.type === "text" ? response.content[0].text.trim() : "";

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;

    const parsed: unknown = JSON.parse(jsonMatch[0]);
    if (typeof parsed !== "object" || parsed === null) return null;

    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.queries)) return null;

    const queries = (obj.queries as unknown[])
      .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
      .slice(0, 3);

    const entities = Array.isArray(obj.entities)
      ? (obj.entities as unknown[])
          .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
          .slice(0, 4)
      : [];

    if (queries.length === 0) return null;

    return { queries, entities };
  } catch {
    return null;
  }
}
