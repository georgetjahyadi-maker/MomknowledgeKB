import { Router, type IRouter } from "express";
import healthRouter from "./health.js";
import kbRouter from "./kb.js";
import kbQueryRouter from "./kb-query.js";
import kbConversationsRouter from "./kb-conversations.js";

const router: IRouter = Router();

router.use(healthRouter);
router.use(kbRouter);
router.use(kbQueryRouter);
router.use(kbConversationsRouter);

export default router;
