# INFINITY CITY OS — Ahmedabad Pothole Intelligence Prototype
*Cloud Dynasty — Beyond Boundaries. Beyond Time.*

Open-source civic infrastructure intelligence: citizen photo + GPS -> AI check -> duplicate grouping -> priority -> repair tracking -> independent verification, per-city nodes that share signed open data.

## Quick start (Node.js 22+)
```bash
npm install
npm run build      # TypeScript compile check
npm run lint       # Strict type & unused-symbol lint
npm test           # Full 8-step end-to-end verification + live API probe
npm run dev        # Runs server on 0.0.0.0:3000 (/, /report, /api/v1/*)
```

## Architecture & Live Services
- **Core Civic Engine (`src/`, `server.ts`)**: Offline Sharp quality gate + logistic regression Stage-1 CV triage, spatial + dHash duplicate grouping, 6-factor explainable prioritization, 4-check automated repair verification, SHA-256 tamper-evident audit ledger, and Ed25519 federation bundles.
- **Geospatial Canvas (`public/dashboard.html`, `public/report.html`)**: Interactive Leaflet command map powered by server-proxied **CARTO Basemaps** (`Dark Atlas`, `Voyager`, and GL style via `/api/v1/map/*`), **OpenStreetMap Nominatim** street search & reverse geocoding, and **Open-Meteo** live Ahmedabad precipitation/moisture risk.
- **Optional Stage-2 Cloud Escalation (`src/multiModel.ts`)**: When Stage-1 confidence is borderline (`< 0.85`), optional server-side escalation runs in parallel across `GEMINI_API_KEY` (`gemini-4-hydrogen`) and `HF_SECRET_TOKEN2` / `HF_API_TOKEN` (`HF_VISION_MODEL`, defaulting safely to `google/vit-base-patch16-224`).

## External Provider Limits (Not Application Bugs)
- **Hugging Face `HTTP 402` (Free Monthly Credits Exhausted)**: Hugging Face Inference Providers track free monthly credits **per account**, not per token. Adding extra tokens (`HF_SECRET_TOKEN2`) from the same Hugging Face account hits the same exhausted quota (`402`). Switching to a separate Hugging Face account with active credits or upgrading to PRO restores Hugging Face Stage-2 inference immediately.
- **Gemini `HTTP 503` (Upstream High-Demand Spike)**: Occasional `503 UNAVAILABLE` responses reflect temporary upstream capacity spikes on Google's model servers rather than a defect in the API integration.
- **Graceful Offline Resilience**: Whenever external Stage-2 cloud providers return `402` or `503`, the Stage-1 local CV pipeline continues handling all citizen submissions, duplicate clustering, and repair verification without interruption.

## What is real vs simulated
Code, tests, geospatial APIs, and the workflow are real and executed. **Pilot road problems, citizens, crews, and the corridor network in the demo dataset are seeded/synthetic**, and the Stage-1 classifier baseline is trained on synthetic features. See `docs/LIMITATIONS.md` before drawing policy conclusions.

Layout: `server.ts` · `src/` · `public/` · `scripts/` · `docs/` · `VERIFICATION.txt`.
License: MIT (provisional; licence choice should be confirmed, e.g. Apache-2.0/AGPL-3.0, before publishing).
