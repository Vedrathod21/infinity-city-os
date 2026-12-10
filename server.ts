import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { NextFunction, Request, Response } from "express";
import multer from "multer";
import * as cityData from "./src/cityData.ts";
import { AuthError, ICOSError, ValidationError } from "./src/errors.ts";
import { toOpen311 } from "./src/federation.ts";
import { makeToken, requireRole, verifyToken } from "./src/security.ts";
import type { Identity, Role } from "./src/security.ts";
import { CityNode } from "./src/service.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, "public");

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const SECRET = Buffer.from(process.env.ICOS_SECRET || crypto.randomBytes(32).toString("hex"));
const DEV = process.env.ICOS_DEV !== "0";

const node = new CityNode(true);
const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 14 * 1024 * 1024 } });

app.use(express.json({ limit: "2mb" }));

app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  next();
});

function getIdentity(req: Request): Identity {
  const h = req.header("Authorization") ?? "";
  if (!h.startsWith("Bearer ")) {
    throw new AuthError("missing_bearer_token");
  }
  return verifyToken(SECRET, h.slice(7), node.clock());
}

function need(req: Request, ...roles: Role[]): Identity {
  const ident = getIdentity(req);
  requireRole(ident, ...roles);
  return ident;
}

// ---- web -------------------------------------------------------------------
app.get("/", (_req, res) => {
  res.sendFile(path.join(WEB_DIR, "dashboard.html"));
});

app.get("/report", (_req, res) => {
  res.sendFile(path.join(WEB_DIR, "report.html"));
});

app.use("/static", express.static(WEB_DIR));

// ---- auth (dev only) -------------------------------------------------------
if (DEV) {
  app.post("/api/v1/auth/dev-token", (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { user?: unknown; role?: unknown };
      const user = String(body.user ?? "") || "anon";
      const role = typeof body.role === "string" ? body.role : "citizen";
      try {
        const token = makeToken(SECRET, user, role, 86400, node.clock());
        res.json({ token });
      } catch {
        throw new ValidationError("role_invalid", "role_invalid");
      }
    } catch (err) {
      next(err);
    }
  });
}

// ---- public / open data ----------------------------------------------------
app.get("/api/v1/health", (_req, res) => {
  res.json({ status: "ok", node: node.nodeId, model: node.clf.modelVersion });
});

app.get("/api/v1/city/layers", (_req, res) => {
  res.json(cityData.layers());
});

app.get("/api/v1/stats", (_req, res) => {
  res.json(node.stats());
});

app.get("/api/v1/open-data/problems.geojson", (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : null;
  res.type("application/geo+json").send(JSON.stringify(node.geojson(status)));
});

app.get("/api/v1/open311/requests", (_req, res) => {
  res.json(node.listProblems().map((p) => toOpen311(node.nodeId, node.publicView(p))));
});

app.get("/api/v1/audit/verify", (_req, res) => {
  res.json(node.verifyChain());
});

// ---- problems --------------------------------------------------------------
app.get("/api/v1/problems", (req, res, next) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : null;
    const bboxParam = typeof req.query.bbox === "string" ? req.query.bbox : null;
    let bb: number[] | null = null;
    if (bboxParam) {
      bb = bboxParam.split(",").map(Number);
      if (bb.length !== 4 || bb.some((x) => !Number.isFinite(x))) {
        throw new ValidationError("bbox_invalid", "bbox_invalid");
      }
    }
    const minP = req.query.min_priority !== undefined ? Number(req.query.min_priority) : null;
    const rows = node.listProblems(status, bb, minP);
    res.json(rows.map((p) => node.publicView(p)));
  } catch (err) {
    next(err);
  }
});

