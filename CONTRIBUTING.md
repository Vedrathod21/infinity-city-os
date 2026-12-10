# Contributing to Infinity City OS

Thank you for helping improve open-source civic road-defect intelligence!

## Local Setup

1. Install Node.js `>= 22`.
2. Copy `.env.example` to `.env` (leave optional keys empty for zero-key offline/pilot mode).
3. Install dependencies and start the development server:

```bash
npm install
npm run dev
```

Or launch the full container stack (Node 22 app + PostGIS + MinIO):

```bash
docker compose up --build
```

## Verification Checklist Before Every PR

Run all checks cleanly before opening a pull request:

```bash
npx prettier --check "server.ts" "src/**/*.ts" "tests/**/*.ts" "scripts/**/*.ts"
npm run build
npx eslint -c eslint.rules.mjs firestore.rules
npm test
npm run test:e2e
```

## Security & Privacy Guidelines

- Never commit `.env`, API keys, or service-account JSON credentials.
- All citizen photos must pass `normalizeForStorage()` in `src/imaging.ts` so EXIF GPS/device headers are stripped before storage or AI triage.
- See `SECURITY.md` for reporting vulnerabilities responsibly.
