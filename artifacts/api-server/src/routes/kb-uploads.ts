import { Router, type IRouter } from "express";
import multer from "multer";
import {
  ingestUploadedFiles,
  tryAcquireIngestionLock,
  releaseIngestionLock,
  type UploadedFile,
} from "../ingestion/ingestion-service.js";

const router: IRouter = Router();

const MAX_FILE_SIZE = 20 * 1024 * 1024;
const MAX_FILES = 10;

const ALLOWED_MIMETYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
]);

const ALLOWED_EXTENSIONS = new Set([".pdf", ".docx", ".txt"]);

function isAllowed(file: Express.Multer.File): boolean {
  if (ALLOWED_MIMETYPES.has(file.mimetype)) return true;
  const ext = file.originalname.toLowerCase().match(/\.[^.]+$/)?.[0] ?? "";
  return ALLOWED_EXTENSIONS.has(ext);
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: MAX_FILES },
  fileFilter(_req, file, cb) {
    if (isAllowed(file)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${file.mimetype} (${file.originalname}). Allowed: PDF, DOCX, TXT`));
    }
  },
});

router.post("/kb/uploads", upload.array("files", MAX_FILES), async (req, res) => {
  const files = req.files as Express.Multer.File[] | undefined;

  if (!files || files.length === 0) {
    res.status(400).json({ error: "No files uploaded. Send files using the 'files' field." });
    return;
  }

  const lockClient = await tryAcquireIngestionLock();
  if (!lockClient) {
    res.status(409).json({ error: "An ingestion job is already running" });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const sendEvent = (data: object) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  const uploadedFiles: UploadedFile[] = files.map((f) => ({
    originalname: f.originalname,
    mimetype: f.mimetype,
    buffer: f.buffer,
  }));

  try {
    await ingestUploadedFiles(uploadedFiles, (event) => {
      sendEvent(event);
    });
  } catch (err: unknown) {
    req.log?.error({ err }, "Upload ingestion failed");
    sendEvent({ type: "error", message: "Upload ingestion failed unexpectedly" });
  } finally {
    await releaseIngestionLock(lockClient);
    res.end();
  }
});

export default router;
