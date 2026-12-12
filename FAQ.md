# 🧑‍🔬 Frequently Asked Questions (FAQ) — INFINITY CITY OS

---

## General Questions

### What is INFINITY CITY OS?
**INFINITY CITY OS** is an open-source civic infrastructure intelligence platform that tracks urban road defects from citizen observation through municipal dispatch and independently verified completion. It pairs privacy-safe image processing, duplicate clustering, explainable priority scoring, and tamper-evident cryptographic auditing.

### Why was this project created?
It was created to solve three real civic bottlenecks: duplicate pothole reports overwhelming city teams, lack of transparent reasoning behind which street gets repaired first, and missing visual/independent proof that claimed repairs actually fixed the road.

### Who can use this project?
- Municipal road departments and smart-city engineering teams
- Civic tech builders, students, and open-source contributors
- Urban researchers studying spatial equity, road wear, and Open311/GeoJSON open data

---

## Installation Questions

### How do I install this project?
1. Install Node.js 22 or newer.
2. Clone the repository and copy `.env.example` to `.env`.
3. Run `npm install` followed by `npm run dev`.
4. Visit `http://localhost:3000` (or launch with `docker compose up --build` for PostgreSQL/PostGIS + MinIO).

### What are the requirements?
- **Local / Serverless Mode**: Node.js `>= 22`, npm, and ~200 MB disk space (works with zero external API keys).
- **Full Container Stack (Optional)**: Docker + Docker Compose (`postgis/postgis:16-3.4` and `minio/minio`).

---

## Technical Questions

### Which technologies are used?
- **Backend**: Express 5, strict TypeScript ESM, `sharp` image processing, `zod` validation, Node `crypto` (SHA-256 audit chain + Ed25519 signatures)
- **Frontend**: Progressive Web App (`/report`, `/crew`, `/docs`), Cloud Dynasty dark theme (`tokens.css`), Leaflet, IndexedDB offline sync queue, English/Hindi/Gujarati i18n
- **AI & Geospatial**: Local Stage-1 CV baseline, optional daily-capped Gemini multimodal triage & Hugging Face fallback, Open-Meteo weather, OpenStreetMap Nominatim, CARTO proxy, and Firebase Auth/Firestore integration

### Can I modify the source code?
Yes. Everything is licensed under the permissive **MIT License** (`LICENSE`), so you can customize road corridors (`src/cityData.ts`), priority weights (`src/priority.ts`), or UI themes cleanly.

### Does it support APIs?
Yes. Explore interactive schemas at `/docs` (`/api/v1/openapi.json`), alongside Open311 GeoReport v2 (`/api/v1/open311/services` and `/api/v1/open311/requests`), GeoJSON (`/api/v1/open-data/problems.geojson`), CSV (`/api/v1/open-data/problems.csv`), Ed25519 federation (`/api/v1/federation/bundle`), and Prometheus metrics (`/api/v1/metrics`).

---

## Contribution Questions

### How can I contribute?
Fork the repository, create a feature branch, run `npm run lint`, `npm test`, and `npm run test:e2e`, and submit a Pull Request. Full instructions are in [`CONTRIBUTING.md`](./CONTRIBUTING.md).

### How can I report bugs?
Please file bugs using the GitHub Bug Report template at [`.github/ISSUE_TEMPLATE/bug_report.md`](./.github/ISSUE_TEMPLATE/bug_report.md) with reproduction steps, environment info, and logs or screenshots.

---

## Support

For project questions, collaborations, or maintainer contact:
- **Author Profile**: [`AUTHOR/ABOUT.md`](./AUTHOR/ABOUT.md)
- **Email**: vedrathod2003@gmail.com
- **GitHub**: https://github.com/Vedrathod21
