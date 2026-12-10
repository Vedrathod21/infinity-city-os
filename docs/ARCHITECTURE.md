# Architecture (TypeScript & Cloud Dynasty Node)

One autonomous node per municipal corridor cluster, written in strict TypeScript ESM (`Node 22 + Express 5`), paired with an accessible progressive web shell (`public/`).

## Core Modules (`src/`)

| Layer | Modules | Responsibility |
|---|---|---|
| 1 Observation & Capture | `server.ts`, `public/report.html`, `public/crew.html`, `src/imaging.ts`, `src/validation.ts` | Multipart EXIF-stripped ingestion, live client canvas blur/exposure pre-check, Guided Capture reticle + reference-scale calibration, Turnstile + per-IP/per-user rate limiting, and sequential dashcam IoU/dHash frame deduplication (`/api/v1/dashcam/ingest`) |
| 2 Vision & Triage Cascade | `src/classifier.ts`, `src/multiModel.ts` | Stage-1 pure TypeScript feature classifier (7 defect classes: `pothole`, `alligator_crack`, `longitudinal_crack`, `transverse_crack`, `rutting_patch`, `open_manhole`, `weathering` + asphalt fill-volume geometry), Stage-2 Gemini structured JSON triage with confidence gating (`GEMINI_MIN_CONFIDENCE`), Hugging Face fallback, and ONNX / TFLite / Vertex AI hooks |
| 3 Spatial Context & Decision | `src/duplicates.ts`, `src/geo.ts`, `src/priority.ts`, `src/cityData.ts`, `src/civicContext.ts` | Spatial + perceptual dHash duplicate clustering, Ahmedabad West corridor segments & sensitive POIs, explainable 0–100 priority scoring + empirical weight calibration, ward/road-class equity analytics (`/api/v1/analytics/equity`), Open-Meteo precipitation risk, and Google Maps / Places / Geocoding + CARTO / OSM fallback |
| 4 Lifecycle, Security & Federation | `src/service.ts`, `src/security.ts`, `src/storage.ts`, `src/federation.ts`, `src/metrics.ts`, `src/openapi.ts` | 5-state repair lifecycle with 4-check optical verification (`gradientCorrespondenceSimilarity` + Sobel histograms), Firebase RS256 ID token + HMAC bearer auth, S3/MinIO AWS SigV4 presigned storage (`HybridObjectStorage`), SHA-256 append-only audit ledger, Ed25519 federation bundles & peer discovery, Open311 v2, GeoJSON + CSV open data exports, and Prometheus `/api/v1/metrics` |

## State Machine & Independent Verification

```
OPEN ──(assign)──> ASSIGNED ──(4-check repair claim)──> REPAIR_CLAIMED ──(verifier != crew OR 2-citizen quorum)──> VERIFIED_COMPLETE
  ^                                                            │                                                           │
  └────────────────────────(new report or verifier "not_fixed")┴───────────────────────────────────────────────────────────┘
                                                           REOPENED
```

A repair claim transitions to `REPAIR_CLAIMED` only if all four checks pass simultaneously:
1. Crew GPS lock is within **40 meters** of the problem centroid.
2. Uploaded after-repair photo clears sharpness and luminance quality gates.
3. Defect classifier no longer detects residual road damage above threshold.
4. `gradientCorrespondenceSimilarity` confirms the background road scene matches the pre-repair photo while masking out the repaired cavity.

## Persistence & Deployment Topologies

- **Hosted Cloud Mode**: Firebase Authentication + Firestore sync alongside deterministic in-memory city-node execution for sub-millisecond priority sorting and tile proxying.
- **Self-Hosted Container Mode**: `docker-compose.yml` provisions the Node 22 app alongside **PostgreSQL 16 + PostGIS 3.4** (`docs/schema_postgis.sql`) and **MinIO S3-compatible object storage**.
