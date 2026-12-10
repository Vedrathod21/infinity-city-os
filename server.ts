import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import sharp from "sharp";
import * as cityData from "./src/cityData.ts";
import { getAhmedabadWeather, getFreeApiCatalogStatus, reverseGeocodeCivic, searchCivicPlaces } from "./src/civicContext.ts";
import { AuthError, ICOSError, ValidationError } from "./src/errors.ts";
import { toOpen311, verifyFederationBundle } from "./src/federation.ts";
import type { SignedFederationBundle } from "./src/federation.ts";
import { getMultiModelArchitectureSummary, probeFreeTierProviders } from "./src/multiModel.ts";
import { makeToken, requireRole, verifyToken } from "./src/security.ts";
import type { Identity, Role } from "./src/security.ts";
import { CityNode } from "./src/service.ts";

if (fs.existsSync(".env") && typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile(".env");
  } catch {
    // ignore malformed .env and rely on environment variables
  }
}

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
app.use("/vendor/leaflet", express.static(path.join(__dirname, "node_modules", "leaflet", "dist")));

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

app.get("/api/v1/city/weather", async (_req, res, next) => {
  try {
    res.json(await getAhmedabadWeather());
  } catch (err) {
    next(err);
  }
});

app.get("/api/v1/city/geocode", async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw new ValidationError("coordinates_invalid", "coordinates_invalid");
    }
    res.json(await reverseGeocodeCivic(lat, lon));
  } catch (err) {
    next(err);
  }
});

app.get("/api/v1/city/search", async (req, res, next) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q : "";
    res.json(await searchCivicPlaces(q));
  } catch (err) {
    next(err);
  }
});

const ALLOWED_CARTO_RASTER_STYLES = new Set(["dark_all", "voyager", "light_all"]);
const ALLOWED_CARTO_GL_STYLES = new Set(["voyager-gl-style", "dark-matter-gl-style", "positron-gl-style"]);
const tileCache = new Map<string, { contentType: string; buf: Buffer }>();
const MAX_TILE_CACHE = 600;

