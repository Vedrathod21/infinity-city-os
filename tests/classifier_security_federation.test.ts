import crypto from "node:crypto";
import sharp from "sharp";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../server.ts";
import { classifyMorphologyClass, estimateDefectGeometry } from "../src/classifier.ts";
import { decodeImage, gradientCorrespondenceSimilarity } from "../src/imaging.ts";
import { calibratePriorityWeights } from "../src/priority.ts";
import { DailyBudgetLimiter, makeToken, verifySignedJwtWithCerts } from "../src/security.ts";
import { CityNode } from "../src/service.ts";
import { HybridObjectStorage, buildS3PresignedGetUrl } from "../src/storage.ts";

async function makeSyntheticStreet(variant: "before" | "repaired" | "unrelated"): Promise<Buffer> {
  const width = 320;
  const height = 240;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      let v = 128 + (((x * 37 + y * 59) % 24) - 12);
      if (variant === "unrelated") {
        v = ((x * x + y * 97) % 180) + 30;
      } else {
        // Shared road lane stripes
        if ((y > 20 && y < 30 && x % 64 < 40) || (y > height - 30 && y < height - 20)) {
          v = 230;
        }
        if (variant === "before") {
          const dx = (x - width / 2) / 48;
          const dy = (y - height / 2) / 34;
          if (dx * dx + dy * dy < 1.0) v = 42;
        }
      }
      v = Math.max(0, Math.min(255, v));
      raw[i] = v;
      raw[i + 1] = v;
      raw[i + 2] = v;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90 })
    .toBuffer();
}

describe("Multi-Class Detection, Geometry, Correspondence & Calibration", () => {
  it("classifies distinct pavement defect morphologies accurately", () => {
    expect(
      classifyMorphologyClass({
        areaRatio: 0.04,
        depth: 65,
        circularity: 0.72,
        fillExtent: 0.72,
        aspectRatio: 1.05,
        componentCount: 1,
      }),
    ).toBe("open_manhole");

    expect(
      classifyMorphologyClass({
        areaRatio: 0.025,
        depth: 34,
        circularity: 0.3,
        fillExtent: 0.32,
        aspectRatio: 3.5,
        componentCount: 1,
      }),
    ).toBe("longitudinal_crack");

    expect(
      classifyMorphologyClass({
        areaRatio: 0.025,
        depth: 34,
        circularity: 0.3,
        fillExtent: 0.32,
        aspectRatio: 0.28,
        componentCount: 1,
      }),
    ).toBe("transverse_crack");

    expect(
      classifyMorphologyClass({
        areaRatio: 0.05,
        depth: 36,
        circularity: 0.4,
        fillExtent: 0.38,
        aspectRatio: 1.2,
        componentCount: 5,
      }),
    ).toBe("alligator_crack");

    expect(
      classifyMorphologyClass({
        areaRatio: 0.16,
        depth: 26,
        circularity: 0.55,
        fillExtent: 0.7,
        aspectRatio: 1.4,
        componentCount: 1,
      }),
    ).toBe("rutting_patch");

    expect(
      classifyMorphologyClass({
        areaRatio: 0.04,
        depth: 44,
        circularity: 0.65,
        fillExtent: 0.65,
        aspectRatio: 1.1,
        componentCount: 1,
      }),
    ).toBe("pothole");
  });

  it("estimates repair asphalt volume and scales with reference card", () => {
    const base = estimateDefectGeometry(0.08, 44, null);
    const calibrated = estimateDefectGeometry(0.08, 44, 25);
    expect(base.reference_scale_detected).toBe(false);
    expect(calibrated.reference_scale_detected).toBe(true);
    expect(calibrated.estimated_asphalt_liters).toBeGreaterThan(base.estimated_asphalt_liters);
  });

  it("matches pre/after gradient correspondence above unrelated scenes", async () => {
    const before = await decodeImage(await makeSyntheticStreet("before"));
    const after = await decodeImage(await makeSyntheticStreet("repaired"));
    const other = await decodeImage(await makeSyntheticStreet("unrelated"));

    const matchRes = await gradientCorrespondenceSimilarity(before, after, 48, [[0.32, 0.32, 0.36, 0.36]]);
    const mismatchRes = await gradientCorrespondenceSimilarity(before, other, 48, [
      [0.32, 0.32, 0.36, 0.36],
    ]);

    expect(matchRes.combined_similarity).not.toBeNull();
    expect(mismatchRes.combined_similarity).not.toBeNull();
    expect(matchRes.combined_similarity!).toBeGreaterThan(0.8);
    expect(matchRes.combined_similarity!).toBeGreaterThan(mismatchRes.combined_similarity! + 0.35);
  });

  it("calibrates recurrence weight upward when repeat reopenings increase", () => {
    const cal = calibratePriorityWeights([
      { factors: {}, reopenedCount: 2, resolved: true, fixHours: 36 },
      { factors: {}, reopenedCount: 1, resolved: false, fixHours: null },
      { factors: {}, reopenedCount: 0, resolved: true, fixHours: 22 },
    ]);
    expect(cal.reopen_rate_pct).toBeGreaterThan(50);
    expect(cal.recommended_weights.recurrence).toBeGreaterThan(0.14);
  });
});

