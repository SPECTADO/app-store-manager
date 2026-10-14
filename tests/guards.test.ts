import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REASON_TEXT } from "@/lib/domain/stats/labels";

// testing.md §2 grep guards. Simple regex lint over the source tree.
const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === "__fixtures__" ? [] : files(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

const rel = (f: string) => path.relative(ROOT, f);
const posix = (f: string) => rel(f).split(path.sep).join("/");
const isTest = (f: string) => /\.test\.tsx?$/.test(f);

/** Source without comments (naive: no comment markers inside strings in the scanned files). */
function code(f: string): string {
  return readFileSync(f, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("grep guards", () => {
  const all = files(SRC);

  it("never cancels a Play review from the app (ADR-0013)", () => {
    const forbidden = ["CANCEL_IN_REVIEW", "AND_SUBMIT"].join("_");
    expect(all.filter((f) => readFileSync(f, "utf8").includes(forbidden)).map(rel)).toEqual([]);
  });

  it("never deletes a TestFlight tester from the whole team", () => {
    const forbidden = ["DELETE /v1/betaTesters/", "{"].join("");
    const pattern = /DELETE\s*\/v1\/betaTesters\/\$?\{/;
    const hits = all.filter((f) => {
      const text = readFileSync(f, "utf8");
      return text.includes(forbidden) || pattern.test(text);
    });
    expect(hits.map(rel)).toEqual([]);
  });

  it("keeps no top-level mutable state in src/lib/{stores,sync,auth} outside runtime.ts (ADR-0011)", () => {
    const scoped = all.filter(
      (f) =>
        /src\/lib\/(stores|sync|auth)\//.test(f.split(path.sep).join("/")) &&
        !f.endsWith(".test.ts") &&
        !f.endsWith("runtime.ts"),
    );
    const topLevelLet = /^(export\s+)?(let|var)\s/m;
    const topLevelCollection = /^(export\s+)?const\s+\w+(\s*:[^=]+)?\s*=\s*new\s+(Map|Set|WeakMap|WeakSet)\b/m;
    const offenders = scoped.filter((f) => {
      const text = readFileSync(f, "utf8");
      return topLevelLet.test(text) || topLevelCollection.test(text);
    });
    expect(offenders.map(rel)).toEqual([]);
  });

  // ── Usage stats (docs/design/stats.md §10 S5) ──────────────────────────────────────────────────────────────

  it("keeps domain/stats pure: no Date.now() or new Date() in its code (time is a parameter)", () => {
    const scoped = all.filter((f) => posix(f).startsWith("src/lib/domain/stats/") && !isTest(f));
    expect(scoped.length).toBeGreaterThan(0);
    const offenders = scoped.filter((f) => /\bDate\.now\b|new Date\(\s*\)/.test(code(f)));
    expect(offenders.map(rel)).toEqual([]);
  });

  it("names the Cloud Storage scope only in google/live/gcs.ts", () => {
    const needle = ["dev", "storage"].join(""); // not spelled out here, so this file does not match
    const hits = files(path.join(ROOT, "src"))
      .concat(files(path.join(ROOT, "tests")))
      .filter((f) => readFileSync(f, "utf8").includes(needle))
      .map(posix);
    expect(hits).toEqual(["src/lib/stores/google/live/gcs.ts"]);
  });

  it("keeps the DB and the audit log out of src/lib/stores (type-only schema imports allowed)", () => {
    const scoped = all.filter((f) => posix(f).startsWith("src/lib/stores/"));
    const valueImport = /^import\s+(?!type\b)[^;]*?from\s+['"](@\/lib\/db[^'"]*|@\/db\/[^'"]*|@\/lib\/audit[^'"]*|drizzle-orm[^'"]*|better-sqlite3)['"]/m;
    const offenders = scoped.filter((f) => valueImport.test(readFileSync(f, "utf8")));
    expect(offenders.map(rel)).toEqual([]);
  });

  it("calls decryptSecret only from stores/registry.ts and backup/target.ts (ARCHITECTURE.md §4, ADR-0022)", () => {
    const callers = all
      .filter((f) => !isTest(f) && !posix(f).startsWith("src/lib/crypto/"))
      .filter((f) => code(f).includes("decryptSecret("))
      .map(posix)
      .sort();
    expect(callers).toEqual(["src/lib/backup/target.ts", "src/lib/stores/registry.ts"]);
  });

  it("calls ensureStatsSetup( only from sync/stats-app.ts, inside the audited setup (ADR-0019)", () => {
    const callers = all
      .filter((f) => !posix(f).startsWith("src/lib/stores/") && !isTest(f))
      .filter((f) => code(f).includes("ensureStatsSetup("))
      .map(posix);
    expect(callers).toEqual(["src/lib/sync/stats-app.ts"]);
    const text = code(path.join(SRC, "lib/sync/stats-app.ts"));
    expect(text.match(/ensureStatsSetup\(/g)).toHaveLength(1);
    expect(text).toMatch(/withAudit\([\s\S]{0,600}action: 'apple\.stats\.setup'[\s\S]{0,600}ensureStatsSetup\(/);
  });
});

describe("doc guards", () => {
  // The in-app hint is the source of truth for which Apple roles can read analytics reports.
  const hint = REASON_TEXT.reporting_role_required.hint;
  const roles = hint.match(/needs the (.+) role\./)?.[1];
  const docs = ["README.md", "docs/design/security.md"];

  it("states the Apple report-reading roles exactly as the reporting_role_required hint", () => {
    expect(roles).toBe("Admin, Sales and Reports, or Finance");
    for (const doc of docs) {
      const text = readFileSync(path.join(ROOT, doc), "utf8").replace(/\s+/g, " ").replace(/\*\*/g, "");
      expect(text, doc).toContain(`${roles} role`);
    }
  });

  it("never claims an App Manager key can read the analytics reports", () => {
    for (const doc of docs) {
      const sentences = readFileSync(path.join(ROOT, doc), "utf8").replace(/\s+/g, " ").split(/(?<=\.)\s/);
      const claims = sentences.filter(
        (s) => /\bread/i.test(s) && /report/i.test(s) && /App Manager/.test(s) && !/\bnot\b|cannot/.test(s),
      );
      expect(claims, doc).toEqual([]);
    }
  });
});
