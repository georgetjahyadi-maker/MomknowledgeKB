import type { Request, Response, NextFunction } from "express";

export function adminAuth(req: Request, res: Response, next: NextFunction): void {
  const expectedKey = process.env["KB_QUERY_API_KEY"];
  if (!expectedKey) {
    res.status(500).json({ error: "API key not configured on server" });
    return;
  }

  const authHeader = req.headers["authorization"];
  const headerKey = req.headers["x-api-key"] as string | undefined;

  let providedKey: string | undefined;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    providedKey = authHeader.slice(7);
  } else if (headerKey) {
    providedKey = headerKey;
  }

  if (!providedKey || providedKey !== expectedKey) {
    res.status(401).json({ error: "Unauthorized: valid API key required" });
    return;
  }

  next();
}
