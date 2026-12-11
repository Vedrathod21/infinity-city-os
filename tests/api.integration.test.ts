import sharp from "sharp";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../server.ts";

async function makeTestRoadJpeg(pothole: boolean): Promise<Buffer> {
  const width = 400;
  const height = 300;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const grit = ((x * 73 + y * 137 + (x ^ y) * 31) % 42) - 21;
      let val = 135 + grit;
      if ((y > 28 && y < 38 && x % 80 < 50) || (y > height - 38 && y < height - 28)) val = 225;
      if (pothole) {
        const dx = (x - width / 2) / 62;
        const dy = (y - height / 2) / 44;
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
    .jpeg({ quality: 90 })
    .toBuffer();
}

describe("HTTP API Integration Tests", () => {
  it("exposes health, security headers, Open311, GeoJSON, ward analytics, OpenAPI & audit verify", async () => {
    const app = createApp({ dev: true });

    const health = await request(app).get("/api/v1/health");
    expect(health.status).toBe(200);
    expect(health.body.status).toBe("ok");
    expect(health.headers["x-content-type-options"]).toBe("nosniff");
    expect(health.headers["content-security-policy"]).toContain("default-src 'self'");

    const geo = await request(app).get("/api/v1/open-data/problems.geojson");
    expect(geo.status).toBe(200);
    expect(geo.body.type).toBe("FeatureCollection");
    expect(geo.body.features.length).toBeGreaterThanOrEqual(16);

    const open311 = await request(app).get("/api/v1/open311/requests");
    expect(open311.status).toBe(200);
    expect(Array.isArray(open311.body)).toBe(true);
    expect(open311.body[0]).toHaveProperty("service_request_id");

    const audit = await request(app).get("/api/v1/audit/verify");
    expect(audit.status).toBe(200);
    expect(audit.body.ok).toBe(true);

    const wards = await request(app).get("/api/v1/analytics/wards");
    expect(wards.status).toBe(200);
    expect(Array.isArray(wards.body.corridors)).toBe(true);
    expect(Array.isArray(wards.body.heatmap_points)).toBe(true);

    const openapi = await request(app).get("/api/v1/openapi.json");
    expect(openapi.status).toBe(200);
    expect(openapi.body.openapi).toBe("3.1.0");
    expect(openapi.body.paths).toHaveProperty("/api/v1/reports");

    const docs = await request(app).get("/docs");
    expect(docs.status).toBe(200);
    expect(docs.text).toContain("OpenAPI");

    const manifest = await request(app).get("/manifest.webmanifest");
    expect(manifest.status).toBe(200);
    expect(manifest.headers["content-type"]).toContain("application/manifest+json");
  });

  it("rejects out-of-range map tile coordinates and invalid image magic bytes", async () => {
    const app = createApp({ dev: true });
    const badTile = await request(app).get("/api/v1/map/tiles/voyager/99/0/0.png");
    expect(badTile.status).toBe(422);

    const badStyle = await request(app).get("/api/v1/map/tiles/invalid_style/1/0/0.png");
    expect(badStyle.status).toBe(422);

    const tokRes = await request(app)
      .post("/api/v1/auth/dev-token")
      .send({ user: "citizen_int", role: "citizen" });
    expect(tokRes.status).toBe(200);
    const token = tokRes.body.token as string;

    const svgRes = await request(app)
      .post("/api/v1/reports")
      .set("Authorization", `Bearer ${token}`)
      .field("lat", "23.0385")
      .field("lon", "72.5595")
      .attach("image", Buffer.from("<svg></svg>"), { filename: "fake.jpg", contentType: "image/jpeg" });
    expect(svgRes.status).toBe(201);
    expect(svgRes.body.decision).toBe("rejected");
    expect(svgRes.body.reasons).toContain("image_type_unsupported");
  });

  it("runs complete report -> upvote -> assign -> repair -> independent verify -> public-image HTTP lifecycle", async () => {
    const app = createApp({ dev: true });
    const getToken = async (user: string, role: string) => {
      const r = await request(app).post("/api/v1/auth/dev-token").send({ user, role });
      expect(r.status).toBe(200);
      return r.body.token as string;
    };

    const citizenTok = await getToken("cit_http", "citizen");
    const adminTok = await getToken("adm_http", "admin");
    const crewTok = await getToken("crew_http", "crew");
    const verifierTok = await getToken("ver_http", "verifier");

    const beforeJpeg = await makeTestRoadJpeg(true);
    const rep = await request(app)
      .post("/api/v1/reports")
      .set("Authorization", `Bearer ${citizenTok}`)
      .field("lat", "23.0385")
      .field("lon", "72.5595")
      .field("accuracy_m", "6")
      .field("note", "Deep cavity near junction")
      .attach("image", beforeJpeg, { filename: "pothole.jpg", contentType: "image/jpeg" });

    expect(rep.status).toBe(201);
    expect(rep.body.decision).toBe("accepted");
    const pid = rep.body.problem_id as string;

    // Public before/after endpoint must stay locked until claimed/verified
    const lockedImg = await request(app).get(`/api/v1/problems/${pid}/public-image/before`);
    expect(lockedImg.status).toBe(403);

    // Citizen upvote / Me Too
    const up = await request(app)
      .post(`/api/v1/problems/${pid}/upvote`)
      .send({ client_id: "cit_device_99" });
    expect(up.status).toBe(200);
    expect(up.body.problem.upvotes).toBe(2);

    // Assign & repair
    const assign = await request(app)
      .post(`/api/v1/problems/${pid}/assign`)
      .set("Authorization", `Bearer ${adminTok}`)
      .send({ crew: "crew_http" });
    expect(assign.status).toBe(200);
    expect(assign.body.status).toBe("ASSIGNED");

    const afterJpeg = await makeTestRoadJpeg(false);
    const repair = await request(app)
      .post(`/api/v1/problems/${pid}/repair`)
      .set("Authorization", `Bearer ${crewTok}`)
      .field("lat", "23.0385")
      .field("lon", "72.5595")
      .attach("image", afterJpeg, { filename: "repaired.jpg", contentType: "image/jpeg" });
    expect(repair.status).toBe(201);
    expect(repair.body.system_check_pass).toBe(true);
    expect(repair.body.status).toBe("REPAIR_CLAIMED");

    // Independent verify
    const verify = await request(app)
      .post(`/api/v1/problems/${pid}/verify`)
      .set("Authorization", `Bearer ${verifierTok}`)
      .send({ outcome: "fixed" });
    expect(verify.status).toBe(200);
    expect(verify.body.status).toBe("VERIFIED_COMPLETE");
    expect(verify.body.has_before_image).toBe(true);
    expect(verify.body.has_after_image).toBe(true);

    // Now public before/after images succeed with image/jpeg
    const pubBefore = await request(app).get(`/api/v1/problems/${pid}/public-image/before`);
    expect(pubBefore.status).toBe(200);
    expect(pubBefore.headers["content-type"]).toContain("image/jpeg");

    const pubAfter = await request(app).get(`/api/v1/problems/${pid}/public-image/after`);
    expect(pubAfter.status).toBe(200);
    expect(pubAfter.headers["content-type"]).toContain("image/jpeg");
  });

  it("exposes Firebase config, Google Maps config, multimodal triage preview, emergency escalation, digital twin, predictions, and transparency endpoints", async () => {
    const app = createApp({ dev: true });

    const fbCfg = await request(app).get("/firebase-applet-config.json");
    expect(fbCfg.status).toBe(200);
    expect(fbCfg.body).toHaveProperty("projectId");
    expect(fbCfg.body).toHaveProperty("firestoreDatabaseId");

    const mapCfg = await request(app).get("/api/v1/map/config");
    expect(mapCfg.status).toBe(200);
    expect(mapCfg.body.map_id).toBe("DEMO_MAP_ID");
    expect(mapCfg.body.attribution_id).toBe("gmp_mcp_codeassist_v1_aistudio");

    const transp = await request(app).get("/api/v1/analytics/transparency");
    expect(transp.status).toBe(200);
    expect(typeof transp.body.resolution_rate_pct).toBe("number");
    expect(Array.isArray(transp.body.ward_leaderboard)).toBe(true);
    expect(Array.isArray(transp.body.departments)).toBe(true);

    const preds = await request(app).get("/api/v1/analytics/predictions");
    expect(preds.status).toBe(200);
    expect(Array.isArray(preds.body.predicted_zones)).toBe(true);

    const twin = await request(app).get("/api/v1/digital-twin/segments");
    expect(twin.status).toBe(200);
    expect(Array.isArray(twin.body)).toBe(true);
    expect(twin.body[0]).toHaveProperty("pci_score");

    const lb = await request(app).get("/api/v1/leaderboard");
    expect(lb.status).toBe(200);
    expect(Array.isArray(lb.body)).toBe(true);
    expect(lb.body.length).toBeGreaterThanOrEqual(4);

    // Triage preview endpoint with valid test JPEG + emergency manhole category
    const jpeg = await makeTestRoadJpeg(true);
    const triage = await request(app)
      .post("/api/v1/triage")
      .field("category", "open_manhole")
      .field("emergency", "true")
      .field("note", "Open manhole cover near school gate")
      .attach("image", jpeg, { filename: "hazard.jpg", contentType: "image/jpeg" });
    expect(triage.status).toBe(200);
    expect(triage.headers["x-ratelimit-limit"]).toBe("8");
    expect(triage.body.category).toBe("open_manhole");
    expect(triage.body.is_emergency).toBe(true);
    expect(triage.body.department).toBe("Emergency Response");

    const geoCheck = await request(app).get("/api/v1/city/geocode?lat=23.0385&lon=72.5595");
    expect(geoCheck.status).toBe(200);
    expect(geoCheck.headers["x-ratelimit-limit"]).toBe("25");

    const metroGeo = await request(app).get("/api/v1/city/geocode?lat=23.0928&lon=72.5299");
    expect(metroGeo.status).toBe(200);
    expect(metroGeo.body.fallback_reason).not.toBe("outside_pilot_area");

    const corrCheck = await request(app).get(
      "/api/v1/city/corridor?lat=23.0928&lon=72.5299&name=SG%20Highway&road_class=arterial",
    );
    expect(corrCheck.status).toBe(200);
    expect(corrCheck.headers["x-ratelimit-limit"]).toBe("30");
    expect(corrCheck.body.corridor).toBe("SG Highway");
    expect(corrCheck.body.road_class).toBe("arterial");
    expect(typeof corrCheck.body.risk_score).toBe("number");
    expect(typeof corrCheck.body.predicted_window_days).toBe("number");
    expect(Array.isArray(corrCheck.body.drivers)).toBe(true);

    const seededRes = await request(app).get("/api/v1/problems");
    expect(seededRes.status).toBe(200);
    expect(seededRes.body.length).toBeGreaterThanOrEqual(16);
    expect(seededRes.body.every((p: { trust: string }) => p.trust === "CONFIRMED")).toBe(true);

    // Admin emergency escalation on active seeded defect
    const admRes = await request(app)
      .post("/api/v1/auth/dev-token")
      .send({ user: "adm_esc", role: "admin" });
    const adminTok = admRes.body.token as string;
    const escRes = await request(app)
      .post("/api/v1/problems/P-000001/escalate")
      .set("Authorization", `Bearer ${adminTok}`)
      .send({ note: "Escalated due to school traffic peak" });
    expect(escRes.status).toBe(200);
    expect(escRes.body.is_emergency).toBe(true);
    expect(escRes.body.sla_hours).toBe(4);
    expect(escRes.body.department).toBe("Emergency Response");
  });

  it("serves Live Global Corridor Map layers, telemetry, global search, global weather & global geocode without fake defects", async () => {
    const app = createApp({ dev: true });

    const layers = await request(app).get("/api/v1/city/layers");
    expect(layers.status).toBe(200);
    expect(Array.isArray(layers.body.global_bbox)).toBe(true);
    expect(layers.body.global_bbox.length).toBe(4);
    expect(Array.isArray(layers.body.global_corridors)).toBe(true);
    expect(layers.body.global_corridors.length).toBeGreaterThanOrEqual(13);

    const globalRes = await request(app).get("/api/v1/city/global");
    expect(globalRes.status).toBe(200);
    expect(Array.isArray(globalRes.body)).toBe(true);
    expect(globalRes.body.length).toBeGreaterThanOrEqual(13);

    const pilotNode = globalRes.body.find((c: { id: string }) => c.id === "GLB-AMD-01");
    expect(pilotNode).toBeTruthy();
    expect(pilotNode.is_pilot_node).toBe(true);
    expect(pilotNode.verified_nearby_count).toBeGreaterThanOrEqual(16);

    const tokyo = globalRes.body.find((c: { id: string }) => c.id === "GLB-TYO-09");
    expect(tokyo).toBeTruthy();
    expect(tokyo.city).toBe("Tokyo");
    expect(tokyo.verified_nearby_count).toBe(0);
    expect(typeof tokyo.risk_score).toBe("number");

    const globalSearch = await request(app).get("/api/v1/city/search?q=Tokyo");
    expect(globalSearch.status).toBe(200);
    expect(Array.isArray(globalSearch.body)).toBe(true);
    expect(globalSearch.body.some((x: { name: string }) => x.name.includes("Tokyo"))).toBe(true);

    const globalGeo = await request(app).get("/api/v1/city/geocode?lat=35.6895&lon=139.7006");
    expect(globalGeo.status).toBe(200);
    expect(globalGeo.body.fallback_reason).not.toBe("outside_pilot_area");

    const londonWeather = await request(app).get(
      "/api/v1/city/weather?lat=51.5074&lon=-0.1225&label=London",
    );
    expect(londonWeather.status).toBe(200);
    expect(londonWeather.body.city).toBe("London");

    const problemsRes = await request(app).get("/api/v1/problems");
    expect(problemsRes.status).toBe(200);
    expect(problemsRes.body[0].city).toBe("Ahmedabad");
    expect(problemsRes.body[0].country).toBe("India");
    expect(problemsRes.body[0].region).toBe("South Asia");

    const wardsGlobal = await request(app).get("/api/v1/analytics/wards");
    expect(wardsGlobal.status).toBe(200);
    expect(wardsGlobal.body.global_corridors_count).toBeGreaterThanOrEqual(13);
    expect(wardsGlobal.body.regions_count).toBeGreaterThanOrEqual(7);
    expect(Array.isArray(wardsGlobal.body.global_corridors)).toBe(true);
    expect(wardsGlobal.body.global_corridors.length).toBeGreaterThanOrEqual(13);

    const predsGlobal = await request(app).get("/api/v1/analytics/predictions");
    expect(predsGlobal.status).toBe(200);
    expect(Array.isArray(predsGlobal.body.global_predicted_zones)).toBe(true);
    expect(predsGlobal.body.global_predicted_zones.length).toBeGreaterThanOrEqual(13);

    const transpGlobal = await request(app).get("/api/v1/analytics/transparency");
    expect(transpGlobal.status).toBe(200);
    expect(transpGlobal.body.global_corridors_monitored).toBeGreaterThanOrEqual(13);
    expect(Array.isArray(transpGlobal.body.global_corridor_board)).toBe(true);
    expect(transpGlobal.body.global_corridor_board.length).toBeGreaterThanOrEqual(13);

    const twinGlobal = await request(app).get("/api/v1/digital-twin/segments?scope=global");
    expect(twinGlobal.status).toBe(200);
    expect(Array.isArray(twinGlobal.body)).toBe(true);
    expect(twinGlobal.body.length).toBeGreaterThanOrEqual(13);
    expect(twinGlobal.body[0]).toHaveProperty("pci_score");
    expect(twinGlobal.body[0]).toHaveProperty("city");
    expect(twinGlobal.body[0]).toHaveProperty("country");
    expect(twinGlobal.body[0]).toHaveProperty("region");
  });
});
