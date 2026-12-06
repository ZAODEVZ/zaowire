import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRepo, scoreRepo, isSecretPath, treeInfo, whoAmI } from "../scripts/estate.mjs";

const NOW = Date.parse("2026-12-05T00:00:00Z");
const repo = (over = {}) => ({ full_name: "o/r", pushed_at: "2026-12-01T00:00:00Z", description: "A thing", ...over });
const checks = (f) => f.map((x) => x.check).sort();

test("a healthy repo has no findings and scores 100", () => {
  const f = checkRepo(repo(), ["README.md", ".env.example", "packages/core/.env.test"], [], NOW);
  assert.deepEqual(f, []);
  assert.equal(scoreRepo(f), 100);
});

test("a committed .env or private key is flagged; templates and test files are not", () => {
  assert.deepEqual(checks(checkRepo(repo(), [".env"], [], NOW)), ["secrets"]);
  assert.deepEqual(checks(checkRepo(repo(), ["keys/deploy.pem"], [], NOW)), ["secrets"]);
  assert.deepEqual(checkRepo(repo(), [".env.example", ".env.sample", "a/.env.test"], [], NOW), []);
});

test("an open PR untouched for 14+ days is stale; a fresh one is not", () => {
  const prs = [{ number: 1, updated_at: "2026-11-01T00:00:00Z" }, { number: 2, updated_at: "2026-12-04T00:00:00Z" }];
  const f = checkRepo(repo(), [], prs, NOW);
  assert.equal(f[0].check, "stale-pr");
  assert.equal(f[0].detail, "#1");
});

test("no push for 120+ days is a zombie; no description is flagged; each finding has plain words and a fix", () => {
  const f = checkRepo(repo({ pushed_at: "2026-06-01T00:00:00Z", description: null }), [], [], NOW);
  assert.deepEqual(checks(f), ["about", "zombie"]);
  assert.ok(f.every((x) => x.means && x.fix));
  assert.equal(scoreRepo(f), 85);
});

test("a real .env under an example or samples directory is flagged; the allowance is for the file name only", () => {
  assert.deepEqual(checks(checkRepo(repo(), ["example/.env"], [], NOW)), ["secrets"]);
  assert.deepEqual(checks(checkRepo(repo(), ["samples/app/.env.production", "examples/keys/id_rsa"], [], NOW)), ["secrets"]);
  assert.equal(isSecretPath("example/.env"), true);
  assert.equal(isSecretPath(".env.example"), false);
  assert.equal(isSecretPath("example/.env.example"), false);
  assert.equal(isSecretPath("config/env.sample"), false);
});

test("a truncated git tree is reported, not treated as a complete listing", () => {
  const t = treeInfo({ truncated: true, tree: [{ type: "blob", path: "a" }, { type: "tree", path: "d" }] });
  assert.deepEqual(t, { paths: ["a"], truncated: true });
  assert.equal(treeInfo({ tree: [] }).truncated, false);
});

test("a /user error is recorded as coverage incomplete, not swallowed", async () => {
  const bad = await whoAmI(async () => { throw new Error("/user: 403 Resource not accessible"); });
  assert.equal(bad.me, null);
  assert.match(bad.gap, /^coverage incomplete: .*private repos are not counted/);
  const ok = await whoAmI(async () => ({ login: "zaal" }));
  assert.deepEqual(ok, { me: "zaal", gap: null });
});
