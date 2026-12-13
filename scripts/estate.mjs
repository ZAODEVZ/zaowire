// Estate Health, estate-wide, light pass (research doc 2770, PR 2; Zaal, TG 29408 and his yes
// in 29418). Scores every repo in the estate owners (config.json: ZAODEVZ, bettercallzaal)
// from the GitHub API alone: no clone, nothing installed, nothing changed. Propose-only.
//
//   node scripts/estate.mjs            writes data/estate-latest.json, appends data/estate-history.jsonl
//
// Checks (each finding carries plain words and the exact fix, like the ZAOOS engine's explain.ts):
//   secrets    a committed secret-looking file (.env, private key, keystore) in the default branch
//   stale-pr   an open PR with no update for 14+ days
//   zombie     no push for 120+ days on a repo that is not archived
//   about      no description, so nobody can tell what the repo is for
// The full engine (drift, quality, loop guards) runs per repo in a later PR; this pass covers
// what the API can answer for every repo at once.
import { config, gh, ghPaged, readJson, today, DATA } from "./lib.mjs";
import fs from "node:fs";
import path from "node:path";

const DAY = 864e5;
const STALE_PR_DAYS = 14;
const ZOMBIE_DAYS = 120;
// Secret-looking files by path. Examples and templates (.env.example, *.sample) are fine.
const SECRET_PATH = /(^|\/)(\.env(\.[a-z0-9_-]+)?|id_rsa|id_ed25519|[^/]*\.pem|[^/]*\.p12|[^/]*\.keystore|[^/]*\.jks|credentials\.json|service-account[^/]*\.json)$/i;
// .env.test holds dummy test values: checked 5 Dec 2026 in bettercallzaal/Agent2 and zaloraV1
// (every value "TEST..." or "your..."), so it is a template, not a secret.
// The allowance applies to the file's own name only, never to a directory: a real .env under
// example/ or samples/ must still be flagged.
const SECRET_OK = /\.(example|sample|template|dist|test)$|example|sample/i;
export const isSecretPath = (p) => SECRET_PATH.test(p) && !SECRET_OK.test(p.split("/").pop());

/** Paths of a git tree response, and whether GitHub cut the listing short (truncated: true). */
export function treeInfo(tree) {
  return { paths: (tree?.tree || []).filter((t) => t.type === "blob").map((t) => t.path), truncated: Boolean(tree?.truncated) };
}

/** Who the token is. A /user error is recorded as a coverage gap, not swallowed: without it,
 *  private repos are not listed and would silently drop out of the score. */
export async function whoAmI(fetchUser) {
  try {
    return { me: (await fetchUser())?.login || null, gap: null };
  } catch (e) {
    return { me: null, gap: `coverage incomplete: /user failed (${String(e.message).slice(0, 80)}), private repos are not counted` };
  }
}

const WEIGHT = { secrets: 30, "stale-pr": 5, zombie: 10, about: 5 };

export const EXPLAIN = {
  secrets: {
    means: "A file that usually holds a password or key is committed to the repo, so anyone who can read the repo may have the key.",
    fix: "Rotate the key first (new key, old one revoked), then remove the file in a PR and add its name to .gitignore. Removing the file alone does not help: the old key stays in git history.",
  },
  "stale-pr": {
    means: "A pull request has sat for two weeks or more with nothing happening, so the work in it is going stale.",
    fix: "Merge it, close it with a one-line reason, or comment what it is waiting on.",
  },
  zombie: {
    means: "Nobody has pushed to this repo in four months or more.",
    fix: "Never archive it (Zaal's law: his past repos keep their history). Give it a revive review: what it is, what is reusable, how it could become something we use. A one-line README note on its status is enough to start.",
  },
  about: {
    means: "The repo has no description, so nobody can tell what it is for at a glance.",
    fix: "Add a one-line description on the repo page (the gear next to About).",
  },
};

export function scoreRepo(findings) {
  const lost = findings.reduce((n, f) => n + (WEIGHT[f.check] || 5) * (f.check === "stale-pr" ? Math.min(f.count || 1, 3) : 1), 0);
  return Math.max(0, 100 - lost);
}

/** The pure part: findings for one repo from its metadata, tree paths and open PRs. */
export function checkRepo(repo, treePaths, openPrs, now = Date.now()) {
  const out = [];
  const secrets = treePaths.filter(isSecretPath);
  if (secrets.length) out.push({ check: "secrets", detail: secrets.slice(0, 5).join(", "), count: secrets.length });
  const stale = openPrs.filter((p) => now - new Date(p.updated_at).getTime() > STALE_PR_DAYS * DAY);
  if (stale.length) out.push({ check: "stale-pr", detail: stale.slice(0, 5).map((p) => `#${p.number}`).join(", "), count: stale.length });
  if (now - new Date(repo.pushed_at).getTime() > ZOMBIE_DAYS * DAY) out.push({ check: "zombie", detail: `last push ${repo.pushed_at.slice(0, 10)}` });
  if (!repo.description) out.push({ check: "about", detail: "no description" });
  return out.map((f) => ({ ...f, ...EXPLAIN[f.check] }));
}

