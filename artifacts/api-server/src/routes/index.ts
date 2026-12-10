import { Router, type IRouter } from "express";
import healthRouter from "./health.js";
import kbRouter from "./kb.js";
import kbQueryRouter from "./kb-query.js";
import kbRetrieveRouter from "./kb-retrieve.js";
import kbConversationsRouter from "./kb-conversations.js";
import kbSourcesRouter from "./kb-sources.js";
import kbScanRouter from "./kb-scan.js";
import kbIngestRouter from "./kb-ingest.js";
import kbUploadsRouter from "./kb-uploads.js";
import kbDocumentsRouter from "./kb-documents.js";
import kbRegraphRouter from "./kb-regraph.js";
import adminMigrateRouter from "./admin-migrate.js";
import authRouter from "./auth.js";
import kbJobsRouter from "./kb-jobs.js";

const router: IRouter = Router();

router.use(healthRouter);
router.use(authRouter);
router.use(kbRouter);
router.use(kbQueryRouter);
router.use(kbRetrieveRouter);
router.use(kbConversationsRouter);
router.use(kbSourcesRouter);
router.use(kbScanRouter);
router.use(kbIngestRouter);
router.use(kbUploadsRouter);
router.use(kbDocumentsRouter);
router.use(kbRegraphRouter);
router.use(adminMigrateRouter);
router.use(kbJobsRouter);

export default router;
