import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import multer, { MulterError } from "multer";
import {
  ingestUploadedFiles,
  tryAcquireIngestionLock,
  releaseIngestionLock,
  assertIngestionLockHealthy,
  withIngestionClient,
  type UploadedFile,
} from "../ingestion/ingestion-service.js";
import { adminAuth } from "../middleware/adminAuth.js";
import { acquireLockForRequest } from "../lib/database-errors.js";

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
      cb(new MulterError("LIMIT_UNEXPECTED_FILE", file.originalname));
    }
  },
});

const uploadMiddleware = upload.array("files", MAX_FILES);

router.post("/kb/uploads", adminAuth, (req: Request, res: Response, next: NextFunction) => {
  uploadMiddleware(req, res, (err) => {
    if (err instanceof MulterError) {
      let message: string;
      switch (err.code) {
        case "LIMIT_FILE_SIZE":
          message = `File too large: "${err.field ?? "unknown"}". Maximum size is 20 MB per file.`;
          break;
        case "LIMIT_FILE_COUNT":
          message = `Too many files. Maximum is ${MAX_FILES} files per upload.`;
          break;
        case "LIMIT_UNEXPECTED_FILE":
          message = `Unsupported file type: "${err.field ?? "unknown"}". Allowed formats: PDF, DOCX, TXT.`;
          break;
        default:
          message = `Upload error: ${err.message}`;
      }
      res.status(400).json({ error: message });
      return;
    }
    if (err instanceof Error) {
      res.status(400).json({ error: err.message });
      return;
    }
    next();
  });
}, async (req: Request, res: Response) => {
  const files = req.files as Express.Multer.File[] | undefined;

  if (!files || files.length === 0) {
    res.status(400).json({ error: "No files uploaded. Send files using the 'files' field." });
    return;
  }

  const lockClient = await acquireLockForRequest(tryAcquireIngestionLock, res, req.log);
  if (!lockClient) {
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
    await withIngestionClient(lockClient, () => assertIngestionLockHealthy(lockClient),
      () => ingestUploadedFiles(uploadedFiles, sendEvent));
  } catch (err: unknown) {
    req.log?.error({ err }, "Upload ingestion failed");
    sendEvent({ type: "error", message: "Upload ingestion failed unexpectedly" });
  } finally {
    await releaseIngestionLock(lockClient);
    res.end();
  }
});

export default router;
