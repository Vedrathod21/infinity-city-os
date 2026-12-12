# Contributing Guidelines

Thank you for your interest in contributing!

## How to Contribute

1. Fork the repository.
2. Clone your fork.
3. Create a new branch.
4. Make your changes.
5. Test your changes.
6. Commit your changes.
7. Open a Pull Request.

## Code Guidelines

- Write clean and readable code.
- Follow existing coding conventions.
- Add comments where necessary.
- Update documentation when needed.
- Test before submitting changes.

### Local Verification Commands

```bash
npm run lint
npx eslint -c eslint.rules.mjs firestore.rules
npm test
npm run test:e2e
npm run build
```

### Security & Privacy Reminders

- Never commit `.env`, API keys, or service-account JSON credentials.
- All citizen photos must pass `normalizeForStorage()` in `src/imaging.ts` so EXIF metadata is stripped before storage or external triage.
- Review [`SECURITY.md`](./SECURITY.md) before reporting vulnerabilities.

## Reporting Issues

Use GitHub Issues (`.github/ISSUE_TEMPLATE/bug_report.md`) to report bugs or suggest features.

Thank you for helping improve this project!
