import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AUDIT_PARAM_KEYS } from "@/lib/audit/params";
import { STORE_USER_SETUP } from "@/lib/domain/store-users";
import { REASON_TEXT } from "@/lib/domain/stats/labels";
import { ADMIN_ONLY_AUDIT_PREFIXES } from "@/lib/services/audit-queries";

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

  // ── v2 rework (docs/design/v2-rework.md §7.4) ──────────────────────────────────────────────────────────────

  it("expires builds only through the batch path: expireBuild( outside src/lib/stores/ only in services/builds.ts, which runs runStoreBatch", () => {
    const callers = all
      .filter((f) => !posix(f).startsWith("src/lib/stores/") && !isTest(f))
      .filter((f) => code(f).includes("expireBuild("))
      .map(posix);
    expect(callers).toEqual(["src/lib/services/builds.ts"]);
    expect(code(path.join(SRC, "lib/services/builds.ts"))).toContain("runStoreBatch(");
  });

  it("never un-expires and never deletes a build", () => {
    // the call form the live adapter really uses (`client.send(op, 'DELETE', `/v1/...`)`) and the plain form
    const callForm = /['"`]DELETE['"`]\s*,\s*['"`]\/v1\/builds\b/;
    const plainForm = /DELETE\s+\/v1\/builds\b/;
    // the guard must not pass vacuously: prove both regexes against sample lines first
    expect("client.send(op, 'DELETE', `/v1/builds/${id}`)").toMatch(callForm);
    expect("DELETE /v1/builds/{id}").toMatch(plainForm);
    expect("client.send('removeBuildFromGroup', 'DELETE', `/v1/betaGroups/${seg(groupId)}/relationships/builds`)").not.toMatch(callForm);

    const live = all.filter((f) => posix(f).startsWith("src/lib/stores/apple/live/") && !isTest(f));
    expect(live.length).toBeGreaterThan(0);
    expect(live.filter((f) => /expired:\s*false/.test(code(f))).map(posix)).toEqual([]);

    const deleting = all.filter((f) => !isTest(f)).filter((f) => callForm.test(code(f)) || plainForm.test(code(f)));
    expect(deleting.map(posix)).toEqual([]);
  });

  it("changes store users only through the account path (services/store-users.ts, runAccountAction)", () => {
    const mutations = [
      "inviteTeamUser(",
      "updateTeamUser(",
      "removeTeamUser(",
      "cancelTeamInvitation(",
      "createDeveloperUser(",
      "updateDeveloperUser(",
      "deleteDeveloperUser(",
      "createGrant(",
      "updateGrant(",
      "deleteGrant(",
    ];
    const outside = all.filter((f) => !posix(f).startsWith("src/lib/stores/") && !isTest(f));
    for (const call of mutations) {
      const callers = outside.filter((f) => code(f).includes(call)).map(posix);
      expect(callers, call).toEqual(["src/lib/services/store-users.ts"]);
    }
    // runAccountAction: used only by store-users.ts (its definition in common.ts and the tests are excluded)
    const runners = all
      .filter((f) => !isTest(f) && posix(f) !== "src/lib/services/common.ts")
      .filter((f) => code(f).includes("runAccountAction("))
      .map(posix);
    expect(runners).toEqual(["src/lib/services/store-users.ts"]);
  });

  it("keeps Play testers read-only: no tester write in the Google adapters and no such member on GoogleStore", () => {
    const write = /(set|update|patch|add|remove)\w*Testers?\s*\(/;
    expect("async addTesters(pkg, track, emails) {").toMatch(write); // the regex does catch the forbidden shape
    const scoped = all.filter(
      (f) => !isTest(f) && (posix(f).startsWith("src/lib/stores/google/") || /^src\/lib\/stores\/mock\/google[^/]*\.ts$/.test(posix(f))),
    );
    expect(scoped.map(posix)).toEqual(expect.arrayContaining(["src/lib/stores/google/interface.ts", "src/lib/stores/mock/google.ts"]));
    expect(scoped.filter((f) => write.test(code(f))).map(posix)).toEqual([]);
  });

  it("hides store-user audit rows from members: every store-user action sits under an admin-only prefix", () => {
    expect([...ADMIN_ONLY_AUDIT_PREFIXES]).toEqual(expect.arrayContaining(["apple.user.", "google.user.", "google.grant."]));
    const storeUserActions = [
      "apple.user.invite",
      "apple.user.update",
      "apple.user.remove",
      "apple.user.invitation_cancel",
      "google.user.invite",
      "google.user.update",
      "google.user.remove",
      "google.grant.set",
    ];
    for (const action of storeUserActions) {
      expect(Object.keys(AUDIT_PARAM_KEYS), action).toContain(action);
      expect(
        ADMIN_ONLY_AUDIT_PREFIXES.some((p) => action.startsWith(p)),
        action,
      ).toBe(true);
    }
    // and the other direction: every action the account path audits is covered (it is the source of those rows)
    const used = [...code(path.join(SRC, "lib/services/store-users.ts")).matchAll(/action:\s*'([a-z._]+)'/g)].map((m) => m[1] ?? "");
    expect(used.length).toBeGreaterThanOrEqual(storeUserActions.length);
    expect(used.filter((a) => !ADMIN_ONLY_AUDIT_PREFIXES.some((p) => a.startsWith(p)))).toEqual([]);
  });

  it("keeps personal data out of audit params (no email / username / name key in AUDIT_PARAM_KEYS)", () => {
    const keys = Object.values(AUDIT_PARAM_KEYS).flat();
    expect(keys.length).toBeGreaterThan(50);
    expect(keys.filter((k) => /email|username|firstName|lastName/i.test(k))).toEqual([]);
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

  it("states the store-user setup title (team key with the Admin role) in README.md and the security doc", () => {
    // W11b writes the sentence; this guard is only required green at the final gate (W12)
    const title = STORE_USER_SETUP.apple.title;
    expect(title).toBe("Store-account users need a team key with the Admin role");
    for (const doc of docs) {
      const text = readFileSync(path.join(ROOT, doc), "utf8").replace(/\s+/g, " ").replace(/\*\*/g, "");
      expect(text, doc).toContain(title);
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
