import app from "./app";
import { logger } from "./lib/logger";
import { seedDefaultSources } from "./routes/kb-sources.js";
import { startJobWorker } from "./ingestion/job-worker.js";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

app.listen(port, async (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
  startJobWorker();

  try {
    await seedDefaultSources();
    logger.info("Default sources seeded");
  } catch (seedErr) {
    logger.warn({ err: seedErr }, "Failed to seed default sources (non-fatal)");
  }
});
