type ErrorSource = {
  on(event: "error", listener: (error: Error) => void): unknown;
};

type ErrorLogger = {
  error(context: object, message: string): void;
};

/** pg removes a failed idle client itself, but an unhandled pool error kills Node. */
export function handlePoolErrors(pool: ErrorSource, log: ErrorLogger): void {
  pool.on("error", (error) => {
    log.error(
      { databaseError: error.message },
      "Idle database connection failed; pool discarded the connection",
    );
  });
}

export async function acquireLockForRequest<T>(
  acquire: () => Promise<T | null>,
  response: {
    setHeader(name: string, value: string): unknown;
    status(code: number): { json(body: object): unknown };
  },
  log: ErrorLogger,
): Promise<T | null> {
  try {
    const client = await acquire();
    if (!client) {
      response.status(409).json({ error: "An ingestion or re-graph job is already running" });
    }
    return client;
  } catch (error) {
    log.error(
      { databaseError: error instanceof Error ? error.message : "Unknown connection failure" },
      "Could not acquire ingestion database lock",
    );
    response.setHeader("Retry-After", "10");
    response.status(503).json({ error: "Database temporarily unavailable; ingestion was not started" });
    return null;
  }
}