app.get("/api/v1/map/tiles/:style/:z/:x/:y", async (req, res, next) => {
  try {
    const style = String(req.params.style || "");
    if (!ALLOWED_CARTO_RASTER_STYLES.has(style)) {
      throw new ValidationError("tile_style_invalid", "Unsupported basemap tile style.");
    }
    const z = Number(req.params.z);
    const x = Number(req.params.x);
    const yParam = String(req.params.y || "");
    const yMatch = yParam.match(/^(\d+)(@2x)?(?:\.png)?$/i);
    if (!yMatch) {
      throw new ValidationError("tile_coords_invalid", "Invalid map tile coordinates.");
    }
    const y = Number(yMatch[1]);
    const retina = yMatch[2] ? "@2x" : "";
    const maxCoord = Number.isInteger(z) && z >= 0 && z <= 20 ? 2 ** z : -1;
    if (
      !Number.isInteger(z) ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      z < 0 ||
      z > 20 ||
      x < 0 ||
      y < 0 ||
      x >= maxCoord ||
      y >= maxCoord
    ) {
      throw new ValidationError("tile_coords_invalid", "Invalid map tile coordinates.");
    }

    const cartoKey = process.env.CARTO_API_KEY?.trim() || "";
    const cacheKey = `${cartoKey ? "auth" : "fallback"}/${style}/${z}/${x}/${y}${retina}`;
    const cached = tileCache.get(cacheKey);
    if (cached) {
      res.setHeader("Content-Type", cached.contentType);
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("X-Tile-Source", cartoKey ? "carto-authenticated" : "zero-key-fallback");
      res.send(cached.buf);
      return;
    }

    let buf: Buffer | null = null;
    let contentType = "image/png";
    let tileSource = "zero-key-fallback";

    if (cartoKey) {
      const upstream = `https://basemaps.cartocdn.com/rastertiles/${style}/${z}/${x}/${y}${retina}.png?key=${encodeURIComponent(cartoKey)}`;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const tileResp = await fetch(upstream, {
            headers: { Accept: "image/png" },
            signal: AbortSignal.timeout(7000),
          });
          const etag = tileResp.headers.get("etag") || "";
          if (tileResp.ok && !/wm-/i.test(etag)) {
            buf = Buffer.from(await tileResp.arrayBuffer());
            contentType = tileResp.headers.get("content-type") || "image/png";
            tileSource = "carto-authenticated";
            break;
          }
          if (/wm-/i.test(etag)) {
            console.warn(`CARTO returned watermark tile (${etag}) for ${style}; falling back to zero-key tiles.`);
            break;
          }
        } catch {
          // Retry once, then fall back cleanly
        }
      }
    }

    if (!buf) {
      const fallbackUrl =
        style === "dark_all"
          ? `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/${z}/${y}/${x}`
          : `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
      const fbResp = await fetch(fallbackUrl, {
        headers: {
          Accept: "image/png,image/jpeg,image/*",
          "User-Agent": "InfinityCityOS/0.1 (Cloud Dynasty Civic Prototype)",
        },
        signal: AbortSignal.timeout(7000),
      });
      if (!fbResp.ok) {
        res.status(fbResp.status).json({ error: "tile_upstream_error" });
        return;
      }
      buf = Buffer.from(await fbResp.arrayBuffer());
      contentType = fbResp.headers.get("content-type") || (style === "dark_all" ? "image/jpeg" : "image/png");
      tileSource = "zero-key-fallback";
    }

    if (tileCache.size >= MAX_TILE_CACHE) {
      const oldest = tileCache.keys().next().value;
      if (oldest) tileCache.delete(oldest);
    }
    tileCache.set(cacheKey, { contentType, buf });

    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Tile-Source", tileSource);
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

app.get("/api/v1/map/styles/:style", async (req, res, next) => {
  try {
    const style = String(req.params.style || "").replace(/\.json$/i, "");
    if (!ALLOWED_CARTO_GL_STYLES.has(style)) {
      throw new ValidationError("style_invalid", "Unsupported vector basemap style.");
    }
    const cartoKey = process.env.CARTO_API_KEY?.trim();
    const upstream =
      `https://basemaps.cartocdn.com/gl/${style}/style.json` +
      (cartoKey ? `?key=${encodeURIComponent(cartoKey)}` : "");
    const styleResp = await fetch(upstream, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(6000),
    });
    if (!styleResp.ok) {
      res.status(styleResp.status).json({ error: "style_upstream_error" });
      return;
    }
    const rawText = await styleResp.text();
    const sanitized = rawText.replace(/([?&])key=[^"&]+/g, "");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send(sanitized);
  } catch (err) {
    next(err);
  }
});

app.get("/api/v1/intelligence/stack", (_req, res) => {
  res.json({
    multi_model: getMultiModelArchitectureSummary(),
    apis: getFreeApiCatalogStatus(),
  });
});

app.post("/api/v1/intelligence/probe", async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as { run_vision_test?: unknown };
    let sampleJpeg: Buffer | undefined;
    if (body.run_vision_test === true) {
      const w = 160;
      const h = 120;
      const raw = Buffer.alloc(w * h * 3, 132);
      for (let y = 35; y < 85; y++) {
        for (let x = 45; x < 115; x++) {
          const i = (y * w + x) * 3;
          raw[i] = 42;
          raw[i + 1] = 42;
          raw[i + 2] = 42;
        }
      }
      sampleJpeg = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 85 }).toBuffer();
    }
    res.json(await probeFreeTierProviders(sampleJpeg));
  } catch (err) {
    next(err);
  }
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

app.get("/api/v1/federation/bundle", (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : null;
  res.json(node.exportSignedBundle(status));
});

app.post("/api/v1/federation/verify", (req, res) => {
  const bundle = req.body as SignedFederationBundle;
  res.json(verifyFederationBundle(bundle));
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

if (!process.env.VERCEL) {
  app.listen(PORT, HOST, () => {
    console.log(`Infinity City OS listening on http://${HOST}:${PORT}`);
  });
}

export default app;
