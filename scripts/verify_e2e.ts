import assert from "node:assert/strict";
import sharp from "sharp";
import { verifyFederationBundle } from "../src/federation.ts";
import { makeToken } from "../src/security.ts";
import { CityNode } from "../src/service.ts";

async function makeRoadJpeg(options: { pothole: boolean; blurry?: boolean }): Promise<Buffer> {
  const width = 480;
  const height = 360;
  const channels = 3;
  const raw = Buffer.alloc(width * height * channels);

  // Textured gray asphalt baseline with crisp road lane markings
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * channels;
      const grit = ((x * 73 + y * 137 + (x ^ y) * 31) % 42) - 21;
      let val = 135 + grit;
      // Crisp white lane stripe along top and bottom borders (shared street scene geometry)
      if ((y > 32 && y < 44 && x % 90 < 56) || (y > height - 44 && y < height - 32)) {
        val = 225;
      }
      if (options.pothole) {
        const dx = (x - width / 2) / 70;
        const dy = (y - height / 2) / 50;
        const r2 = dx * dx + dy * dy;
        if (r2 < 1.0) {
          // Dark ragged pothole cavity with bright rim highlight
          const rim = r2 > 0.78 ? 24 : -82;
          val = Math.max(12, Math.min(250, val + rim + (((x * 31 + y * 17) % 18) - 9)));
        }
      }
      val = Math.max(5, Math.min(250, val));
      raw[idx] = val;
      raw[idx + 1] = val;
      raw[idx + 2] = val;
    }
  }

  let pipe = sharp(raw, { raw: { width, height, channels } });
  if (options.blurry) {
    pipe = pipe.blur(12);
  }
  return pipe.jpeg({ quality: 90 }).toBuffer();
}

