# INFINITY CITY OS — Ahmedabad Pothole Intelligence Prototype

[![CI](https://github.com/cloud-dynasty/infinity-city-os/actions/workflows/ci.yml/badge.svg)](https://github.com/cloud-dynasty/infinity-city-os/actions/workflows/ci.yml)

*Cloud Dynasty — Beyond Boundaries. Beyond Time.*

Open-source civic infrastructure intelligence: citizen photo + GPS -> EXIF strip & AI check -> spatial + visual duplicate grouping -> explainable 6-factor priority -> repair tracking -> independent verification, per-city nodes sharing Ed25519-signed open data.

## Quick Start (Node.js 22+)

```bash
npm install
npm run lint       # Strict TypeScript + ESLint check
npm test           # Vitest unit + Supertest API integration suite
npm run test:e2e   # 8-step domain lifecycle & live API verification
npm run build      # TypeScript compile verification
npm run dev        # Runs server on 0.0.0.0:3000 (/, /report, /docs, /api/v1/*)
```

## Architecture

```mermaid
flowchart LR
  Citizen["Citizen PWA (/report)\nEN / HI / GU · Voice · Offline Queue"] -->|EXIF Strip + Magic Bytes + Zod + RateLimit| API["Express API Server (server.ts)"]
  API --> CV1["Stage-1 Local CV\nSharp Quality Gate + LogReg"]
  CV1 -->|Confidence < 0.85| CV2["Stage-2 Cascade (Optional)\nGemini 4 Hydrogen + Hugging Face"]
  CV1 --> Cluster["Duplicate Clustering\nGPS + dHash Similarity"]
  CV2 --> Cluster
  Cluster --> Priority["Explainable 6-Factor Priority\n+ Corridor/Ward Heatmap Analytics"]
  Priority --> Workflow["Dispatch & 4-Check Repair Verification\nIndependent Verifier Enforcement"]
  Workflow --> Ledger["SHA-256 Audit Ledger\n+ Ed25519 Federation + Open311 / GeoJSON"]
  API --> Tiles["Server Tile Proxy (/api/v1/map/*)\nCARTO Voyager/Dark Atlas + Zero-Key Fallback"]
```

## Key Capabilities
- **Testing & CI**: Vitest unit tests (`tests/priority_duplicates_audit.test.ts`), Supertest HTTP integration tests (`tests/api.integration.test.ts`), E2E lifecycle checks (`scripts/verify_e2e.ts`), ESLint + Prettier, and GitHub Actions CI (`.github/workflows/ci.yml`).
- **Accessibility & Multilingual UX**: WCAG AA dark-theme contrast, skip links, keyboard-navigable Leaflet map (`[` / `]` cycling, arrow panning), `<th scope="col">` & table captions, live screen-reader announcements, `prefers-reduced-motion`, and live **English / हिन्दी (Hindi) / ગુજરાતી (Gujarati)** switching.
- **Security Hardening (`SECURITY.md`)**: Magic-byte validation (`JPEG`/`PNG`/`WebP`), Sharp EXIF privacy stripping, `zod` schema validation, per-IP sliding-window rate limiting (`Retry-After` / HTTP `429`), optional Cloudflare Turnstile human check, CSP, HSTS, and server-only API keys.
- **Offline-First PWA & Civic Features**: Installable W3C manifest (`manifest.webmanifest`) + Service Worker (`sw.js`), IndexedDB offline citizen report queue, Web Speech API voice notes, citizen "Me Too" corroboration upvotes (`/api/v1/problems/:pid/upvote`), shareable `/track/:pid` links, status notifications, Before/After repair photo slider, corridor heatmap & ward analytics (`/api/v1/analytics/wards`), and interactive OpenAPI 3.1 explorer (`/docs`, `/api/v1/openapi.json`).

## External Provider Limits (Not Application Bugs)
- **Hugging Face `HTTP 402` (Free Monthly Credits Exhausted)**: Hugging Face Inference Providers track free monthly credits **per account**, not per token. Adding extra tokens (`HF_SECRET_TOKEN2`) from the same Hugging Face account hits the same exhausted quota (`402`). Switching to a separate Hugging Face account with active credits or upgrading to PRO restores Hugging Face Stage-2 inference immediately.
- **Gemini `HTTP 503` (Upstream High-Demand Spike)**: Occasional `503 UNAVAILABLE` responses reflect temporary upstream capacity spikes on Google's model servers rather than a defect in the API integration.
- **Graceful Offline Resilience**: Whenever external Stage-2 cloud providers return `402` or `503`, the Stage-1 local CV pipeline continues handling all citizen submissions, duplicate clustering, and repair verification without interruption.

## What Is Real vs Simulated
Code, unit/integration/E2E tests, geospatial APIs, and the civic verification workflow are real and executed. **Pilot road problems, citizens, crews, and the corridor network in the demo dataset are seeded/synthetic**, and the Stage-1 classifier baseline is trained on synthetic features. See `docs/LIMITATIONS.md` before drawing policy conclusions.

Layout: `server.ts` · `src/` · `tests/` · `public/` · `scripts/` · `docs/` · `SECURITY.md`.
License: MIT.
