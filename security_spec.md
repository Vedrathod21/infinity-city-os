# Infinity City OS — Firestore Security Specification (Phase 0)

## 1. Data Invariants

1. **PII Isolation**: User email, phone number, and notification preferences are stored strictly under `/users/{userId}/private/info` and are readable/writable ONLY by `userId == request.auth.uid` or a verified Admin. Public civic profiles live in `/users/{userId}/public/profile` and never contain email or phone fields.
2. **Privilege Isolation (Zero Self-Admin / Zero Role Escalation)**: Users cannot create or mutate `/admins/{uid}`, and cannot self-assign `role: "admin"` or arbitrary `civicPoints` when creating `/users/{userId}/public/profile`. Initial citizen registration is restricted to `role == 'citizen'`, `civicPoints == 0`, `reportsCount == 0`, `verifiedCount == 0`.
3. **Immutable Ownership & Temporal Integrity**: Every record tracks `ownerId == request.auth.uid` on create and preserves `ownerId == existing().ownerId` and `createdAt == existing().createdAt` on update, with `createdAt == request.time` and `updatedAt == request.time`.
4. **Master Gate Relational Integrity**: Subcollection `/problems/{problemId}/actions/{actionId}` requires the parent `/problems/{problemId}` document to exist (`exists(...)`), and verifies actor identity (`actorId == request.auth.uid`).
5. **No Raw Image Blobs & Bounded Payloads**: Citizen reports store normalized server media references (`problemId`, `reportId`) and structured metadata — never base64 binaries. All strings have explicit `.size()` bounds and IDs enforce `^[a-zA-Z0-9_\\-]+$` (max 128 chars).
6. **Terminal State Locking**: Once a `/problems/{problemId}` document reaches terminal `status == 'VERIFIED_COMPLETE'`, standard users cannot reopen or alter it; only an authenticated Admin (`isAdmin()`) can override or correct terminal state.
7. **Bootstrapped Admin Guard**: Admin access checks either `/admins/{uid}` document membership OR the verified runtime bootstrap email (`request.auth.token.email == 'kitoboti30@gmail.com' && request.auth.token.email_verified == true`). Unverified email tokens are strictly rejected.

---

## 2. The "Dirty Dozen" Adversarial Payloads

| # | Attack Vector | Target Path | Malicious Payload / Operation Summary | Expected Defense |
|---|---|---|---|---|
| 1 | **Identity Spoofing** | `/reports/R-spoof` | Citizen sends `ownerId: "victim_uid"` differing from `request.auth.uid`. | `incoming().ownerId == request.auth.uid` rejects write (`PERMISSION_DENIED`). |
| 2 | **Self-Assigned Admin Role** | `/users/{uid}/public/profile` | Citizen creates profile with `{ role: "admin", civicPoints: 9999 }`. | Profile creation locks `role == 'citizen'` and `civicPoints == 0`. |
| 3 | **Email Spoof without Verification** | `/problems/P-000001` | Attacker sets email claim `kitoboti30@gmail.com` with `email_verified: false`. | `isAdmin()` mandates `request.auth.token.email_verified == true`. |
| 4 | **Shadow Ghost Field Injection** | `/problems/P-shadow` | Payload includes valid keys plus unknown `isVerified: true` / `bypassAudit: true`. | `.keys().hasOnly(...)` rejects shadow fields. |
| 5 | **Resource Poisoning (1MB ID/Note)** | `/problems/xxxx...1500chars` | Document ID or `note` string exceeds `128` / `500` byte cap. | `isValidId(id)` + `.size()` guards reject payload. |
| 6 | **PII Cross-User Read** | `/users/victim_uid/private/info` | Non-owner authenticated citizen calls `get()` on another user's private info. | `allow read` restricted strictly to `isOwner(userId) || isAdmin()`. |
| 7 | **Query Scraping / Unscoped List** | `/reports` | Non-admin calls unscoped `list` without matching `resource.data.ownerId == request.auth.uid`. | `allow list` checks `isAdmin() || resource.data.ownerId == request.auth.uid`. |
| 8 | **Terminal State Mutation** | `/problems/P-done` | Non-admin tries `update` changing `status` after document is `VERIFIED_COMPLETE`. | Terminal lock blocks non-admin modifications once `existing().status == 'VERIFIED_COMPLETE'`. |
| 9 | **Client Timestamp Backdating** | `/reports/R-backdate` | Payload specifies client-supplied `createdAt` in the past instead of `request.time`. | `incoming().createdAt == request.time` rejects client timestamps. |
| 10 | **Value Type Poisoning on Allowed Key** | `/problems/P-000001` | Allowed key `upvotes` changed to string `"999999"` or negative `-50`. | `isValidProblem()` runs on every `update` before action diff check. |
| 11 | **Orphaned Subcollection Action** | `/problems/P-nonexistent/actions/A1` | Create action referencing a parent `/problems/{problemId}` that does not exist. | Master Gate `exists(/databases/$(database)/documents/problems/$(problemId))` rejects. |
| 12 | **Admin Collection Tampering** | `/admins/attacker_uid` | Signed-in user attempts to create/write their own admin entry. | `allow write: if false;` on `/admins/{adminId}` blocks all client writes. |
