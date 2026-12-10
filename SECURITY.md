# Security Policy & Architecture

**Infinity City OS (Cloud Dynasty)** processes citizen-contributed geospatial road defect imagery and municipal verification workflows. Security and privacy controls are enforced server-side.

## Implemented Controls

- **Image Upload Validation & EXIF Stripping (`src/imaging.ts`)**
  - Uploads are memory-bounded (`14 MiB` Multer limit, `12 MiB` decode cap, max `8000 px` dimension).
  - Magic-byte signature inspection strictly restricts incoming uploads to `JPEG`, `PNG`, and `WebP` (rejecting SVG, HTML, scripts, and disguised payloads).
  - `normalizeForStorage()` re-encodes every image through Sharp without `.keepMetadata()`, removing EXIF GPS coordinates, camera serial numbers, and device timestamps before storage.
- **Schema & Input Validation (`src/validation.ts`)**
  - All JSON, multipart, query, and map proxy inputs are parsed with strict `zod` schemas and bounded coordinate/bbox/tile ranges (`z in [0, 20]`).
- **Rate Limiting & Bot Protection (`src/security.ts`, `server.ts`)**
  - Sliding-window per-IP and per-user rate limiters guard `/api/v1/reports`, `/api/v1/auth/dev-token`, and `/api/v1/problems/:pid/upvote`, returning HTTP `429` with `Retry-After`.
  - Optional Cloudflare Turnstile human verification activates automatically when `TURNSTILE_SECRET_KEY` and `TURNSTILE_SITE_KEY` are configured.
- **Role-Based Access Control & Cryptographic Audit (`src/security.ts`, `src/service.ts`, `src/federation.ts`)**
  - HMAC-SHA256 bearer tokens enforce role separation (`citizen`, `crew`, `verifier`, `admin`) and independent repair verification (the assigned crew is blocked from verifying its own repair).
  - All state transitions append to a hash-linked SHA-256 audit chain and export in Ed25519-signed federation bundles.
- **HTTP Security Headers (`server.ts`)**
  - Enforces `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and `Strict-Transport-Security` over HTTPS.
- **Secret Hygiene**
  - API keys (`CARTO_API_KEY`, `GEMINI_API_KEY`, `HF_API_TOKEN`, `HF_SECRET_TOKEN2`, `TURNSTILE_SECRET_KEY`) remain strictly server-side behind proxy routes and are never committed or leaked to browser clients.

## Supported Versions

| Branch / Version | Security Support |
| --- | --- |
| `main` (`0.1.x`) | Active |

## Reporting a Vulnerability

Please report security issues privately to the project maintainers before public disclosure and allow up to 72 hours for triage and remediation. Never commit credentials or proof-of-concept tokens to issues or pull requests.
