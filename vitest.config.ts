import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "firestore.rules.test.ts"],
    testTimeout: 20000,
  },
});
