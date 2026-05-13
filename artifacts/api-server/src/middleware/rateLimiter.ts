import type { Request, Response, NextFunction } from "express";

const windows = new Map<string, number[]>();

function getIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") return forwarded.split(",")[0].trim();
  return req.socket.remoteAddress ?? "unknown";
}

export function rateLimiter(maxRequests: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = getIp(req);
    const key = `${ip}:${req.path}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    const timestamps = (windows.get(key) ?? []).filter((t) => t > cutoff);

    if (timestamps.length >= maxRequests) {
      res.status(429).json({
        error: "Too many requests — please slow down and try again shortly",
      });
      return;
    }

    timestamps.push(now);
    windows.set(key, timestamps);
    next();
  };
}