describe("S3 Presigned Storage & Firebase RS256 Token Verification", () => {
  it("builds deterministic AWS SigV4 presigned URLs for S3/MinIO and signed local URLs", () => {
    const s3Url = buildS3PresignedGetUrl({
      endpoint: "http://minio:9000",
      bucket: "city-evidence",
      region: "us-east-1",
      accessKeyId: "icosadmin",
      secretAccessKey: "icossecret123",
      objectKey: "images/sample.jpg",
      expiresInSec: 900,
      now: new Date("2026-06-01T12:00:00Z"),
    });
    expect(s3Url).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
    expect(s3Url).toContain("X-Amz-Signature=");
    expect(s3Url).toContain("/city-evidence/images/sample.jpg?");

    const local = new HybridObjectStorage({ driver: "local", endpoint: "", bucket: "" });
    expect(local.createPresignedGetUrl("img.jpg", 300)).toContain("/api/v1/storage/object?key=img.jpg");
  });

  it("verifies RS256 Firebase JWTs cleanly and rejects bad audience, expiry, or tampered signatures", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const kid = "test-kid-1";
    const signJwt = (payload: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
      const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
      const signer = crypto.createSign("RSA-SHA256");
      signer.update(`${h}.${p}`);
      signer.end();
      const s = signer.sign(privateKey).toString("base64url");
      return `${h}.${p}.${s}`;
    };

    const now = 1750000000;
    const valid = signJwt({
      aud: "demo-proj",
      iss: "https://securetoken.google.com/demo-proj",
      sub: "uid_citizen_9",
      role: "crew",
      exp: now + 3600,
    });
    const ident = verifySignedJwtWithCerts(valid, { [kid]: publicKey }, "demo-proj", now);
    expect(ident.user).toBe("uid_citizen_9");
    expect(ident.role).toBe("crew");
    expect(ident.auth_provider).toBe("firebase");

    const badAud = signJwt({
      aud: "other-proj",
      iss: "https://securetoken.google.com/demo-proj",
      sub: "uid_citizen_9",
      exp: now + 3600,
    });
    expect(() => verifySignedJwtWithCerts(badAud, { [kid]: publicKey }, "demo-proj", now)).toThrow(
      /audience/,
    );

    const expired = signJwt({
      aud: "demo-proj",
      iss: "https://securetoken.google.com/demo-proj",
      sub: "uid_citizen_9",
      exp: now - 10,
    });
    expect(() => verifySignedJwtWithCerts(expired, { [kid]: publicKey }, "demo-proj", now)).toThrow(
      /expired/,
    );

    const parts = valid.split(".");
    const tampered = `${parts[0]}.${Buffer.from('{"aud":"demo-proj","sub":"hacker"}').toString("base64url")}.${parts[2]}`;
    expect(() => verifySignedJwtWithCerts(tampered, { [kid]: publicKey }, "demo-proj", now)).toThrow(
      /signature/,
    );
  });
});

