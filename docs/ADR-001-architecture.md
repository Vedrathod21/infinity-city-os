# ADR-001: Hybrid Open-Standard Civic Architecture

- **Status**: Accepted (2026 Pilot)
- **Context**: Municipal road-defect infrastructure must work reliably on constrained city budgets and flaky 3G/4G field networks while preserving cryptographic accountability and multi-city interoperability.

## Decisions

1. **TypeScript ESM + Express 5 + Sharp Single-Process Node**:
   Consolidating the geospatial API, EXIF-stripping imaging pipeline, Stage-1 CV classifier, and PWA shell into strict TypeScript removes cross-runtime IPC overhead and runs identically on serverless, single VPS, or Docker Compose.
2. **Stage-1 Offline CV Primary + Gated Stage-2 Multimodal Cascade**:
   Every photo first runs deterministic local Stage-1 extraction and blur/exposure gating. Gemini structured triage (`@google/genai`) and Hugging Face inference enrich classification when configured and confidence-gated (`GEMINI_MIN_CONFIDENCE`), while guaranteeing 100% uptime if external APIs time out or quota exhausts.
3. **Zero-Key Tile/Geocoding Resilience Alongside Google Maps Platform**:
   Google Maps JS / Places / Geocoding operate when configured cleanly; server-side `/api/v1/map/tiles/:style/:z/:x/:y` automatically detects CARTO watermark responses or missing keys and seamlessly falls back to OSM/Esri tiles plus Open-Meteo weather.
4. **Decentralized Ed25519 Federation & Open311 Compliance**:
   Each municipal node exports Ed25519-signed bundles and discovers peers without a central registry, while exposing Open311 v2, GeoJSON, CSV, and Prometheus exposition metrics.
5. **Licensing Governance**:
   Provisional repository license remains **MIT** (`LICENSE`) to maximize municipal and civic contributor adoption.
