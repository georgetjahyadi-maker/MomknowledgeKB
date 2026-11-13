import type { ErrorRequestHandler } from "express";

export const requestBodyErrorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (error?.type === "entity.too.large") {
    req.log.warn({ statusCode: 413 }, "Request body exceeded the configured size limit");
    res.status(413).json({
      error: "Request is too large. Submit fewer URLs per ingestion request.",
    });
    return;
  }
  if (error?.type === "entity.parse.failed") {
    res.status(400).json({ error: "Request body must contain valid JSON." });
    return;
  }
  next(error);
};