app.get("/api/v1/problems/:pid", (req, res, next) => {
  try {
    const pid = String(req.params.pid);
    const d = node.problemDetail(pid);
    let ident: Identity | null = null;
    try {
      ident = getIdentity(req);
    } catch (err) {
      if (!(err instanceof AuthError)) throw err;
    }
    if (!ident || !["admin", "crew", "verifier"].includes(ident.role)) {
      res.json({ public: node.publicView(d), priority: d.priority_detail });
      return;
    }
    res.json(d);
  } catch (err) {
    next(err);
  }
});

app.get("/api/v1/problems/:pid/image/:which", (req, res, next) => {
  try {
    need(req, "admin", "crew", "verifier");
    const which = req.params.which === "before" ? "before" : "after";
    const bytes = node.getProblemImage(String(req.params.pid), which);
    res.type("image/jpeg").send(bytes);
  } catch (err) {
    next(err);
  }
});

// ---- reporting -------------------------------------------------------------
app.post("/api/v1/reports", upload.single("image"), async (req, res, next) => {
  try {
    const ident = need(req, "citizen", "crew", "verifier", "admin");
    if (!req.file) {
      throw new ValidationError("image_required", "image_required");
    }
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const result = await node.submitReport({
      user: ident.user,
      device: body.device_id ?? "",
      imageBytes: req.file.buffer,
      lat: body.lat,
      lon: body.lon,
      accuracyM: body.accuracy_m ?? 10.0,
      capturedAt: body.captured_at || null,
      category: body.category || "pothole",
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

app.post("/api/v1/reports/:rid/review", (req, res, next) => {
  try {
    const ident = need(req, "admin");
    const body = (req.body ?? {}) as { approve?: unknown };
    res.json(node.reviewReport(String(req.params.rid), ident.user, Boolean(body.approve)));
  } catch (err) {
    next(err);
  }
});

// ---- workflow --------------------------------------------------------------
app.post("/api/v1/problems/:pid/assign", (req, res, next) => {
  try {
    const ident = need(req, "admin");
    const body = (req.body ?? {}) as { crew?: unknown };
    if (typeof body.crew !== "string" || !body.crew) {
      throw new ValidationError("crew_required", "crew_required");
    }
    res.json(node.publicView(node.assign(String(req.params.pid), ident.user, body.crew)));
  } catch (err) {
    next(err);
  }
});

app.post("/api/v1/problems/:pid/repair", upload.single("image"), async (req, res, next) => {
  try {
    const ident = need(req, "crew");
    if (!req.file) {
      throw new ValidationError("image_required", "image_required");
    }
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const result = await node.claimRepair(
      String(req.params.pid),
      ident.user,
      req.file.buffer,
      body.lat,
      body.lon,
      body.notes ?? "",
    );
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

app.post("/api/v1/problems/:pid/field-confirm", (req, res, next) => {
  try {
    const ident = need(req, "verifier", "admin");
    res.json(node.publicView(node.fieldConfirm(String(req.params.pid), ident.user)));
  } catch (err) {
    next(err);
  }
});

app.post("/api/v1/problems/:pid/verify", (req, res, next) => {
  try {
    const ident = need(req, "verifier");
    const body = (req.body ?? {}) as { outcome?: unknown };
    res.json(node.publicView(node.verify(String(req.params.pid), ident.user, body.outcome)));
  } catch (err) {
    next(err);
  }
});

app.post("/api/v1/problems/:pid/feedback", (req, res, next) => {
  try {
    const ident = need(req, "citizen");
    const body = (req.body ?? {}) as { kind?: unknown };
    res.json(node.publicView(node.feedback(String(req.params.pid), ident.user, body.kind)));
  } catch (err) {
    next(err);
  }
});

// ---- error handler ---------------------------------------------------------
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  void _next;
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    res.status(413).json({ error: "payload_too_large" });
    return;
  }
  if (err instanceof ICOSError) {
    res.status(err.status).json({ error: err.code, message: err.message });
    return;
  }
  console.error(err);
  res.status(500).json({ error: "internal_error" });
});

app.listen(PORT, HOST, () => {
  console.log(`Infinity City OS listening on http://${HOST}:${PORT}`);
});
