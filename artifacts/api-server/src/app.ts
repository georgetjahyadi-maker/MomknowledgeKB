import { withLogContext } from "@workspace/integrations-anthropic-ai/log-context";
import { randomUUID } from "node:crypto";
import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { pool } from "@workspace/db";
import { handlePoolErrors } from "./lib/database-errors.js";
import { requestBodyErrorHandler } from "./lib/request-body-errors.js";

const app: Express = express();
handlePoolErrors(pool, logger);

app.use(
  pinoHttp({
    logger,
    genReqId: () => randomUUID(),
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use((req, _res, next) => {
  withLogContext({ requestId: req.id, entrypoint: "api" }, next, req.log, () => ({
    method: req.method,
    route: typeof req.route?.path === "string" ? `/api${req.route.path}` : undefined,
  }));
});
app.use(cors());
// A full FAQ selection exceeds Express's default 100 KB JSON limit.
// Restrict the larger allowance to the persisted-job submission endpoint.
app.use("/api/kb/jobs", express.json({ limit: "8mb" }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(requestBodyErrorHandler);

app.use("/api", router);

export default app;