describe("Dashcam Tracking, Open311 Services, Equity Analytics & Prometheus API", () => {
  it("deduplicates sequential dashcam frames and serves crew/metrics/CSV/equity/peer endpoints", async () => {
    const app = createApp({ dev: true });
    const node = new CityNode(true);

    const dash = node.ingestDashcamFrames(
      "amts-bus-42",
      [
        {
          frame_index: 1,
          lat: 23.0385,
          lon: 72.5595,
          confidence: 0.81,
          severity_score: 0.62,
          damage_class: "pothole",
          bbox: [0.3, 0.4, 0.2, 0.2],
        },
        {
          frame_index: 2,
          lat: 23.03852,
          lon: 72.55952,
          confidence: 0.86,
          severity_score: 0.66,
          damage_class: "pothole",
          bbox: [0.31, 0.4, 0.2, 0.2],
        },
        {
          frame_index: 3,
          lat: 23.044,
          lon: 72.565,
          confidence: 0.78,
          severity_score: 0.58,
          damage_class: "alligator_crack",
          bbox: [0.2, 0.5, 0.25, 0.2],
        },
      ],
      "bus_operator",
    );
    expect(dash.frames_received).toBe(3);
    expect(dash.deduplicated_observations).toBe(2);

    const crewPage = await request(app).get("/crew");
    expect(crewPage.status).toBe(200);
    expect(crewPage.text).toContain("Crew Field Portal");

    const metricsRes = await request(app).get("/api/v1/metrics");
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.text).toContain("icos_problems_total");

    const equityRes = await request(app).get("/api/v1/analytics/equity");
    expect(equityRes.status).toBe(200);
    expect(Array.isArray(equityRes.body.road_class_breakdown)).toBe(true);
    expect(equityRes.body.priority_calibration).toHaveProperty("recommended_weights");

    const csvRes = await request(app).get("/api/v1/open-data/problems.csv");
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers["content-type"]).toContain("text/csv");
    expect(csvRes.text).toContain("id,category,damage_class,status");

    const svcRes = await request(app).get("/api/v1/open311/services");
    expect(svcRes.status).toBe(200);
    expect(svcRes.body.some((s: { service_code: string }) => s.service_code === "road_pothole")).toBe(true);

    const svcDefRes = await request(app).get("/api/v1/open311/services/road_pothole");
    expect(svcDefRes.status).toBe(200);
    expect(svcDefRes.body.service_code).toBe("road_pothole");

    const peersRes = await request(app).get("/api/v1/federation/peers");
    expect(peersRes.status).toBe(200);
    expect(Array.isArray(peersRes.body)).toBe(true);

    const tokAdm = (await request(app).post("/api/v1/auth/dev-token").send({ user: "adm1", role: "admin" }))
      .body.token;
    const regPeer = await request(app)
      .post("/api/v1/federation/peers")
      .set("Authorization", `Bearer ${tokAdm}`)
      .send({
        node_id: "gandhinagar-pilot",
        city: "Gandhinagar",
        endpoint_url: "https://gandhinagar.city-os.example/api/v1/federation/bundle",
        public_key_pem:
          "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAgandhinagarKeySample12345678\n-----END PUBLIC KEY-----",
      });
    expect(regPeer.status).toBe(201);
    expect(regPeer.body.node_id).toBe("gandhinagar-pilot");

    const tokCit = (
      await request(app).post("/api/v1/auth/dev-token").send({ user: "cit1", role: "citizen" })
    ).body.token;
    const dashRes = await request(app)
      .post("/api/v1/dashcam/ingest")
      .set("Authorization", `Bearer ${tokCit}`)
      .send({
        vehicle_id: "amts-101",
        frames: [{ frame_index: 1, lat: 23.0385, lon: 72.5595, confidence: 0.77, damage_class: "pothole" }],
      });
    expect(dashRes.status).toBe(201);
    expect(dashRes.body.deduplicated_observations).toBe(1);
  });

  it("enforces DailyBudgetLimiter, bounded HybridObjectStorage RAM eviction, and production auth gates", async () => {
    const budget = new DailyBudgetLimiter();
    expect(budget.tryConsume("gemini", 2)).toBe(true);
    expect(budget.tryConsume("gemini", 2)).toBe(true);
    expect(budget.tryConsume("gemini", 2)).toBe(false);
    expect(budget.remaining("gemini", 2)).toBe(0);
    expect(budget.tryConsume("disabled", 0)).toBe(false);

    const storage = new HybridObjectStorage({ maxObjects: 10, maxBytes: 1024 * 1024 });
    const chunk = Buffer.alloc(400_000, 1);
    await storage.putObject("k1.jpg", chunk);
    await storage.putObject("k2.jpg", chunk);
    await storage.putObject("k3.jpg", chunk);
    expect(storage.hasObject("k1.jpg")).toBe(false);
    expect(storage.hasObject("k2.jpg")).toBe(true);
    expect(storage.hasObject("k3.jpg")).toBe(true);

    const secret = Buffer.from("unit-test-secret-32-bytes-minimum!!");
    const prodApp = createApp({ dev: false, secret });
    const devTokRes = await request(prodApp).post("/api/v1/auth/dev-token").send({ role: "admin" });
    expect(devTokRes.status).toBe(404);

    const unauthProbe = await request(prodApp).post("/api/v1/intelligence/probe").send({});
    expect(unauthProbe.status).toBe(401);

    const citTok = makeToken(secret, "cit_prod", "citizen", 300);
    const forbiddenProbe = await request(prodApp)
      .post("/api/v1/intelligence/probe")
      .set("Authorization", `Bearer ${citTok}`)
      .send({});
    expect(forbiddenProbe.status).toBe(403);

    const admTok = makeToken(secret, "adm_prod", "admin", 300);
    const admProbe = await request(prodApp)
      .post("/api/v1/intelligence/probe")
      .set("Authorization", `Bearer ${admTok}`)
      .send({});
    expect(admProbe.status).toBe(200);
  });
});
