export function buildOpenApiSpec(serverOrigin = "") {
  return {
    openapi: "3.1.0",
    info: {
      title: "Infinity City OS — Global Civic Corridor Intelligence API",
      version: "0.3.0",
      description:
        "Open-source global geospatial civic triage, 13-city benchmark corridor network, duplicate clustering, explainable prioritization, municipal SLA/budget analytics, predictive hotspots, digital twin segments, SHA-256 audit ledger, Open311 v2 compatibility, and Ed25519 federation API.",
      license: {
        name: "MIT",
      },
    },
    servers: serverOrigin ? [{ url: serverOrigin }] : [{ url: "/" }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "HMAC-SHA256",
        },
      },
    },
    paths: {
      "/api/v1/health": {
        get: {
          summary: "Node health & security public configuration",
          responses: { "200": { description: "Healthy node status" } },
        },
      },
      "/api/v1/map/config": {
        get: {
          summary: "Client map configuration & Maps JS attribution metadata",
          responses: { "200": { description: "Google Maps JS loader settings & mapId" } },
        },
      },
      "/api/v1/city/layers": {
        get: {
          summary: "Global bounding box, 13 benchmark global corridors, and pilot network geometry",
          responses: { "200": { description: "Global & pilot geospatial layer definitions" } },
        },
      },
      "/api/v1/city/global": {
        get: {
          summary: "Live risk, moisture, and verified defect telemetry across all 13 global corridors",
          responses: { "200": { description: "Array of global corridor telemetry rows" } },
        },
      },
      "/api/v1/city/search": {
        get: {
          summary: "Global street, corridor, and landmark search via OSM Nominatim + verified corridors",
          parameters: [{ name: "q", in: "query", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Matching global corridors and geometries" } },
        },
      },
      "/api/v1/city/corridor": {
        get: {
          summary: "Live road risk forecast & local Open-Meteo moisture score at any global coordinate",
          parameters: [
            { name: "lat", in: "query", required: true, schema: { type: "number" } },
            { name: "lon", in: "query", required: true, schema: { type: "number" } },
            { name: "name", in: "query", schema: { type: "string" } },
            { name: "road_class", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": { description: "Corridor risk telemetry & nearby verified counts" } },
        },
      },
      "/api/v1/city/weather": {
        get: {
          summary: "Live Open-Meteo precipitation and surface moisture risk for any global coordinate",
          parameters: [
            { name: "lat", in: "query", schema: { type: "number" } },
            { name: "lon", in: "query", schema: { type: "number" } },
            { name: "label", in: "query", schema: { type: "string" } },
          ],
          responses: { "200": { description: "Road surface weather & moisture outlook" } },
        },
      },
      "/api/v1/city/geocode": {
        get: {
          summary: "Global reverse geocoding via Google Geocoding v4 / OSM Nominatim",
          parameters: [
            { name: "lat", in: "query", required: true, schema: { type: "number" } },
            { name: "lon", in: "query", required: true, schema: { type: "number" } },
          ],
          responses: { "200": { description: "Resolved street, neighbourhood, and display address" } },
        },
      },
      "/api/v1/problems": {
        get: {
          summary: "List tracked civic problems sorted by priority with SLA & budget metadata",
          parameters: [
            { name: "status", in: "query", schema: { type: "string" } },
            { name: "bbox", in: "query", schema: { type: "string", example: "23.03,72.55,23.05,72.57" } },
            { name: "min_priority", in: "query", schema: { type: "number" } },
          ],
          responses: { "200": { description: "Array of PublicProblemView objects" } },
        },
      },
      "/api/v1/problems/{pid}": {
        get: {
          summary: "Get problem details and explainable priority factor weights",
          parameters: [{ name: "pid", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Public view & priority breakdown (plus internal timeline when authenticated)",
            },
            "404": { description: "Problem not found" },
          },
        },
      },
      "/api/v1/problems/{pid}/escalate": {
        post: {
          summary: "Escalate active defect into Emergency Mode (4-hour SLA)",
          security: [{ bearerAuth: [] }],
          parameters: [{ name: "pid", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Escalated critical emergency problem view" } },
        },
      },
      "/api/v1/problems/{pid}/upvote": {
        post: {
          summary: "Corroborate an active defect ('Me Too' citizen upvote)",
          parameters: [{ name: "pid", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "Updated problem record with upvote count" },
            "429": { description: "Rate limit exceeded" },
          },
        },
      },
      "/api/v1/problems/{pid}/public-image/{which}": {
        get: {
          summary: "Retrieve EXIF-stripped before/after JPEG for claimed or verified repairs",
          parameters: [
            { name: "pid", in: "path", required: true, schema: { type: "string" } },
            {
              name: "which",
              in: "path",
              required: true,
              schema: { type: "string", enum: ["before", "after"] },
            },
          ],
          responses: {
            "200": { description: "Normalized JPEG image" },
            "403": { description: "Only available once repair is claimed or verified" },
          },
        },
      },
      "/api/v1/triage": {
        post: {
          summary: "Run Stage-1 CV + Gemini multimodal triage preview on photo & note",
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["image"],
                  properties: {
                    image: { type: "string", format: "binary" },
                    category: { type: "string" },
                    emergency: { type: "boolean" },
                    note: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Structured triage result (category, severity, department, action)" },
          },
        },
      },
      "/api/v1/reports": {
        post: {
          summary: "Submit citizen photo + live GPS defect report (EXIF-stripped)",
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["image", "lat", "lon"],
                  properties: {
                    image: { type: "string", format: "binary" },
                    lat: { type: "number" },
                    lon: { type: "number" },
                    accuracy_m: { type: "number" },
                    category: {
                      type: "string",
                      enum: [
                        "pothole",
                        "open_manhole",
                        "fallen_tree",
                        "road_collapse",
                        "drainage_overflow",
                      ],
                    },
                    emergency: { type: "boolean" },
                    note: { type: "string" },
                    turnstile_token: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "Triage result (accepted, needs_review, or rejected)" },
            "401": { description: "Missing or invalid bearer token" },
            "422": {
              description: "Invalid coordinates, unsupported image magic bytes, or Turnstile error",
            },
            "429": { description: "Submission rate limit exceeded" },
          },
        },
      },
      "/api/v1/problems/{pid}/assign": {
        post: {
          summary: "Assign municipal repair crew (Admin only)",
          security: [{ bearerAuth: [] }],
          parameters: [{ name: "pid", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Assigned problem state" } },
        },
      },
      "/api/v1/analytics/wards": {
        get: {
          summary: "Ward, corridor, department & budget analytics plus heatmap intensity points",
          responses: { "200": { description: "Corridor & department breakdown with heatmap weights" } },
        },
      },
      "/api/v1/analytics/transparency": {
        get: {
          summary: "Public transparency stats, resolution rate, average fix hours, and ward leaderboard",
          responses: { "200": { description: "City transparency KPIs & ward ranking" } },
        },
      },
      "/api/v1/analytics/predictions": {
        get: {
          summary:
            "Predictive road-defect hotspot forecast combining complaint history, traffic class & rainfall",
          responses: { "200": { description: "Predicted hotspot corridor scores" } },
        },
      },
      "/api/v1/digital-twin/segments": {
        get: {
          summary: "Corridor Pavement Condition Index (PCI) & spatial telemetry for 3D Digital Twin view",
          responses: { "200": { description: "Array of road segment condition objects" } },
        },
      },
      "/api/v1/leaderboard": {
        get: {
          summary: "Verified citizen contributors leaderboard with civic points and badges",
          responses: { "200": { description: "Ranked citizen contributor list" } },
        },
      },
      "/api/v1/open-data/problems.geojson": {
        get: {
          summary: "Open Data GeoJSON FeatureCollection of mapped road problems",
          responses: { "200": { description: "application/geo+json FeatureCollection" } },
        },
      },
      "/api/v1/open311/requests": {
        get: {
          summary: "Open311 GeoReport v2 compatible list of civic service requests",
          responses: { "200": { description: "Open311 ServiceRequest array" } },
        },
      },
      "/api/v1/federation/bundle": {
        get: {
          summary: "Export Ed25519-signed node state bundle",
          responses: { "200": { description: "Signed federation bundle" } },
        },
      },
      "/api/v1/federation/verify": {
        post: {
          summary: "Verify authenticity of an exported Ed25519 federation bundle",
          responses: { "200": { description: "Verification result" } },
        },
      },
      "/api/v1/analytics/equity": {
        get: {
          summary:
            "Spatial & road-class repair equity metrics, time-to-repair median/mean, and priority calibration",
          responses: { "200": { description: "Equity gap index & calibrated weight diagnostics" } },
        },
      },
      "/api/v1/open-data/problems.csv": {
        get: {
          summary: "Open Data CSV export of mapped civic defects",
          responses: { "200": { description: "text/csv download" } },
        },
      },
      "/api/v1/open311/services": {
        get: {
          summary: "Open311 GeoReport v2 service category catalog",
          responses: { "200": { description: "Array of supported civic service codes" } },
        },
      },
      "/api/v1/dashcam/ingest": {
        post: {
          summary: "Ingest sequential dashcam/video detections with spatial & IoU frame deduplication",
          security: [{ bearerAuth: [] }],
          responses: { "201": { description: "Deduplicated vehicle track summary" } },
        },
      },
      "/api/v1/federation/peers": {
        get: {
          summary: "Discover federated municipal peer nodes",
          responses: { "200": { description: "List of known city nodes" } },
        },
      },
      "/api/v1/metrics": {
        get: {
          summary: "Prometheus text exposition metrics for latency, problems, and ledger integrity",
          responses: { "200": { description: "text/plain Prometheus metrics" } },
        },
      },
      "/api/v1/audit/verify": {
        get: {
          summary: "Verify integrity of append-only SHA-256 hash chain",
          responses: { "200": { description: "Audit ledger head and status" } },
        },
      },
    },
  };
}
