import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    // better-sqlite3 is a native addon: one process per worker
    pool: "forks",
    testTimeout: 10_000,
    // `pnpm test:coverage` (CI: .github/workflows/sonar.yml) writes coverage/lcov.info for SonarQube Cloud.
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      reporter: ["text-summary", "lcov"],
    },
  },
});
