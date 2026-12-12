# 🚀 INFINITY CITY OS

[![CI](https://github.com/Vedrathod21/infinity-city-os/actions/workflows/ci.yml/badge.svg)](https://github.com/Vedrathod21/infinity-city-os/actions/workflows/ci.yml)

*Cloud Dynasty — Beyond Boundaries. Beyond Time.*

---

## 📌 What is this project?

**INFINITY CITY OS** is an open-source, decentralized geospatial civic infrastructure intelligence platform focused on detecting, prioritizing, and independently verifying urban road repairs (piloted on Ahmedabad West corridors). It helps citizens, municipal engineers, field repair crews, and open-data researchers capture geotagged road defects, strip sensitive photo metadata for privacy, group duplicate submissions, score repairs transparently, and prove completion using tamper-evident cryptography.

---

## 🎯 Problem Statement

Many cities, civic developers, and road authorities face challenges such as:
- Duplicate pothole and manhole complaints flooding municipal portals from the same road stretch without geospatial clustering.
- Citizen photos leaking private camera EXIF GPS/device metadata or failing basic sharpness/lighting standards.
- Opaque repair queues where minor issues get fixed before hazardous school-zone, hospital-route, or emergency defects.
- Unverified "repaired" claims with zero optical comparison against the original defect scene.
- Fragile third-party API dependencies where billing surprises or provider rate limits break public civic tools.

---

## ✨ Features

- **Stage-1 Offline-First Vision & EXIF Privacy Stripping**: Pure Node.js/Sharp image normalization strips EXIF metadata cleanly and extracts 7 pavement defect morphologies (`pothole`, `alligator_crack`, `longitudinal_crack`, `transverse_crack`, `rutting_patch`, `open_manhole`, `weathering`) plus approximate hot-mix asphalt fill volume (`reference_scale_cm` optional).
- **Confidence-Gated Stage-2 Multimodal Cascade**: Optional Gemini API (`GEMINI_DAILY_CAP` guarded) and Hugging Face Vision inference enrich uncertain cases (`confidence < 0.85`), falling back gracefully to Stage-1 offline CV if free credits exhaust (`402`) or upstream spikes happen (`503`).
- **Spatial + Perceptual Hash Deduplication & Dashcam Ingest**: Haversine radius + perceptual dHash clustering merges repeated citizen reports, while `/api/v1/dashcam/ingest` deduplicates sequential vehicle camera frames.
- **Explainable 6-Factor Priority, Equity & Calibration**: Transparent 0–100 risk score incorporating severity, corridor class, school/hospital proximity, repeat-failure recurrence, corroboration, and age—paired with `/api/v1/analytics/equity` and empirical weight calibration.
- **4-Check Repair Verification & Dedicated Crew Portal (`/crew`)**: Field repairs require GPS proximity (`<= 40 m`), quality pass, residual defect absence, gradient-orientation `sceneSimilarity` match, and sign-off by an **independent verifier** (`verifier != crew`) or multi-citizen quorum.
- **Zero-Cost Resilient Mapping**: Defaults to CARTO Voyager / Dark Atlas / OSM Leaflet basemaps via server tile caching (`/api/v1/map/tiles/*` with automatic zero-key fallback), with optional Google Maps toggle and Open-Meteo precipitation context.
- **Multilingual PWA & Accessibility (WCAG AA)**: Installable offline-queued Progressive Web App (`/report`) supporting English, हिन्दी (Hindi), and ગુજરાતી (Gujarati), Web Speech voice notes, keyboard map navigation, and screen-reader announcements.
- **Open Civic Standards & Ledger**: Immutable SHA-256 hash-chained audit trail, Ed25519 federated node bundles & peer discovery, Open311 v2 (`services` & `requests`), GeoJSON + CSV exports, Prometheus `/api/v1/metrics`, Docker Compose (`PostGIS + MinIO`), and interactive OpenAPI 3.1 docs (`/docs`).

---

## 🛠️ Tech Stack

- **Runtime & Backend**: Node.js 22+, Express 5, strict TypeScript ESM, `zod`, `multer`, `sharp`
- **Frontend & PWA**: Vanilla HTML/CSS/JS, Cloud Dynasty Dark UI (`tokens.css`), Leaflet, W3C Manifest, IndexedDB Offline Queue, Web Speech API
- **AI & Computer Vision**: Stage-1 Sharp/LogReg Feature Extractor, Google `@google/genai` (confidence & daily-cap gated), Hugging Face Inference Router fallback, optional ONNX/TFLite artifact hooks
- **Auth, Persistence & Storage**: Firebase Authentication + Firestore metadata sync, HMAC-SHA256 RBAC tokens, Hybrid Local / S3-compatible AWS SigV4 Storage (`MinIO` / `R2`), PostgreSQL + PostGIS schema (`docs/schema_postgis.sql`)
- **Geospatial & Open Data**: CARTO Basemap Proxy, OpenStreetMap Nominatim, Open-Meteo Forecast, optional Google Maps Platform, Open311 v2, GeoJSON, CSV, Prometheus
- **Testing & Quality**: Vitest, Supertest, ESLint (`@firebase/eslint-plugin-security-rules`), Prettier, GitHub Actions CI

---

## 📥 Installation

### Local Node.js Setup

```bash
git clone https://github.com/Vedrathod21/infinity-city-os.git
cd infinity-city-os
cp .env.example .env
npm install
npm run dev
```

### Docker Compose (Node App + PostGIS + MinIO)

```bash
docker compose up --build
```

---

## 🚀 How to Use

1. Open `http://localhost:3000/` for the **Live Corridor Map**, **Priority Queue**, **Authority & Equity Analytics**, **Digital Twin**, and **Verified Repairs**.
2. Open `http://localhost:3000/report` to capture a road defect photo with the Guided Capture reticle, live blur/exposure pre-check, GPS lock, and multilingual voice notes (works offline too).
3. Open `http://localhost:3000/crew` for field dispatch, GPS locking (`<= 40 m`), and 4-check optical repair verification.
4. Open `http://localhost:3000/docs` to explore live OpenAPI 3.1 endpoints, GeoJSON, CSV, Open311 v2, Prometheus metrics, and Ed25519 bundle verification.

Run verification checks:

```bash
npm run lint       # TypeScript strict check + Prettier formatting
npx eslint -c eslint.rules.mjs firestore.rules
npm test           # Unit + integration tests
npm run test:e2e   # End-to-end civic lifecycle & API verification
npm run build      # Compile check
```

---

## 🏗️ Project Architecture

The project follows a modular architecture:

- **Input Layer**:
  Citizen PWA (`public/report.html`), Crew Field Portal (`public/crew.html`), sequential dashcam batch endpoint (`/api/v1/dashcam/ingest`), client-side blur/luminance canvas check, Guided Capture framing reticle, Web Speech voice transcription, magic-byte file verification, Sharp EXIF stripping, `zod` schema validation, per-IP/per-user rate limiting, and optional Turnstile verification.
- **Processing Layer**:
  Stage-1 deterministic Sharp morphological CV + 7-class taxonomy + fill-volume estimation (`src/classifier.ts`), confidence- & daily-cap-gated Stage-2 Gemini / Hugging Face ensemble (`src/multiModel.ts`), spatial + dHash duplicate clustering (`src/duplicates.ts`), and background-masked gradient correspondence verification (`src/imaging.ts`).
- **Logic Layer**:
  Explainable 6-factor priority scoring & empirical weight calibration (`src/priority.ts`), Ahmedabad corridor & weather moisture context (`src/cityData.ts`, `src/civicContext.ts`), 5-state repair lifecycle with independent verifier separation of duties (`src/service.ts`), RS256 Firebase + HMAC RBAC (`src/security.ts`), and SHA-256 append-only audit chaining.
- **Output Layer**:
  Accessible Cloud Dynasty web dashboard (`public/dashboard.html`), Ed25519-signed federation bundles & peer directory (`src/federation.ts`), Open311 GeoReport v2, GeoJSON, CSV downloads, Prometheus metrics (`src/metrics.ts`), S3/MinIO AWS SigV4 presigned URLs (`src/storage.ts`), and interactive OpenAPI explorer (`public/docs.html`).

---

## 💡 Why use this project?

- **Zero-Bill Safety by Design**: Works 100% offline/zero-key out of the box using local CV, Open-Meteo, Nominatim, and Leaflet/CARTO fallback; Gemini (`GEMINI_DAILY_CAP=100`) and Google Maps are strictly guarded/opt-in so viral traffic cannot cause surprise bills.
- **Built-in Anti-Corruption Verification**: Forces before/after optical correspondence AND separation of duties so a crew cannot close its own unverified work.
- **Interoperable Open Standards**: Ships with Open311 v2, GeoJSON, CSV, PostGIS schema, and decentralized Ed25519 multi-city federation.

---

## ❓ Frequently Asked Questions (FAQ)

### What is this project?
**INFINITY CITY OS** is an open-source civic road-defect reporting, prioritization, and independent verification platform built for transparent municipal maintenance and smart-city research. See [FAQ.md](./FAQ.md) for detailed answers.

### Is this project free?
Yes. It is released under the MIT License and defaults to zero-cost local computer vision, free open geospatial/weather feeds, and strict budget caps on optional AI keys.

### How can I install it?
Install Node.js 22+, clone the repository, copy `.env.example` to `.env`, run `npm install`, and start with `npm run dev` (or run `docker compose up --build`).

### Can developers contribute?
Yes! Contributions across computer vision models, municipal adapters, localization, and tests are welcome—see [CONTRIBUTING.md](./CONTRIBUTING.md).

### Is it suitable for beginners?
Yes. The codebase is modular TypeScript with zero Python/Docker build requirements for local mode, clean unit/integration tests, and interactive API docs at `/docs`.

---

## ⚠️ External Provider Limits (Not Application Bugs)

- **Hugging Face `HTTP 402` (Free Monthly Credits Exhausted)**: Hugging Face Inference Providers meter free monthly credits **per account**, not per token. Additional tokens from the same account hit the same `402` quota limit until monthly reset or using another account.
- **Gemini `HTTP 503` (Upstream Capacity Spike)**: Occasional `503 UNAVAILABLE` errors come from temporary upstream demand spikes rather than bugs in this codebase.
- **Seamless Offline Continuity**: Whenever Stage-2 cloud providers return `402`, `503`, or hit `GEMINI_DAILY_CAP`, Stage-1 offline CV keeps processing citizen observations, clustering, and repair checks cleanly.

---

## 🤝 Contributing

Contributions are warmly welcomed! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) and review `docs/LIMITATIONS.md` and `SECURITY.md` before submitting a pull request.

---

## 🐛 Issues and Feedback

Found a bug or want to suggest an enhancement? Open an issue using our structured template in [`.github/ISSUE_TEMPLATE/bug_report.md`](./.github/ISSUE_TEMPLATE/bug_report.md) or check [GitHub Issues](https://github.com/Vedrathod21/infinity-city-os/issues).

---

## 📄 License

Distributed under the **MIT License**. See [`LICENSE`](./LICENSE) for details.

---

## ⭐ Support

If you find **INFINITY CITY OS** useful for civic tech, geospatial AI, or open municipal systems:
- Star the repository on GitHub!
- Share feedback or pilot ideas with the author — see [`AUTHOR/ABOUT.md`](./AUTHOR/ABOUT.md).

<!-- GitHub Profile Keywords: CivicTech, SmartCities, GeospatialAI, ComputerVision, PotholeDetection, Open311, Ed25519, TypeScript, NodeJS, PWA, Accessibility, ExplainableAI, PostGIS, OpenData -->