async function main() {
  const repos = [];
  const gaps = [];
  // Asked once: the token is the same for every owner.
  const { me, gap: meGap } = await whoAmI(() => gh("/user", { allowMissing: false }));
  if (meGap) gaps.push(meGap);
  for (const owner of config.estateOwners) {
    // The token's own account lists its private repos through /user/repos; an org through
    // /orgs/<name>/repos; anyone else's account shows public repos only.
    // In GitHub Actions the default token is not a user, so /user is refused; then only public
    // repos are listed (set ZAOWIRE_TOKEN, a personal token, to count private ones too).
    let list;
    if (me && me.toLowerCase() === owner.toLowerCase()) list = await ghPaged(`/user/repos?affiliation=owner&sort=pushed`);
    else list = (await gh(`/orgs/${owner}`)) ? await ghPaged(`/orgs/${owner}/repos?type=all&sort=pushed`) : await ghPaged(`/users/${owner}/repos?type=owner&sort=pushed`);
    repos.push(...list.filter((r) => !r.archived && !r.fork));
  }
  const rows = [];
  for (const r of repos) {
    // An empty repo (GitHub answers 409) has no tree; it is checked on its metadata alone.
    const tree = await gh(`/repos/${r.full_name}/git/trees/${encodeURIComponent(r.default_branch)}?recursive=1`).catch((e) => {
      if (/409/.test(e.message)) return { tree: [], empty: true };
      throw e;
    });
    const { paths, truncated } = treeInfo(tree);
    // Private repos are never named in the public output, so the gap names them only as "a private repo".
    if (truncated) gaps.push(`coverage incomplete: file tree of ${r.private ? "a private repo" : r.full_name} was truncated by GitHub, secret scan may miss files`);
    const prs = (await gh(`/repos/${r.full_name}/pulls?state=open&per_page=100`)) || [];
    const findings = checkRepo(r, paths, prs);
    if (tree?.empty) findings.push({ check: "zombie", detail: "empty repo, nothing was ever pushed", means: "This repo was created but nothing was ever pushed to it.", fix: "Push its first code, or ask Zaal whether to delete it. Never archive a past repo." });
    rows.push({ repo: r.full_name, url: r.html_url, private: r.private, score: scoreRepo(findings), findings });
  }
  rows.sort((a, b) => a.score - b.score || a.repo.localeCompare(b.repo));
  const estateScore = rows.length ? Math.round(rows.reduce((n, r) => n + r.score, 0) / rows.length) : 100;
  // zaowire is public: private repos count toward the score but are never named here.
  const pub = rows.filter((r) => !r.private);
  const priv = rows.filter((r) => r.private);
  const privateSummary = {
    repos: priv.length,
    score: priv.length ? Math.round(priv.reduce((n, r) => n + r.score, 0) / priv.length) : 100,
    findings: priv.reduce((c, r) => { for (const f of r.findings) c[f.check] = (c[f.check] || 0) + 1; return c; }, {}),
  };
  const latest = { date: today(), estateScore, repos: rows.length, private: privateSummary, coverage: { complete: gaps.length === 0, gaps }, rows: pub };
  fs.writeFileSync(path.join(DATA, "estate-latest.json"), JSON.stringify(latest, null, 1) + "\n");
  // The trend: one line per repo per run, so the history is in git.
  const lines = [
    ...pub.map((r) => JSON.stringify({ date: latest.date, repo: r.repo, score: r.score, findings: r.findings.length })),
    JSON.stringify({ date: latest.date, repo: "(private repos)", repos: priv.length, score: privateSummary.score }),
    JSON.stringify({ date: latest.date, repo: "(estate)", repos: rows.length, score: estateScore }),
  ].join("\n");
  fs.appendFileSync(path.join(DATA, "estate-history.jsonl"), lines + "\n");
  console.log(`estate ${estateScore}/100 over ${rows.length} repos`);
  for (const g of gaps) console.log(g);
  console.log(`private: ${priv.length} repos, score ${privateSummary.score}, not named in the output`);
  for (const r of pub.slice(0, 15)) console.log(`${String(r.score).padStart(3)}  ${r.repo}  ${r.findings.map((f) => f.check + (f.count > 1 ? "x" + f.count : "")).join(", ")}`);
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1].endsWith("estate.mjs")) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
