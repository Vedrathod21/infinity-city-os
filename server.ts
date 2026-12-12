import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import sharp from "sharp";
import * as cityData from "./src/cityData.ts";
import {
  getAhmedabadWeather,
  getFreeApiCatalogStatus,
  getGoogleMapsApiKey,
  getWeatherAt,
  reverseGeocodeCivic,
  searchCivicPlaces,
} from "./src/civicContext.ts";
import { AuthError, Forbidden, ICOSError, RateLimited, ValidationError } from "./src/errors.ts";
import {
  open311ServiceDefinition,
  open311Services,
  toOpen311,
  verifyFederationBundle,
} from "./src/federation.ts";
import type { SignedFederationBundle } from "./src/federation.ts";
import { decodeImage, normalizeForStorage } from "./src/imaging.ts";
import { MetricsRegistry, structuredLog } from "./src/metrics.ts";
import {
  assessWithCascade,
  getMultiModelArchitectureSummary,
  probeFreeTierProviders,
} from "./src/multiModel.ts";
import { buildOpenApiSpec } from "./src/openapi.ts";
import {
  RateLimiter,
  globalQuotaGuard,
  makeToken,
  requireRole,
  sybilAttestationHash,
  verifyAnyBearerToken,
} from "./src/security.ts";
import type { Identity, Role } from "./src/security.ts";
import { CLAIMED, CityNode, DONE } from "./src/service.ts";
import {
  assignBodySchema,
  dashcamIngestSchema,
  devTokenSchema,
  federationPeerSchema,
  feedbackBodySchema,
  parseWithSchema,
  reportBodySchema,
  triagePreviewSchema,
  upvoteBodySchema,
  verifyBodySchema,
  verifyTurnstileIfConfigured,
} from "./src/validation.ts";

function resolveAppRoot(): string {
  const candidates: string[] = [];
  try {
    if (typeof import.meta !== "undefined" && import.meta.url) {
      const here = path.dirname(fileURLToPath(import.meta.url));
      candidates.push(here, path.resolve(here, ".."));
    }
  } catch {
    // Ignore when bundled into environments without import.meta.url
  }
  candidates.push(process.cwd(), "/var/task");
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "public", "dashboard.html"))) {
      return dir;
    }
  }
  return candidates[0] || process.cwd();
}

const APP_ROOT = resolveAppRoot();
const WEB_DIR = path.join(APP_ROOT, "public");

