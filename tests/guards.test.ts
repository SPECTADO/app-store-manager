import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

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
});
