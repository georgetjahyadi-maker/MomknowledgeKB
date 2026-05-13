import { Router, type IRouter } from "express";
import { z } from "zod";

const router: IRouter = Router();

const LoginSchema = z.object({
  password: z.string().min(1),
});

router.post("/auth/login", (req, res) => {
  const parsed = LoginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Password is required" });
    return;
  }

  const expected = process.env["CHAT_PASSWORD"];
  if (!expected) {
    res.status(500).json({ error: "Server authentication not configured" });
    return;
  }

  if (parsed.data.password !== expected) {
    res.status(401).json({ error: "Incorrect password" });
    return;
  }

  res.json({ ok: true });
});

export default router;
