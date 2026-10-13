import { beforeEach } from "vitest";
import { resetRuntime } from "@/lib/runtime";

// testing.md: offline, deterministic, no env beyond this. Tests that need a DB call createTestDb() (src/test/db.ts).
process.env.STORE_MODE = "mock";
process.env.STORE_MANAGER_MASTER_KEY = "0f".repeat(32); // test-only key
process.env.SYNC_ENABLED = "false";
process.env.DATABASE_PATH = ":memory:";
process.env.MOCK_REVIEW_SECONDS = "1";
process.env.BASE_URL = "http://localhost:3000";
process.env.LOG_LEVEL ??= "silent";
delete process.env.BOOTSTRAP_ADMIN_EMAIL;
delete process.env.BOOTSTRAP_ADMIN_PASSWORD;
delete process.env.TRUST_PROXY;

// Every test starts from a fresh runtime object: no lock, in-flight entry, mock world or counter leaks.
beforeEach(() => {
  resetRuntime();
});
