import crypto from "node:crypto";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { RateLimited, ValidationError } from "../src/errors.ts";
import { matchScore, searchRadius } from "../src/duplicates.ts";
import { verifyFederationBundle } from "../src/federation.ts";
import { decodeImage, detectImageFormat, normalizeForStorage } from "../src/imaging.ts";
import { computePriority, evidenceStrength } from "../src/priority.ts";
import { RateLimiter, makeToken, requireRole, verifyToken } from "../src/security.ts";
import { CityNode } from "../src/service.ts";

async function syntheticPotholeJpeg(pothole = true): Promise<Buffer> {
  const width = 320;
  const height = 240;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const grit = ((x * 73 + y * 137 + (x ^ y) * 31) % 42) - 21;
      let val = 135 + grit;
      if ((y > 24 && y < 34 && x % 70 < 40) || (y > height - 34 && y < height - 24)) val = 225;
      if (pothole) {
        const dx = (x - width / 2) / 52;
        const dy = (y - height / 2) / 38;
        const r2 = dx * dx + dy * dy;
        if (r2 < 1.0) val += r2 > 0.78 ? 24 : -82;
      }
      val = Math.max(5, Math.min(250, val));
      raw[idx] = val;
      raw[idx + 1] = val;
      raw[idx + 2] = val;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .withMetadata({ exif: { IFD0: { Make: "ConfidentialCamera", Model: "GPS-Phone-99" } } })
    .jpeg({ quality: 90 })
    .toBuffer();
}

describe("Explainable Priority Scoring", () => {
  it("weighs severity, road importance, safety risk, recurrence, evidence, and age cleanly", () => {
    const arterial = computePriority({
      lat: 23.038,
      lon: 72.56,
      severityScore: 0.9,
      nReporters: 3,
      meanConfidence: 0.9,
      ageDays: 30,
      priorRepairsNearby: 2,
      fieldConfirmed: false,
    });
    const localLow = computePriority({
      lat: 23.038,
      lon: 72.56,
      severityScore: 0.2,
      nReporters: 1,
      meanConfidence: 0.6,
      ageDays: 1,
      priorRepairsNearby: 0,
      fieldConfirmed: false,
    });

    expect(arterial.score).toBeGreaterThan(localLow.score);
    expect(arterial.band).toBe("high");
    expect(arterial.score).toBeLessThanOrEqual(100);
    expect(arterial.explanation.length).toBeGreaterThan(0);
    expect(evidenceStrength(2, 0.8, false)).toBeCloseTo(0.6, 2);
    expect(evidenceStrength(1, 0.2, true)).toBe(1.0);
  });
});

describe("Spatial + Visual Duplicate Clustering", () => {
  it("clusters nearby identical-hash reports and rejects distant reports", () => {
    expect(searchRadius(10, 10)).toBe(35);
    const same = matchScore(4, 8, 10, 0xf0f0f0f0f0f0f0f0n, [0xf0f0f0f0f0f0f0f0n]);
    expect(same.is_duplicate).toBe(true);
    expect(same.score).toBeGreaterThan(0.8);

    const far = matchScore(120, 8, 10, 0xf0f0f0f0f0f0f0f0n, [0xf0f0f0f0f0f0f0f0n]);
    expect(far.geo).toBe(0);
    expect(far.is_duplicate).toBe(false);
  });
});

describe("Imaging Security & EXIF Privacy", () => {
  it("enforces magic-byte image signatures and strips EXIF metadata", async () => {
    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    expect(detectImageFormat(svg)).toBeNull();
    await expect(decodeImage(svg)).rejects.toThrow(ValidationError);

    const jpegWithExif = await syntheticPotholeJpeg(true);
    expect(detectImageFormat(jpegWithExif)).toBe("jpeg");
    const preMeta = await sharp(jpegWithExif).metadata();
    expect(preMeta.exif).toBeDefined();

    const decoded = await decodeImage(jpegWithExif);
    const clean = await normalizeForStorage(decoded);
    const postMeta = await sharp(clean).metadata();
    expect(postMeta.exif).toBeUndefined();
  });
});

describe("RBAC, Tokens & Sliding-Window RateLimiter", () => {
  it("signs/verifies tokens and enforces sliding-window rate limits", () => {
    const secret = crypto.randomBytes(32);
    const now = 1_800_000_000;
    const tok = makeToken(secret, "citizen_01", "citizen", 60, now);
    const ident = verifyToken(secret, tok, now + 10);
    expect(ident.user).toBe("citizen_01");
    expect(ident.role).toBe("citizen");
    expect(() => requireRole(ident, "admin")).toThrow();

    const rl = new RateLimiter(2, 60);
    rl.check("ip:1.2.3.4", now);
    rl.check("ip:1.2.3.4", now + 5);
    expect(rl.remaining("ip:1.2.3.4", now + 6)).toBe(0);
    expect(() => rl.check("ip:1.2.3.4", now + 10)).toThrow(RateLimited);
    expect(rl.retryAfterSeconds("ip:1.2.3.4", now + 10)).toBe(50);
    // Window expires
    rl.check("ip:1.2.3.4", now + 65);
  });
});

describe("SHA-256 Audit Chain & Ed25519 Federation Integrity", () => {
  it("maintains tamper-evident audit chain across upvote and lifecycle", () => {
    const node = new CityNode(true);
    expect(node.verifyChain().ok).toBe(true);

    const initialUpvotes = node.problemDetail("P-000016").upvotes;
    const beforeUp = node.upvoteProblem("P-000016", "citizen_up_1");
    expect(beforeUp.already_upvoted).toBe(false);
    expect(beforeUp.problem.upvotes).toBe(initialUpvotes + 1);

    const dupUp = node.upvoteProblem("P-000016", "citizen_up_1");
    expect(dupUp.already_upvoted).toBe(true);
    expect(dupUp.problem.upvotes).toBe(initialUpvotes + 1);

    expect(node.verifyChain().ok).toBe(true);
    const bundle = node.exportSignedBundle();
    expect(verifyFederationBundle(bundle).valid).toBe(true);

    const tampered = structuredClone(bundle);
    tampered.payload.city = "ManipulatedCity";
    expect(verifyFederationBundle(tampered).valid).toBe(false);
  });
});
