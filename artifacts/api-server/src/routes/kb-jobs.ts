import { Router, type IRouter } from "express";
import { pool } from "@workspace/db";
import { CreateKbJobBody, GetKbJobQueryParams, GetKbJobResponse, ListKbJobsResponse } from "@workspace/api-zod";
import { adminAuth } from "../middleware/adminAuth.js";
import { assertSafeUrl, SsrfError } from "../ingestion/ssrf-guard.js";
import { createSavedJob, jobSummary, controlJob } from "../ingestion/job-store.js";

const router: IRouter = Router();
router.use("/kb/jobs", adminAuth);

router.get("/kb/jobs", async (_req, res): Promise<void> => {
  res.json(ListKbJobsResponse.parse(await jobSummary()));
});

router.post("/kb/jobs", async (req, res): Promise<void> => {
  const parsed = CreateKbJobBody.safeParse(req.body);
  if (!parsed.success || (parsed.data.kind === "ingestion" && !parsed.data.urls?.length)
      || (parsed.data.sourceId !== undefined && !Number.isSafeInteger(parsed.data.sourceId))) {
    res.status(400).json({ error: "Choose ingestion URLs or a graph job." });
    return;
  }
  try {
    // Validate every selected URL, not just the source/root. The worker validates
    // again before fetching, to defend against DNS changes after submission.
    const checkedOrigins = new Set<string>();
    for (const url of new Set(parsed.data.urls ?? [])) {
      const target = new URL(url);
      if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
        throw new SsrfError("Only public HTTP/HTTPS URLs without credentials are supported.");
      }
      if (!checkedOrigins.has(target.origin)) {
        await assertSafeUrl(url);
        checkedOrigins.add(target.origin);
      }
    }
    const id = await createSavedJob(parsed.data.kind, parsed.data.urls, parsed.data.sourceId);
    res.status(202).json((await jobSummary(id))[0]);
  } catch (error) {
    if (error instanceof Error && (error.name === "SsrfError" || error.message === "No documents selected")) {
      res.status(400).json({ error: error.message }); return;
    }
    throw error;
  }
});

function jobId(raw: unknown) {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

router.get("/kb/jobs/:id", async (req, res): Promise<void> => {
  const id = jobId(req.params.id);
  const query = GetKbJobQueryParams.safeParse(req.query);
  if (!id || !query.success || !Number.isSafeInteger(query.data.offset ?? 0)) {
    res.status(400).json({ error: "Invalid job ID or offset" }); return;
  }
  const [job] = await jobSummary(id);
  if (!job) { res.status(404).json({ error: "Job not found" }); return; }
  const offset = query.data.offset ?? 0;
  const { rows } = await pool.query(
    "SELECT id,key,kind,status,phase,attempts,error FROM kb_job_items WHERE job_id=$1 ORDER BY id LIMIT 101 OFFSET $2", [id, offset],
  );
  res.json(GetKbJobResponse.parse({ job, items: rows.slice(0, 100), offset, hasMore: rows.length > 100 }));
});

for (const action of ["cancel", "resume"] as const) {
  router.post(`/kb/jobs/:id/${action}`, async (req, res): Promise<void> => {
    const id = jobId(req.params.id);
    if (!id) { res.status(400).json({ error: "Invalid job ID" }); return; }
    await controlJob(id, action);
    const [job] = await jobSummary(id);
    if (!job) { res.status(404).json({ error: "Job not found" }); return; }
    res.json(job);
  });
}
export default router;