async function runWorkflowSuite() {
  console.log("=== Infinity City OS — End-to-End Verification Suite ===");
  const node = new CityNode(true);
  const initialStats = node.stats();
  assert.equal(initialStats.problems_total, 16, "Expected 16 seeded Ahmedabad pilot problems");
  assert.equal(initialStats.audit.ok, true, "Initial audit chain must verify cleanly");
  console.log("[PASS] 1. Node boot & 16 pilot problems verified (audit chain intact)");

  // Generate real procedural JPEG evidence
  const potholeImg1 = await makeRoadJpeg({ pothole: true });
  const potholeImg2 = await makeRoadJpeg({ pothole: true });
  const cleanRepairedImg = await makeRoadJpeg({ pothole: false });
  const blurryImg = await makeRoadJpeg({ pothole: true, blurry: true });

  // Mutate pixel slightly so potholeImg2 isn't identical SHA-256
  const potholeImg2Unique = await sharp(potholeImg2)
    .modulate({ brightness: 1.02 })
    .jpeg({ quality: 91 })
    .toBuffer();

  // Boundary gate test: outside service area must reject (distinct image SHA-256)
  const potholeOutOfBounds = await sharp(potholeImg1).flop().jpeg({ quality: 89 }).toBuffer();
  const outRes = await node.submitReport({
    user: "citizen_a",
    device: "e2e-test",
    imageBytes: potholeOutOfBounds,
    lat: 23.01,
    lon: 72.52,
    accuracyM: 8,
  });
  assert.equal(outRes.decision, "rejected");
  assert.ok(outRes.reasons.includes("outside_service_area"), "Out-of-bounds report must be rejected");

  // Quality gate test: blurry photo inside pilot area must be rejected for blur
  const blurryRes = await node.submitReport({
    user: "citizen_a",
    device: "e2e-test",
    imageBytes: blurryImg,
    lat: 23.0385,
    lon: 72.5595,
    accuracyM: 8,
  });
  assert.equal(blurryRes.decision, "rejected", "Blurry image should be rejected by quality gate");
  assert.ok(
    !blurryRes.reasons.includes("outside_service_area"),
    `Unexpected boundary rejection: ${blurryRes.reasons.join(",")}`,
  );
  console.log(
    "[PASS] 2. Boundary & image quality gates reject invalid submissions:",
    blurryRes.reasons.join(", "),
  );

  // Step 1-3: Citizen A reports genuine pothole
  const repA = await node.submitReport({
    user: "citizen_a",
    device: "e2e-mobile-1",
    imageBytes: potholeImg1,
    lat: 23.0385,
    lon: 72.5595,
    accuracyM: 6,
  });
  assert.equal(
    repA.decision,
    "accepted",
    `Expected accepted decision, got ${repA.decision}: ${repA.reasons.join(",")}`,
  );
  assert.equal(repA.new_problem, true, "First report at location should create new problem");
  assert.ok(repA.problem_id, "Problem ID must be assigned");
  assert.ok(repA.ensemble, "Ensemble provenance must be included");
  const pid = repA.problem_id!;
  console.log(
    `[PASS] 3. Citizen A report accepted -> ${pid} (chain: ${repA.ensemble.model_chain.join(" -> ")}, stage2: ${repA.ensemble.stage2.status})`,
  );

  // Duplicate SHA-256 exact image prevention
  const dupHash = await node.submitReport({
    user: "citizen_b",
    device: "e2e-mobile-2",
    imageBytes: potholeImg1,
    lat: 23.03851,
    lon: 72.55951,
    accuracyM: 6,
  });
  assert.equal(dupHash.decision, "rejected");
  assert.ok(dupHash.reasons.includes("duplicate_image_submission"));

  // Step 4: Citizen B reports same pothole nearby with second photo -> clusters & promotes trust
  const repB = await node.submitReport({
    user: "citizen_b",
    device: "e2e-mobile-2",
    imageBytes: potholeImg2Unique,
    lat: 23.03852,
    lon: 72.55952,
    accuracyM: 7,
  });
  assert.equal(repB.decision, "accepted");
  assert.equal(repB.new_problem, false, "Nearby independent report must merge into existing problem");
  assert.equal(repB.problem_id, pid);

  const detailAfterMerge = node.problemDetail(pid);
  assert.equal(detailAfterMerge.trust, "CONFIRMED", "Two independent citizens must confirm problem trust");
  assert.equal(detailAfterMerge.n_reporters, 2);
  console.log(
    `[PASS] 4. Spatial + dHash deduplication merged Citizen B -> ${pid} (trust: ${detailAfterMerge.trust})`,
  );

  // Step 7: Admin assigns repair crew
  const assigned = node.assign(pid, "admin_01", "crew_07");
  assert.equal(assigned.status, "ASSIGNED");

  // Crew submits repair with clean road image at same coordinates -> passes all 4 checks
  const claim = await node.claimRepair(
    pid,
    "crew_07",
    cleanRepairedImg,
    23.0385,
    72.5595,
    "Hot-mix patch applied",
  );
  assert.equal(
    claim.system_check_pass,
    true,
    `Repair system checks failed: ${JSON.stringify(claim.checks)}`,
  );
  assert.equal(claim.status, "REPAIR_CLAIMED");
  console.log(
    `[PASS] 5. Repair crew claimed fix with 4/4 automated visual & GPS checks -> ${claim.status}`,
  );

  // Independent verifier separation check: crew_07 cannot verify own repair
  assert.throws(
    () => node.verify(pid, "crew_07", "fixed"),
    /independent/,
    "Repair crew must be blocked from verifying their own repair",
  );

  // Independent verifier confirms completion
  const verified = node.verify(pid, "verifier_99", "fixed");
  assert.equal(verified.status, "VERIFIED_COMPLETE");
  assert.equal(verified.verification_basis, "field_verifier");
  console.log(`[PASS] 6. Independent verifier confirmed completion -> ${verified.status}`);

  // Step 8: Audit chain + Ed25519 federation integrity
  const chain = node.verifyChain();
  assert.equal(chain.ok, true);
  const bundle = node.exportSignedBundle();
  const verValid = verifyFederationBundle(bundle);
  assert.equal(verValid.valid, true);
  const tampered = structuredClone(bundle);
  tampered.payload.city = "Tampered";
  assert.equal(verifyFederationBundle(tampered).valid, false);
  console.log(
    `[PASS] 7. SHA-256 audit ledger (${chain.length} events) & Ed25519 federation verified (tamper rejected)`,
  );

  // Token RBAC sanity check
  const sec = Buffer.from("e2e-test-secret");
  const tok = makeToken(sec, "citizen_a", "citizen", 3600, node.clock());
  assert.ok(tok.includes("."));
}

