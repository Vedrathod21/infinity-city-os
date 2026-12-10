import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const RULES_PATH = path.resolve("firestore.rules");
const BLUEPRINT_PATH = path.resolve("firebase-blueprint.json");

describe("Firestore Security Rules & Blueprint Invariants (Dirty Dozen Verification)", () => {
  const rulesText = fs.readFileSync(RULES_PATH, "utf8");
  const blueprint = JSON.parse(fs.readFileSync(BLUEPRINT_PATH, "utf8")) as {
    entities: Record<string, { required?: string[]; properties: Record<string, unknown> }>;
    firestore: Record<string, { schema: { $ref: string } }>;
  };

  it("covers all blueprint collections with explicit match blocks and default-deny safety net", () => {
    expect(rulesText).toContain("rules_version = '2';");
    expect(rulesText).toMatch(/match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;/);

    const requiredMatches = [
      "/admins/{adminId}",
      "/users/{userId}/public/{docId}",
      "/users/{userId}/private/{docId}",
      "/problems/{problemId}",
      "/actions/{actionId}",
      "/reports/{reportId}",
      "/leaderboard/{userId}",
    ];
    for (const m of requiredMatches) {
      expect(rulesText).toContain(m);
    }

    for (const def of Object.values(blueprint.firestore)) {
      const refName = def.schema.$ref.replace("#/entities/", "");
      expect(blueprint.entities[refName]).toBeDefined();
    }
  });

  it("enforces Dirty Dozen invariants: verified email admin guard, strict schemas, immutable fields, and temporal checks", () => {
    // 1 & 2: Identity & self-admin escalation prevention
    expect(rulesText).toContain("incoming().role == 'citizen'");
    expect(rulesText).toContain("incoming().ownerId == request.auth.uid");

    // 3: Email spoof prevention (requires email_verified == true)
    expect(rulesText).toContain("request.auth.token.email_verified == true");
    expect(rulesText).toContain("kitoboti30@gmail.com");

    // 4 & 5: Shadow field blocking (.hasOnly) & resource ID bounds
    expect(rulesText).toContain(".keys().hasOnly([");
    expect(rulesText).toContain("isValidId(id)");
    expect(rulesText).toContain("^[a-zA-Z0-9_\\\\-]+$");

    // 6 & 7: PII isolation & scoped list queries
    expect(rulesText).toMatch(
      /match \/users\/\{userId\}\/private\/\{docId\}[\s\S]*isOwner\(userId\) \|\| isAdmin\(\)/,
    );
    expect(rulesText).toMatch(
      /match \/reports\/\{reportId\}[\s\S]*allow list: if isSignedIn\(\) && \(isAdmin\(\) \|\| existing\(\)\.ownerId == request\.auth\.uid\)/,
    );

    // 8 & 9: Terminal state locking & request.time enforcement
    expect(rulesText).toContain("existing().status != 'VERIFIED_COMPLETE'");
    expect(rulesText).toContain("incoming().createdAt == request.time");
    expect(rulesText).toContain("incoming().updatedAt == request.time");

    // 10, 11 & 12: Master gate parent existence & locked /admins
    expect(rulesText).toContain("exists(/databases/$(database)/documents/problems/$(problemId))");
    expect(rulesText).toMatch(
      /match \/admins\/\{adminId\}[\s\S]*allow list, create, update, delete: if false;/,
    );
  });
});
