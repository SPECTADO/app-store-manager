import { defineConfig } from "drizzle-kit";

// Authoring only (db-schema.md §5): `pnpm db:generate` writes SQL + drizzle/meta/*. `drizzle-kit push` is never used.
export default defineConfig({
  out: "./drizzle",
  schema: "./src/db/schema.ts",
  dialect: "sqlite",
  dbCredentials: { url: "./data/dev.db" },
});