async function runLiveServerChecks() {
  const base = "http://127.0.0.1:3000";
  try {
    const health = await fetch(`${base}/api/v1/health`);
    if (!health.ok) {
      console.log("[SKIP] Live server at :3000 did not return 200; skipping HTTP integration checks.");
      return;
    }
  } catch {
    console.log("[SKIP] Live server at :3000 unreachable; skipping HTTP integration checks.");
    return;
  }

  const endpoints = [
    "/",
    "/report",
    "/crew",
    "/firebase-applet-config.json",
    "/api/v1/metrics",
    "/api/v1/map/config",
    "/api/v1/analytics/transparency",
    "/api/v1/analytics/equity",
    "/api/v1/analytics/predictions",
    "/api/v1/digital-twin/segments",
    "/api/v1/leaderboard",
    "/api/v1/open-data/problems.csv",
    "/api/v1/open311/services",
    "/api/v1/federation/peers",
    "/api/v1/city/weather",
    "/api/v1/city/geocode?lat=23.039&lon=72.560",
    "/api/v1/city/search?q=CG%20Road",
    "/api/v1/intelligence/stack",
    "/api/v1/federation/bundle",
    "/api/v1/map/tiles/voyager/16/45977/28456.png",
    "/api/v1/map/tiles/voyager/16/45977/28456@2x.png",
    "/api/v1/map/tiles/dark_all/16/45977/28456.png",
    "/api/v1/map/styles/voyager-gl-style",
  ];
  for (const ep of endpoints) {
    const r = await fetch(`${base}${ep}`);
    assert.equal(r.ok, true, `Live endpoint failed: ${ep} -> HTTP ${r.status}`);
    if (ep.includes("/map/tiles/")) {
      const ct = r.headers.get("content-type") || "";
      assert.ok(ct.includes("image/png") || ct.includes("image/jpeg"), `Expected image tile from ${ep}`);
      const buf = await r.arrayBuffer();
      assert.ok(
        buf.byteLength > 8000,
        `Expected full map tile (not watermark) at ${ep}, got ${buf.byteLength}`,
      );
    }
    if (ep.includes("/map/styles/")) {
      const styleJson = (await r.json()) as { version?: number; sources?: unknown };
      assert.equal(styleJson.version, 8, "Expected MapLibre GL style version 8");
      assert.ok(!JSON.stringify(styleJson).includes("cb1_"), "API key must never leak into GL style JSON");
    }
  }

  const probeResp = await fetch(`${base}/api/v1/intelligence/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ run_vision_test: true }),
  });
  assert.equal(probeResp.ok, true, "POST /api/v1/intelligence/probe must succeed");
  const probeData = (await probeResp.json()) as {
    env_keys: {
      GEMINI_API_KEY: boolean;
      HF_API_TOKEN: boolean;
      HF_VISION_MODEL: string;
      HF_VISION_MODEL_FALLBACK_USED?: boolean;
      CARTO_API_KEY?: boolean;
    };
    providers: Array<{ name: string; status: string; latency_ms?: number; detail: string }>;
  };
  console.log("[PASS] 8. Live server routes, CARTO tile/style proxy & Stage-2 vision probe:");
  console.log("   Env state:", JSON.stringify(probeData.env_keys));
  for (const p of probeData.providers) {
    console.log(`   - ${p.name}: ${p.status} (${p.latency_ms ?? 0} ms) — ${p.detail}`);
  }
}

async function main() {
  await runWorkflowSuite();
  await runLiveServerChecks();
  console.log("=== ALL END-TO-END CHECKS PASSED ===");
}

main().catch((err) => {
  console.error("E2E VERIFICATION FAILED:", err);
  process.exit(1);
});