function resolveLeafletDir(): string | null {
  const candidates = [
    path.join(APP_ROOT, "node_modules", "leaflet", "dist"),
    path.join(process.cwd(), "node_modules", "leaflet", "dist"),
    "/var/task/node_modules/leaflet/dist",
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

const envPath = path.join(APP_ROOT, ".env");
if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile(envPath);
  } catch {
    // ignore malformed .env and rely on environment variables
  }
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const DEFAULT_SECRET = Buffer.from(process.env.ICOS_SECRET || crypto.randomBytes(32).toString("hex"));

const ALLOWED_CARTO_RASTER_STYLES = new Set(["dark_all", "voyager", "light_all"]);
const ALLOWED_CARTO_GL_STYLES = new Set(["voyager-gl-style", "dark-matter-gl-style", "positron-gl-style"]);
const tileCache = new Map<string, { contentType: string; buf: Buffer }>();
const MAX_TILE_CACHE = 600;
const styleCache = new Map<string, { expiresAt: number; body: string }>();

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com https://maps.googleapis.com https://www.gstatic.com https://apis.google.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://www.gstatic.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https://*.tile.openstreetmap.org https://server.arcgisonline.com https://basemaps.cartocdn.com https://*.basemaps.cartocdn.com https://maps.googleapis.com https://maps.gstatic.com https://*.googleapis.com https://*.gstatic.com https://*.ggpht.com",
  "connect-src 'self' https://challenges.cloudflare.com https://maps.googleapis.com https://*.googleapis.com https://*.gstatic.com https://firestore.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com",
  "frame-src https://challenges.cloudflare.com https://gen-lang-client-0285541570.firebaseapp.com https://accounts.google.com",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

function clientIp(req: Request): string {
  const fwd = req.header("x-forwarded-for");
  if (fwd) {
    return fwd.split(",")[0].trim() || req.ip || "unknown";
  }
  return req.ip || "unknown";
}

export function createApp(options?: { dev?: boolean; node?: CityNode; secret?: Buffer }) {
  const isProd = process.env.NODE_ENV === "production";
  const dev =
    options?.dev ?? (process.env.ICOS_DEV === "0" ? false : process.env.ICOS_DEV === "1" ? true : !isProd);
  if (isProd && dev && !process.env.VITEST) {
    console.warn("[SECURITY] ICOS_DEV is enabled in production; /api/v1/auth/dev-token is exposed.");
  }
  if (isProd && !process.env.ICOS_SECRET && !process.env.VITEST) {
    console.warn("[SECURITY] ICOS_SECRET is unset in production; using ephemeral random secret.");
  }
  const node = options?.node ?? new CityNode(true);
  const secret = options?.secret ?? DEFAULT_SECRET;
  const metrics = new MetricsRegistry();
  let firebaseProjectId: string | null = null;
  try {
    const cfgPath = path.join(APP_ROOT, "firebase-applet-config.json");
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { projectId?: string };
      firebaseProjectId = cfg.projectId || null;
    }
  } catch {
    firebaseProjectId = null;
  }

  const app = express();
  app.set("trust proxy", 1);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
  });

  const ipReportLimiter = new RateLimiter(30, 900);
  const userReportLimiter = new RateLimiter(25, 900);
  const ipTriageLimiter = new RateLimiter(8, 900);
  const ipTokenLimiter = new RateLimiter(20, 900);
  const ipUpvoteLimiter = new RateLimiter(60, 900);
  const ipProbeLimiter = new RateLimiter(5, 900);
  const ipGeocodeLimiter = new RateLimiter(25, 900);
  const ipSearchLimiter = new RateLimiter(30, 900);
  const ipTileLimiter = new RateLimiter(240, 60);
  const ipStyleLimiter = new RateLimiter(30, 900);

  function enforceRateLimit(limiter: RateLimiter, key: string, res: Response) {
    const now = node.clock();
    try {
      limiter.check(key, now);
      res.setHeader("X-RateLimit-Limit", String(limiter.maxEvents));
      res.setHeader("X-RateLimit-Remaining", String(limiter.remaining(key, now)));
    } catch (err) {
      if (err instanceof RateLimited) {
        res.setHeader("Retry-After", String(limiter.retryAfterSeconds(key, now)));
      }
      throw err;
    }
  }

  app.use(express.json({ limit: "2mb" }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    const t0 = performance.now();
    const reqId = crypto.randomUUID().slice(0, 8);
    res.setHeader("X-Request-Id", reqId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", CSP_POLICY);
    res.setHeader("Permissions-Policy", "camera=(self), microphone=(self), geolocation=(self)");
    res.setHeader("Cache-Control", "no-store");
    if (req.secure || req.header("x-forwarded-proto") === "https") {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    res.on("finish", () => {
      const durationMs = Math.round((performance.now() - t0) * 100) / 100;
      const routePath = req.path || "/";
      metrics.recordHttp({
        method: req.method,
        route: routePath,
        status: res.statusCode,
        durationMs,
      });
      if (routePath.startsWith("/api/") && !routePath.startsWith("/api/v1/map/tiles/")) {
        structuredLog("info", "http_request", {
          req_id: reqId,
          method: req.method,
          path: routePath,
          status: res.statusCode,
          ms: durationMs,
        });
      }
    });
    next();
  });

  async function getIdentityAsync(req: Request): Promise<Identity> {
    const h = req.header("Authorization") ?? "";
    if (!h.startsWith("Bearer ")) {
      throw new AuthError("missing_bearer_token");
    }
    return verifyAnyBearerToken(secret, h.slice(7), firebaseProjectId, node.clock());
  }

  async function needAsync(req: Request, ...roles: Role[]): Promise<Identity> {
    const ident = await getIdentityAsync(req);
    requireRole(ident, ...roles);
    return ident;
  }

  // ---- web & PWA shell -------------------------------------------------------
  app.get("/", (_req, res) => {
    res.sendFile(path.join(WEB_DIR, "dashboard.html"));
  });

  app.get("/report", (_req, res) => {
    res.sendFile(path.join(WEB_DIR, "report.html"));
  });

  app.get("/crew", (_req, res) => {
    res.sendFile(path.join(WEB_DIR, "crew.html"));
  });

  app.get("/docs", (_req, res) => {
    res.sendFile(path.join(WEB_DIR, "docs.html"));
  });

  app.get("/track/:pid", (req, res) => {
    const pid = encodeURIComponent(String(req.params.pid || ""));
    res.redirect(302, `/?problem=${pid}`);
  });

  app.get("/manifest.webmanifest", (_req, res) => {
    res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.sendFile(path.join(WEB_DIR, "manifest.webmanifest"));
  });

  app.get("/sw.js", (_req, res) => {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(WEB_DIR, "sw.js"));
  });

  for (const iconFile of [
    "pwa-192x192.png",
    "pwa-512x512.png",
    "pwa-maskable-512x512.png",
    "apple-touch-icon.png",
    "icon.svg",
  ]) {
    app.get(`/${iconFile}`, (_req, res) => {
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.sendFile(path.join(WEB_DIR, iconFile));
    });
  }

  app.get("/firebase-applet-config.json", (_req, res) => {
    const cfgPath = path.join(APP_ROOT, "firebase-applet-config.json");
    if (!fs.existsSync(cfgPath)) {
      res.status(404).json({ error: "firebase_config_not_found" });
      return;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
      res.setHeader("Cache-Control", "public, max-age=300");
      res.json({
        projectId: raw.projectId,
        appId: raw.appId,
        apiKey: raw.apiKey,
        authDomain: raw.authDomain,
        firestoreDatabaseId: raw.firestoreDatabaseId,
        storageBucket: raw.storageBucket,
        messagingSenderId: raw.messagingSenderId,
      });
    } catch {
      res.status(500).json({ error: "firebase_config_invalid" });
    }
  });

  app.use("/static", express.static(WEB_DIR, { maxAge: "1h" }));
  const leafletDir = resolveLeafletDir();
  if (leafletDir) {
    app.use("/vendor/leaflet", express.static(leafletDir, { maxAge: "7d" }));
  }

  // ---- auth (dev only) -------------------------------------------------------
  if (dev) {
    app.post("/api/v1/auth/dev-token", (req, res, next) => {
      try {
        enforceRateLimit(ipTokenLimiter, `tok:${clientIp(req)}`, res);
        const parsed = parseWithSchema(devTokenSchema, req.body ?? {}, "role_invalid");
        const user = parsed.user || "anon";
        const token = makeToken(secret, user, parsed.role, 86400, node.clock());
        res.json({ token });
      } catch (err) {
        next(err);
      }
    });
  }

  // ---- public / open data / openapi / observability --------------------------
  app.get("/api/v1/health", (_req, res) => {
    const audit = node.verifyChain();
    res.json({
      status: "ok",
      node: node.nodeId,
      model: node.clf.modelVersion,
      uptime_s: Math.round(process.uptime()),
      memory_rss_mb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
      audit_ok: audit.ok,
      audit_length: audit.length,
      storage: node.storage.summary(),
      firebase_auth_enabled: Boolean(firebaseProjectId),
      turnstile_site_key: process.env.TURNSTILE_SITE_KEY?.trim() || null,
    });
  });

  app.get("/api/v1/metrics", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.send(metrics.renderPrometheus(node.stats()));
  });

  app.get("/api/v1/openapi.json", (req, res) => {
    const proto = req.header("x-forwarded-proto") || req.protocol;
    const host = req.get("host");
    const origin = host ? `${proto}://${host}` : "";
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(buildOpenApiSpec(origin));
  });

  app.get("/api/v1/map/config", (_req, res) => {
    const rawGmapsKey = getGoogleMapsApiKey();
    const mapLoadCap = envInt("GOOGLE_MAPS_DAILY_MAP_LOADS_MAX", 1000);
    const withinDailyCap =
      Boolean(rawGmapsKey) && globalQuotaGuard.tryConsume("google_map_config", mapLoadCap);
    const gmapsKey = withinDailyCap ? rawGmapsKey : null;
    res.json({
      google_maps_api_key: gmapsKey,
      map_id: "DEMO_MAP_ID",
      attribution_id: "gmp_mcp_codeassist_v1_aistudio",
      quota_mode: gmapsKey ? "demo_project" : "leaflet_fallback",
      language: "en",
    });
  });

  app.get("/api/v1/analytics/wards", (_req, res) => {
    res.json(node.wardAnalytics());
  });

  app.get("/api/v1/analytics/transparency", (_req, res) => {
    res.json(node.transparencySummary());
  });

  app.get("/api/v1/analytics/equity", (_req, res) => {
    res.json(node.equityAndCalibrationAnalytics());
  });

  app.get("/api/v1/analytics/predictions", async (_req, res, next) => {
    try {
      const weather = await getAhmedabadWeather().catch(() => null);
      res.json(node.predictiveHotspots(weather));
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/digital-twin/segments", async (req, res, next) => {
    try {
      const weather = await getAhmedabadWeather().catch(() => null);
      if (req.query.scope === "global") {
        res.json(node.globalDigitalTwinSegments(weather));
        return;
      }
      res.json(node.digitalTwinSegments(weather));
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/leaderboard", (_req, res) => {
    res.json(node.leaderboard());
  });

  app.get("/api/v1/city/layers", (_req, res) => {
    res.json(cityData.layers());
  });

  app.get("/api/v1/city/global", async (_req, res, next) => {
    try {
      const pilotWeather = await getAhmedabadWeather().catch(() => null);
      res.json(node.globalCorridorsTelemetry(pilotWeather));
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/city/weather", async (req, res, next) => {
    try {
      const hasLat = req.query.lat !== undefined;
      const hasLon = req.query.lon !== undefined;
      if (hasLat || hasLon) {
        const lat = Number(req.query.lat);
        const lon = Number(req.query.lon);
        const label =
          typeof req.query.label === "string" && req.query.label.trim()
            ? req.query.label.trim().slice(0, 140)
            : undefined;
        res.json(await getWeatherAt(lat, lon, label));
        return;
      }
      res.json(await getAhmedabadWeather());
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/city/geocode", async (req, res, next) => {
    try {
      enforceRateLimit(ipGeocodeLimiter, `geo:${clientIp(req)}`, res);
      const lat = Number(req.query.lat);
      const lon = Number(req.query.lon);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        lat < -90 ||
        lat > 90 ||
        lon < -180 ||
        lon > 180
      ) {
        throw new ValidationError("coordinates_invalid", "coordinates_invalid");
      }
      res.json(await reverseGeocodeCivic(lat, lon));
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/city/search", async (req, res, next) => {
    try {
      enforceRateLimit(ipSearchLimiter, `srch:${clientIp(req)}`, res);
      const q = typeof req.query.q === "string" ? req.query.q.slice(0, 120) : "";
      res.json(await searchCivicPlaces(q));
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/city/corridor", async (req, res, next) => {
    try {
      enforceRateLimit(ipSearchLimiter, `corr:${clientIp(req)}`, res);
      const lat = Number(req.query.lat);
      const lon = Number(req.query.lon);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        lat < -90 ||
        lat > 90 ||
        lon < -180 ||
        lon > 180
      ) {
        throw new ValidationError("coordinates_invalid", "coordinates_invalid");
      }
      const name =
        typeof req.query.name === "string" && req.query.name.trim()
          ? req.query.name.trim().slice(0, 140)
          : `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
      const roadClass = typeof req.query.road_class === "string" ? req.query.road_class.trim() : undefined;
      const weather = await getWeatherAt(lat, lon, name).catch(() => null);
      res.json(node.corridorTelemetry({ lat, lon, name, roadClass, weather }));
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/map/tiles/:style/:z/:x/:y", async (req, res, next) => {
    try {
      enforceRateLimit(ipTileLimiter, `tile:${clientIp(req)}`, res);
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
        res.setHeader(
          "Cache-Control",
          "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400",
        );
        res.setHeader("X-Tile-Source", cartoKey ? "carto-authenticated" : "zero-key-fallback");
        res.send(cached.buf);
        return;
      }

      let buf: Buffer | null = null;
      let contentType = "image/png";
      let tileSource = "zero-key-fallback";

      if (cartoKey && globalQuotaGuard.tryConsume("carto_tiles", envInt("CARTO_DAILY_MAX_TILES", 5000))) {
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
              console.warn(
                `CARTO returned watermark tile (${etag}) for ${style}; falling back to zero-key tiles.`,
              );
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
        contentType =
          fbResp.headers.get("content-type") || (style === "dark_all" ? "image/jpeg" : "image/png");
        tileSource = "zero-key-fallback";
      }

      if (tileCache.size >= MAX_TILE_CACHE) {
        const oldest = tileCache.keys().next().value;
        if (oldest) tileCache.delete(oldest);
      }
      tileCache.set(cacheKey, { contentType, buf });

      res.setHeader("Content-Type", contentType);
      res.setHeader(
        "Cache-Control",
        "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400",
      );
      res.setHeader("X-Tile-Source", tileSource);
      res.send(buf);
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/map/styles/:style", async (req, res, next) => {
    try {
      enforceRateLimit(ipStyleLimiter, `style:${clientIp(req)}`, res);
      const style = String(req.params.style || "").replace(/\.json$/i, "");
      if (!ALLOWED_CARTO_GL_STYLES.has(style)) {
        throw new ValidationError("style_invalid", "Unsupported vector basemap style.");
      }
      const cached = styleCache.get(style);
      if (cached && Date.now() < cached.expiresAt) {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.send(cached.body);
        return;
      }
      const cartoKey = process.env.CARTO_API_KEY?.trim();
      if (cartoKey && !globalQuotaGuard.tryConsume("carto_styles", envInt("CARTO_DAILY_MAX_STYLES", 300))) {
        res.status(429).json({ error: "carto_style_daily_cap_reached" });
        return;
      }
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
      styleCache.set(style, { expiresAt: Date.now() + 3600_000, body: sanitized });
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
      daily_usage: globalQuotaGuard.snapshot(),
    });
  });

  app.post("/api/v1/intelligence/probe", async (req, res, next) => {
    try {
      enforceRateLimit(ipProbeLimiter, `probe:${clientIp(req)}`, res);
      if (!dev) {
        await needAsync(req, "admin");
      }
      const body = (req.body ?? {}) as { run_vision_test?: unknown };
      let sampleJpeg: Buffer | undefined;
      if (
        body.run_vision_test === true &&
        globalQuotaGuard.tryConsume("probe_vision_test", envInt("PROBE_VISION_DAILY_MAX", 15))
      ) {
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
        sampleJpeg = await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
          .jpeg({ quality: 85 })
          .toBuffer();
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

  app.get("/api/v1/open-data/problems.csv", (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : null;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="global-corridor-problems.csv"');
    res.send(node.problemsCsv(status));
  });

  app.get("/api/v1/open311/services", (_req, res) => {
    res.json(open311Services());
  });

  app.get("/api/v1/open311/services/:code", (req, res, next) => {
    try {
      const def = open311ServiceDefinition(String(req.params.code || ""));
      if (!def) {
        res.status(404).json({ error: "open311_service_not_found" });
        return;
      }
      res.json(def);
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/open311/requests", (_req, res) => {
    res.json(node.listProblems().map((p) => toOpen311(node.nodeId, node.publicView(p))));
  });

  app.get("/api/v1/federation/peers", (_req, res) => {
    res.json(node.listFederationPeers());
  });

  app.post("/api/v1/federation/peers", async (req, res, next) => {
    try {
      const ident = await needAsync(req, "admin");
      const parsed = parseWithSchema(federationPeerSchema, req.body ?? {}, "federation_peer_invalid");
      res.status(201).json(node.registerFederationPeer(parsed, ident.user));
    } catch (err) {
      next(err);
    }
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

  app.get("/api/v1/problems/:pid", async (req, res, next) => {
    try {
      const pid = String(req.params.pid);
      const d = node.problemDetail(pid);
      let ident: Identity | null = null;
      try {
        ident = await getIdentityAsync(req);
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

  app.post("/api/v1/problems/:pid/upvote", async (req, res, next) => {
    try {
      const ip = clientIp(req);
      enforceRateLimit(ipUpvoteLimiter, `up:${ip}`, res);
      const body = parseWithSchema(upvoteBodySchema, req.body ?? {}, "client_id_invalid");
      let voterKey = `ip:${ip}:${body.client_id || "web"}`;
      try {
        const ident = await getIdentityAsync(req);
        voterKey = `user:${ident.user}`;
      } catch (err) {
        if (!(err instanceof AuthError)) throw err;
      }
      const result = node.upvoteProblem(String(req.params.pid), voterKey);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/problems/:pid/public-image/:which", (req, res, next) => {
    try {
      const pid = String(req.params.pid);
      const which = req.params.which === "before" ? "before" : "after";
      const d = node.problemDetail(pid);
      if (d.status !== CLAIMED && d.status !== DONE) {
        throw new Forbidden("Public before/after imagery unlocks only once repair is claimed or verified.");
      }
      const bytes = node.getProblemImage(pid, which);
      res.type("image/jpeg").send(bytes);
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/problems/:pid/image/:which", async (req, res, next) => {
    try {
      await needAsync(req, "admin", "crew", "verifier");
      const which = req.params.which === "before" ? "before" : "after";
      const bytes = node.getProblemImage(String(req.params.pid), which);
      res.type("image/jpeg").send(bytes);
    } catch (err) {
      next(err);
    }
  });

  // ---- reporting & multimodal triage -----------------------------------------
  app.post("/api/v1/triage", upload.single("image"), async (req, res, next) => {
    try {
      enforceRateLimit(ipTriageLimiter, `tri:${clientIp(req)}`, res);
      if (!req.file) {
        throw new ValidationError("image_required", "image_required");
      }
      let isSignedInCaller = false;
      try {
        await getIdentityAsync(req);
        isSignedInCaller = true;
      } catch (err) {
        if (!(err instanceof AuthError)) throw err;
      }
      const allowAiPreview =
        isSignedInCaller ||
        globalQuotaGuard.tryConsume("triage_anon_ai", envInt("TRIAGE_DAILY_MAX_AI", 50));

      const parsed = parseWithSchema(triagePreviewSchema, req.body ?? {}, "triage_payload_invalid");
      const img = await decodeImage(req.file.buffer);
      const stage1 = await node.clf.predict(img);
      const jpeg = await normalizeForStorage(img);
      const ensemble = await assessWithCascade(stage1, jpeg, {
        note: parsed.note,
        categoryHint: parsed.category,
        emergencyHint: parsed.emergency,
        forceMultimodal: allowAiPreview,
      });
      res.json({
        label: ensemble.final_label,
        category: ensemble.final_category,
        severity: ensemble.final_severity,
        department: ensemble.final_department,
        suggested_action: ensemble.suggested_action,
        is_emergency: ensemble.is_emergency,
        confidence: ensemble.final_confidence,
        model_chain: ensemble.model_chain,
        stage2: ensemble.stage2,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/dashcam/ingest", async (req, res, next) => {
    try {
      const ident = await needAsync(req, "citizen", "crew", "verifier", "admin");
      const ip = clientIp(req);
      enforceRateLimit(ipReportLimiter, `dash:${ip}`, res);
      enforceRateLimit(userReportLimiter, `dashu:${ident.user}`, res);
      const parsed = parseWithSchema(dashcamIngestSchema, req.body ?? {}, "dashcam_payload_invalid");
      const result = node.ingestDashcamFrames(parsed.vehicle_id, parsed.frames, ident.user);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/reports", upload.single("image"), async (req, res, next) => {
    try {
      const ident = await needAsync(req, "citizen", "crew", "verifier", "admin");
      const ip = clientIp(req);
      enforceRateLimit(ipReportLimiter, `rep:${ip}`, res);
      enforceRateLimit(userReportLimiter, `repu:${ident.user}`, res);
      if (!req.file) {
        throw new ValidationError("image_required", "image_required");
      }
      const parsed = parseWithSchema(reportBodySchema, req.body ?? {}, "report_payload_invalid");
      await verifyTurnstileIfConfigured(parsed.turnstile_token, ip);
      const deviceAttrib = parsed.device_id || sybilAttestationHash(ident.user, "web", ip);
      const result = await node.submitReport({
        user: ident.user,
        device: deviceAttrib,
        imageBytes: req.file.buffer,
        lat: parsed.lat,
        lon: parsed.lon,
        accuracyM: parsed.accuracy_m,
        capturedAt: parsed.captured_at ?? null,
        category: parsed.category,
        emergency: parsed.emergency,
        note: parsed.note,
        referenceScaleCm: parsed.reference_scale_cm ?? null,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/reports/:rid/review", async (req, res, next) => {
    try {
      const ident = await needAsync(req, "admin");
      const body = (req.body ?? {}) as { approve?: unknown };
      res.json(node.reviewReport(String(req.params.rid), ident.user, Boolean(body.approve)));
    } catch (err) {
      next(err);
    }
  });

  // ---- workflow --------------------------------------------------------------
  app.post("/api/v1/problems/:pid/escalate", async (req, res, next) => {
    try {
      const ident = await needAsync(req, "admin", "verifier");
      const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 240) : "";
      res.json(node.publicView(node.escalateEmergency(String(req.params.pid), ident.user, note)));
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/problems/:pid/assign", async (req, res, next) => {
    try {
      const ident = await needAsync(req, "admin");
      const parsed = parseWithSchema(assignBodySchema, req.body ?? {}, "crew_required");
      res.json(node.publicView(node.assign(String(req.params.pid), ident.user, parsed.crew)));
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/problems/:pid/repair", upload.single("image"), async (req, res, next) => {
    try {
      const ident = await needAsync(req, "crew");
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

  app.post("/api/v1/problems/:pid/field-confirm", async (req, res, next) => {
    try {
      const ident = await needAsync(req, "verifier", "admin");
      res.json(node.publicView(node.fieldConfirm(String(req.params.pid), ident.user)));
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/problems/:pid/verify", async (req, res, next) => {
    try {
      const ident = await needAsync(req, "verifier");
      const parsed = parseWithSchema(verifyBodySchema, req.body ?? {}, "outcome_invalid");
      res.json(node.publicView(node.verify(String(req.params.pid), ident.user, parsed.outcome)));
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/problems/:pid/feedback", async (req, res, next) => {
    try {
      const ident = await needAsync(req, "citizen");
      const parsed = parseWithSchema(feedbackBodySchema, req.body ?? {}, "kind_invalid");
      res.json(node.publicView(node.feedback(String(req.params.pid), ident.user, parsed.kind)));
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

  return app;
}

const app = createApp();

if (!process.env.VERCEL && !process.env.VITEST) {
  app.listen(PORT, HOST, () => {
    console.log(`Infinity City OS listening on http://${HOST}:${PORT}`);
  });
}

export default app;
