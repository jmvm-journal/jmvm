// JMVM submission API and editor back end (Cloudflare Worker).
// Bindings: DB (D1), FILES (KV), secrets ADMIN_KEY and QUEUE_SECRET, var SITE_ORIGIN.
import { ADMIN_HTML } from "./admin.js";

const STATUSES = ["submitted", "desk_review", "under_review", "revision_requested", "revised", "accepted", "published", "rejected", "withdrawn"];
const MAX_FINAL = 24 * 1024 * 1024;
const MAX_SOURCE = 24 * 1024 * 1024;
const MAX_PDF = 20 * 1024 * 1024;
const GITHUB_REPO = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?(\.git)?\/?$/;
const SHA = /^[0-9a-f]{40}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (req.method === "OPTIONS") return cors(env, new Response(null, { status: 204 }));
      if (p === "/" ) return new Response("JMVM API", { headers: { "content-type": "text/plain" } });
      if (p === "/admin" || p === "/admin/") return html(ADMIN_HTML);
      if (p === "/api/submit" && req.method === "POST") return cors(env, await submit(req, env));
      if (p === "/api/apply" && req.method === "POST") return cors(env, await apply(req, env));
      if (p === "/api/status" && req.method === "GET") return cors(env, await status(url, env));
      if (p === "/api/revise" && req.method === "POST") return cors(env, await revise(req, env));
      if (p === "/api/final" && req.method === "POST") return cors(env, await finalFiles(req, env));
      if (p === "/api/review" && req.method === "GET") return cors(env, await reviewGet(url, env));
      if (p === "/api/review/paper" && req.method === "GET") return cors(env, await reviewPaper(url, env));
      if (p === "/api/review" && req.method === "POST") return cors(env, await reviewPost(req, env));
      if (p === "/api/runner/source" && req.method === "POST") return runnerGuard(req, env, () => sourcePut(req, url, env));
      if (p === "/api/runner/source" && req.method === "GET") return runnerGuard(req, env, () => sourceGet(url, env));
      if (p === "/api/queue" && req.method === "GET") return runnerGuard(req, env, () => queue(env));
      if (p === "/api/result" && req.method === "POST") return runnerGuard(req, env, () => result(req, env));
      if (p === "/api/publish-queue" && req.method === "GET") return runnerGuard(req, env, () => publishQueue(env));
      if (p === "/api/runner/paper" && req.method === "GET") return runnerGuard(req, env, () => runnerPaper(url, env));
      if (p === "/api/published" && req.method === "POST") return runnerGuard(req, env, () => published(req, env));
      if (p.startsWith("/api/admin/")) return guard(req, env.ADMIN_KEY, () => admin(req, url, env));
      return json({ error: "not found" }, 404);
    } catch (e) {
      return cors(env, json({ error: "server error", detail: String(e && e.message || e) }, 500));
    }
  },
};

// ---------- helpers ----------
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
function html(body) {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex",
    "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'" } });
}
function cors(env, res) {
  const h = new Headers(res.headers);
  h.set("access-control-allow-origin", env.SITE_ORIGIN || "*");
  h.set("access-control-allow-methods", "GET, POST, OPTIONS");
  h.set("access-control-allow-headers", "content-type");
  h.set("vary", "origin");
  return new Response(res.body, { status: res.status, headers: h });
}
const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
function randChars(n, alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789") {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => alphabet[x % alphabet.length]).join("");
}
function token() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function sha256(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
}
function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function guard(req, secret, fn) {
  const auth = req.headers.get("authorization") || "";
  const got = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!secret || !same(got, secret)) return json({ error: "unauthorized" }, 401);
  return fn();
}
// The verification runner authenticates with a GitHub Actions OIDC token (no shared secret needed):
// signature checked against GitHub's published keys, issuer, audience, expiry and the workflow's repository.
const OIDC_ISS = "https://token.actions.githubusercontent.com";
let jwksCache = null;
function b64urlBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
async function verifyGithubOidc(jwt, env) {
  const parts = jwt.split(".");
  if (parts.length !== 3) return false;
  const header = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[1])));
  if (header.alg !== "RS256") return false;
  if (!jwksCache || Date.now() - jwksCache.at > 3600 * 1000) {
    const r = await fetch(OIDC_ISS + "/.well-known/jwks");
    jwksCache = { at: Date.now(), keys: (await r.json()).keys };
  }
  const jwk = jwksCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) return false;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!ok) return false;
  const t = Math.floor(Date.now() / 1000);
  const repo = env.RUNNER_REPOSITORY || "jmvm-journal/jmvm";
  return claims.iss === OIDC_ISS && claims.aud === "jmvm-api" && claims.exp > t && claims.nbf <= t + 60 &&
    claims.repository === repo && String(claims.job_workflow_ref || "").startsWith(repo + "/.github/workflows/") &&
    claims.ref === "refs/heads/main";
}
async function runnerGuard(req, env, fn) {
  const auth = req.headers.get("authorization") || "";
  const got = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (env.QUEUE_SECRET && same(got, env.QUEUE_SECRET)) return fn();
  try { if (got && await verifyGithubOidc(got, env)) return fn(); } catch (e) {}
  return json({ error: "unauthorized" }, 401);
}

function str(v, max, required, name) {
  const s = (v == null ? "" : String(v)).trim();
  if (required && !s) throw new Bad(name + " is required");
  if (s.length > max) throw new Bad(name + " is too long (max " + max + " characters)");
  return s;
}
class Bad extends Error {}
async function limited(env, ip, kind, max) {
  const key = "rl/" + kind + "/" + ip + "/" + new Date().toISOString().slice(0, 13);
  const n = parseInt((await env.FILES.get(key)) || "0", 10);
  if (n >= max) return true;
  await env.FILES.put(key, String(n + 1), { expirationTtl: 3700 });
  return false;
}
const paperKey = (id, v) => (!v || v <= 1 ? "paper/" + id : "paper/" + id + "/v" + v);
async function readPdf(file) {
  if (!file || typeof file === "string") throw new Bad("Attach the paper as a PDF file");
  if (file.size > MAX_PDF) throw new Bad("The PDF is larger than 20 MB");
  const buf = await file.arrayBuffer();
  if (new TextDecoder().decode(new Uint8Array(buf.slice(0, 5))) !== "%PDF-") throw new Bad("The paper file is not a PDF");
  return buf;
}
async function authorRow(env, id, tok) {
  const row = await env.DB.prepare("SELECT * FROM submissions WHERE id = ?").bind(id || "").first();
  if (!row || !same(await sha256(tok || ""), row.author_token_hash)) return null;
  return row;
}
async function refereeRow(env, r, t) {
  const rv = await env.DB.prepare("SELECT * FROM reviews WHERE id = ?").bind(r || "").first();
  if (!rv || rv.status === "cancelled" || !same(await sha256(t || ""), rv.token_hash)) return null;
  return rv;
}
function checksOf(row) {
  if (!row.verify_record) return null;
  try { const r = JSON.parse(row.verify_record); return Object.fromEntries(Object.entries(r.checks || {}).map(([k, v]) => [k, !!v.pass])); } catch { return null; }
}
async function log(env, id, actor, kind, detail) {
  await env.DB.prepare("INSERT INTO events (submission_id, at, actor, kind, detail) VALUES (?, ?, ?, ?, ?)")
    .bind(id, now(), actor, kind, detail || null).run();
}

// ---------- public: submit ----------
async function submit(req, env) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  let f;
  try { f = await req.formData(); } catch { return json({ error: "expected a multipart form" }, 400); }
  if (f.get("website")) return json({ error: "rejected" }, 400); // honeypot
  if (await limited(env, ip, "submit", 5)) return json({ error: "too many submissions from this address; try again in an hour" }, 429);
  try {
    const type = str(f.get("article_type"), 20, true, "Article type");
    if (!["research", "note", "verification"].includes(type)) throw new Bad("Unknown article type");
    const title = str(f.get("title"), 300, true, "Title");
    const abstract = str(f.get("abstract"), 5000, true, "Abstract");
    let authors;
    try { authors = JSON.parse(f.get("authors") || "[]"); } catch { throw new Bad("Authors could not be read"); }
    if (!Array.isArray(authors) || !authors.length || authors.length > 30) throw new Bad("Give between 1 and 30 authors");
    authors = authors.map((a, i) => ({
      name: str(a.name, 200, true, "Author " + (i + 1) + " name"),
      affiliation: str(a.affiliation, 300, false, "Affiliation"),
      email: str(a.email, 200, false, "Email"),
      orcid: str(a.orcid, 40, false, "ORCID"),
    }));
    const corr = str(f.get("corresponding_email"), 200, true, "Corresponding email");
    if (!EMAIL.test(corr)) throw new Bad("Corresponding email is not valid");
    const level = str(f.get("level"), 1, true, "Verification level");
    if (!["A", "B", "C"].includes(level)) throw new Bad("Unknown verification level");
    const repo = str(f.get("repo_url"), 300, level === "A", "Repository URL");
    const commit = str(f.get("commit_sha"), 40, level === "A", "Commit").toLowerCase();
    if (level === "A") {
      if (!GITHUB_REPO.test(repo)) throw new Bad("Repository must be a public GitHub repository URL, https://github.com/owner/name");
      if (!SHA.test(commit)) throw new Bad("Commit must be the full 40-character hash");
    }
    const corrTable = str(f.get("correspondence"), 5000, level === "A", "Correspondence table");
    const aiUse = str(f.get("ai_use"), 5000, true, "AI-use statement");
    const paper = f.get("paper");
    if (!paper || typeof paper === "string") throw new Bad("Attach the paper as a PDF file");
    if (paper.size > MAX_PDF) throw new Bad("The PDF is larger than 20 MB");
    const buf = await paper.arrayBuffer();
    const head = new TextDecoder().decode(new Uint8Array(buf.slice(0, 5)));
    if (head !== "%PDF-") throw new Bad("The paper file is not a PDF");
    if (f.get("confirm") !== "yes") throw new Bad("Confirm the author statement");

    const year = new Date().getUTCFullYear();
    const id = "S-" + year + "-" + randChars(6);
    const tok = token();
    await env.FILES.put("paper/" + id, buf, { metadata: { name: String(paper.name || "paper.pdf").slice(0, 200), size: paper.size } });
    const t = now();
    await env.DB.prepare(`INSERT INTO submissions (id, created_at, updated_at, status, article_type, title, abstract, authors_json,
      corresponding_email, msc, level, proof_assistant, repo_url, commit_sha, correspondence, problem_source, ai_use, prior_search,
      registry_id, paper_name, paper_size, author_token_hash, verify_status) VALUES (?, ?, ?, 'submitted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, t, t, type, title, abstract, JSON.stringify(authors), corr, str(f.get("msc"), 200, false, "MSC"), level,
        str(f.get("proof_assistant"), 100, false, "Proof assistant"), repo.replace(/\/$/, "").replace(/\.git$/, ""), commit, corrTable,
        str(f.get("problem_source"), 3000, false, "Problem source"), aiUse, str(f.get("prior_search"), 3000, false, "Prior work search"),
        str(f.get("registry_id"), 100, false, "Registry ID"), String(paper.name || "paper.pdf").slice(0, 200), paper.size,
        await sha256(tok), level === "A" ? "queued" : "not_applicable")
      .run();
    await log(env, id, "author", "submitted", level === "A" ? "verification queued" : null);
    return json({ id, token: tok });
  } catch (e) {
    if (e instanceof Bad) return json({ error: e.message }, 400);
    throw e;
  }
}

// ---------- public: author status ----------
async function status(url, env) {
  const id = url.searchParams.get("id") || "";
  const tok = url.searchParams.get("token") || "";
  const row = await authorRow(env, id, tok);
  if (!row) return json({ error: "No submission with this ID and access key" }, 404);
  const ev = await env.DB.prepare("SELECT at, kind FROM events WHERE submission_id = ? AND actor != 'editor-private' ORDER BY id").bind(id).all();
  let reports = [];
  if (row.decision_at) {
    const rv = await env.DB.prepare("SELECT comments_author, recommendation FROM reviews WHERE submission_id = ? AND status = 'submitted' AND version = ? ORDER BY submitted_at")
      .bind(id, row.version || 1).all();
    reports = rv.results.filter((x) => (x.comments_author || "").trim()).map((x, i) => ({ referee: "Referee " + (i + 1), comments: x.comments_author }));
  }
  return json({ id: row.id, title: row.title, status: row.status, level: row.level, version: row.version || 1, created_at: row.created_at,
    updated_at: row.updated_at, verify_status: row.verify_status, verify_checks: checksOf(row), verify_run_url: row.verify_run_url,
    article_url: row.article_url || null, repo_url: row.repo_url, commit_sha: row.commit_sha,
    decision_letter: row.decision_at ? row.decision_letter : null, decision_at: row.decision_at || null, reports,
    can_revise: row.status === "revision_requested", can_upload_final: ["accepted", "published"].includes(row.status),
    final_name: row.final_name || null, events: ev.results });
}

// ---------- author: revision and final files ----------
async function revise(req, env) {
  let f;
  try { f = await req.formData(); } catch { return json({ error: "expected a multipart form" }, 400); }
  try {
    const row = await authorRow(env, f.get("id"), f.get("token"));
    if (!row) return json({ error: "No submission with this ID and access key" }, 404);
    if (row.status !== "revision_requested") throw new Bad("A revision can only be sent after the editor has asked for one");
    const response = str(f.get("response"), 20000, true, "Response to the referees");
    const buf = await readPdf(f.get("paper"));
    let repo = row.repo_url, commit = row.commit_sha;
    const newCommit = str(f.get("commit_sha"), 40, false, "Commit").toLowerCase();
    const newRepo = str(f.get("repo_url"), 300, false, "Repository URL");
    if (newRepo) { if (!GITHUB_REPO.test(newRepo)) throw new Bad("Repository must be a public GitHub repository URL"); repo = newRepo.replace(/\/$/, "").replace(/\.git$/, ""); }
    if (newCommit) { if (!SHA.test(newCommit)) throw new Bad("Commit must be the full 40-character hash"); commit = newCommit; }
    if (row.level === "A" && !newCommit) throw new Bad("Give the commit of the revised formal project (it may be the same as before)");
    const v = (row.version || 1) + 1;
    const paper = f.get("paper");
    await env.FILES.put(paperKey(row.id, v), buf, { metadata: { name: String(paper.name || "paper.pdf").slice(0, 200), size: paper.size } });
    await env.DB.prepare("INSERT INTO revisions (submission_id, version, created_at, repo_url, commit_sha, response, paper_name, paper_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(row.id, v, now(), repo, commit, response, String(paper.name || "paper.pdf").slice(0, 200), paper.size).run();
    await env.DB.prepare(`UPDATE submissions SET version = ?, repo_url = ?, commit_sha = ?, status = 'revised', paper_name = ?, paper_size = ?,
      decision_at = NULL, verify_status = ?, verify_record = CASE WHEN ? = 'queued' THEN NULL ELSE verify_record END, updated_at = ? WHERE id = ?`)
      .bind(v, repo, commit, String(paper.name || "paper.pdf").slice(0, 200), paper.size, row.level === "A" ? "queued" : row.verify_status,
        row.level === "A" ? "queued" : "", now(), row.id).run();
    await log(env, row.id, "author", "revision " + v + " submitted", row.level === "A" ? "verification queued" : null);
    return json({ ok: true, version: v });
  } catch (e) {
    if (e instanceof Bad) return json({ error: e.message }, 400);
    throw e;
  }
}

async function finalFiles(req, env) {
  let f;
  try { f = await req.formData(); } catch { return json({ error: "expected a multipart form" }, 400); }
  try {
    const row = await authorRow(env, f.get("id"), f.get("token"));
    if (!row) return json({ error: "No submission with this ID and access key" }, 404);
    if (!["accepted", "published"].includes(row.status)) throw new Bad("Source files are requested after acceptance");
    const file = f.get("file");
    if (!file || typeof file === "string") throw new Bad("Attach the LaTeX sources as one .zip or .tar.gz file");
    if (file.size > MAX_FINAL) throw new Bad("The file is larger than 24 MB");
    const name = String(file.name || "sources").slice(0, 200);
    if (!/\.(zip|tar\.gz|tgz|tex)$/i.test(name)) throw new Bad("Use a .zip, .tar.gz or .tex file");
    await env.FILES.put("final/" + row.id, await file.arrayBuffer(), { metadata: { name, size: file.size } });
    await env.DB.prepare("UPDATE submissions SET final_name = ?, final_size = ?, updated_at = ? WHERE id = ?").bind(name, file.size, now(), row.id).run();
    await log(env, row.id, "author", "source files uploaded", name);
    return json({ ok: true });
  } catch (e) {
    if (e instanceof Bad) return json({ error: e.message }, 400);
    throw e;
  }
}

// ---------- referees ----------
async function reviewGet(url, env) {
  const rv = await refereeRow(env, url.searchParams.get("r"), url.searchParams.get("t"));
  if (!rv) return json({ error: "This review link is not valid or has been withdrawn" }, 404);
  const s = await env.DB.prepare("SELECT * FROM submissions WHERE id = ?").bind(rv.submission_id).first();
  return json({ review: { id: rv.id, referee_name: rv.referee_name, status: rv.status, due_date: rv.due_date, version: rv.version,
      recommendation: rv.recommendation, novelty: rv.novelty, significance: rv.significance, exposition: rv.exposition,
      statement_ok: rv.statement_ok, comments_author: rv.comments_author, comments_editor: rv.comments_editor, submitted_at: rv.submitted_at },
    submission: { id: s.id, title: s.title, abstract: s.abstract, article_type: s.article_type, level: s.level, msc: s.msc,
      repo_url: s.repo_url, commit_sha: s.commit_sha, correspondence: s.correspondence, problem_source: s.problem_source,
      ai_use: s.ai_use, prior_search: s.prior_search, verify_status: s.verify_status, verify_checks: checksOf(s), version: s.version || 1 } });
}
async function reviewPaper(url, env) {
  const rv = await refereeRow(env, url.searchParams.get("r"), url.searchParams.get("t"));
  if (!rv) return json({ error: "not found" }, 404);
  const v = await env.FILES.get(paperKey(rv.submission_id, rv.version), { type: "arrayBuffer" });
  if (!v) return json({ error: "not found" }, 404);
  return new Response(v, { headers: { "content-type": "application/pdf", "content-disposition": 'inline; filename="' + rv.submission_id + '-v' + rv.version + '.pdf"' } });
}
async function reviewPost(req, env) {
  const b = await req.json();
  const rv = await refereeRow(env, b.r, b.t);
  if (!rv) return json({ error: "This review link is not valid or has been withdrawn" }, 404);
  if (rv.status !== "invited") return json({ error: "This review has already been " + rv.status }, 400);
  try {
    if (b.action === "decline") {
      await env.DB.prepare("UPDATE reviews SET status = 'declined', comments_editor = ?, submitted_at = ? WHERE id = ?")
        .bind(str(b.comments_editor, 5000, false, "Note"), now(), rv.id).run();
      await log(env, rv.submission_id, "referee", "referee declined");
      return json({ ok: true });
    }
    const rec = str(b.recommendation, 10, true, "Recommendation");
    if (!["accept", "minor", "major", "reject"].includes(rec)) throw new Bad("Unknown recommendation");
    await env.DB.prepare(`UPDATE reviews SET status = 'submitted', recommendation = ?, novelty = ?, significance = ?, exposition = ?, statement_ok = ?,
      comments_author = ?, comments_editor = ?, submitted_at = ? WHERE id = ?`)
      .bind(rec, str(b.novelty, 4000, true, "Novelty"), str(b.significance, 4000, true, "Significance"), str(b.exposition, 4000, true, "Exposition"),
        str(b.statement_ok, 2000, false, "Formal statement"), str(b.comments_author, 30000, false, "Comments to the author"),
        str(b.comments_editor, 10000, false, "Confidential comments"), now(), rv.id).run();
    await log(env, rv.submission_id, "referee", "referee report received");
    return json({ ok: true });
  } catch (e) {
    if (e instanceof Bad) return json({ error: e.message }, 400);
    throw e;
  }
}

// ---------- source archive (GitHub Actions) ----------
async function sourcePut(req, url, env) {
  const id = url.searchParams.get("id") || "", commit = (url.searchParams.get("commit") || "").toLowerCase();
  if (!SHA.test(commit)) return json({ error: "bad commit" }, 400);
  const row = await env.DB.prepare("SELECT id FROM submissions WHERE id = ?").bind(id).first();
  if (!row) return json({ error: "unknown submission" }, 404);
  const buf = await req.arrayBuffer();
  if (buf.byteLength > MAX_SOURCE) return json({ error: "archive too large" }, 413);
  await env.FILES.put("source/" + id + "/" + commit, buf, { metadata: { size: buf.byteLength, at: now() } });
  await log(env, id, "system", "source archived", commit.slice(0, 12));
  return json({ ok: true });
}
async function sourceGet(url, env) {
  const id = url.searchParams.get("id") || "", commit = (url.searchParams.get("commit") || "").toLowerCase();
  const v = await env.FILES.get("source/" + id + "/" + commit, { type: "arrayBuffer" });
  if (!v) return json({ error: "not found" }, 404);
  return new Response(v, { headers: { "content-type": "application/gzip" } });
}

// ---------- public: board application ----------
async function apply(req, env) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  let f;
  try { f = await req.formData(); } catch { return json({ error: "expected a form" }, 400); }
  if (f.get("website")) return json({ error: "rejected" }, 400);
  if (await limited(env, ip, "apply", 5)) return json({ error: "too many applications from this address; try again in an hour" }, 429);
  try {
    const email = str(f.get("email"), 200, true, "Email");
    if (!EMAIL.test(email)) throw new Bad("Email is not valid");
    const id = "A-" + randChars(8);
    await env.DB.prepare(`INSERT INTO applications (id, created_at, name, email, position, institution, roles, areas, assistants,
      publications_url, statement) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, now(), str(f.get("name"), 200, true, "Name"), email, str(f.get("position"), 200, false, "Position"),
        str(f.get("institution"), 300, false, "Institution"), str(f.getAll("roles").join(", "), 300, true, "Role"),
        str(f.get("areas"), 500, true, "Areas"), str(f.get("assistants"), 300, false, "Proof assistants"),
        str(f.get("publications_url"), 500, false, "Publication list"), str(f.get("statement"), 4000, false, "Statement"))
      .run();
    return json({ id });
  } catch (e) {
    if (e instanceof Bad) return json({ error: e.message }, 400);
    throw e;
  }
}

// ---------- verification queue (GitHub Actions) ----------
async function queue(env) {
  // requeue runs that have been "running" for more than 4 hours
  const stale = new Date(Date.now() - 4 * 3600 * 1000).toISOString();
  await env.DB.prepare("UPDATE submissions SET verify_status = 'queued' WHERE verify_status = 'running' AND verify_updated_at < ?").bind(stale).run();
  const rows = (await env.DB.prepare("SELECT id, repo_url, commit_sha FROM submissions WHERE verify_status = 'queued' ORDER BY created_at LIMIT 3").all()).results;
  for (const r of rows) {
    await env.DB.prepare("UPDATE submissions SET verify_status = 'running', verify_updated_at = ? WHERE id = ?").bind(now(), r.id).run();
    await log(env, r.id, "system", "verification started");
  }
  return json({ items: rows.map((r) => ({ id: r.id, repository: r.repo_url, commit: r.commit_sha })) });
}

async function result(req, env) {
  const b = await req.json();
  const row = await env.DB.prepare("SELECT id FROM submissions WHERE id = ?").bind(b.id || "").first();
  if (!row) return json({ error: "unknown submission" }, 404);
  const pass = !!(b.record && b.record.pass);
  await env.DB.prepare("UPDATE submissions SET verify_status = ?, verify_record = ?, verify_run_url = ?, verify_updated_at = ?, updated_at = ? WHERE id = ?")
    .bind(pass ? "passed" : "failed", JSON.stringify(b.record || {}).slice(0, 900000), String(b.run_url || "").slice(0, 300), now(), now(), b.id).run();
  await log(env, b.id, "system", pass ? "verification passed" : "verification failed");
  return json({ ok: true });
}

// ---------- publishing (GitHub Actions) ----------
async function publishQueue(env) {
  const rows = (await env.DB.prepare(`SELECT id, article_type, title, abstract, authors_json, msc, level, proof_assistant, repo_url,
    commit_sha, correspondence, problem_source, ai_use, registry_id, verify_record, created_at, decision_at FROM submissions
    WHERE status = 'accepted' AND (published_at IS NULL OR published_at = '') AND (level != 'A' OR verify_status = 'passed') ORDER BY created_at LIMIT 2`).all()).results;
  return json({ items: rows });
}
async function runnerPaper(url, env) {
  const id = url.searchParams.get("id") || "";
  const row = await env.DB.prepare("SELECT version FROM submissions WHERE id = ?").bind(id).first();
  if (!row) return json({ error: "not found" }, 404);
  const v = await env.FILES.get(paperKey(id, row.version), { type: "arrayBuffer" });
  if (!v) return json({ error: "not found" }, 404);
  return new Response(v, { headers: { "content-type": "application/pdf" } });
}
async function published(req, env) {
  const b = await req.json();
  const row = await env.DB.prepare("SELECT id FROM submissions WHERE id = ? AND status = 'accepted'").bind(b.id || "").first();
  if (!row) return json({ error: "not an accepted submission" }, 404);
  await env.DB.prepare("UPDATE submissions SET status = 'published', published_at = ?, article_url = ?, updated_at = ? WHERE id = ?")
    .bind(now(), String(b.url || "").slice(0, 300), now(), b.id).run();
  await log(env, b.id, "system", "published", String(b.url || ""));
  return json({ ok: true });
}

// ---------- editor back end ----------
async function admin(req, url, env) {
  const p = url.pathname.slice("/api/admin/".length);
  if (p === "submissions") {
    const r = await env.DB.prepare(`SELECT id, created_at, updated_at, status, article_type, title, level, verify_status, corresponding_email
      FROM submissions ORDER BY created_at DESC LIMIT 500`).all();
    return json({ items: r.results });
  }
  if (p === "submission") {
    const id = url.searchParams.get("id") || "";
    const row = await env.DB.prepare("SELECT * FROM submissions WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "not found" }, 404);
    delete row.author_token_hash;
    const ev = await env.DB.prepare("SELECT at, actor, kind, detail FROM events WHERE submission_id = ? ORDER BY id").bind(id).all();
    const rv = await env.DB.prepare(`SELECT id, version, created_at, referee_name, referee_email, status, due_date, recommendation, novelty, significance,
      exposition, statement_ok, comments_author, comments_editor, submitted_at FROM reviews WHERE submission_id = ? ORDER BY created_at`).bind(id).all();
    const rs = await env.DB.prepare("SELECT version, created_at, repo_url, commit_sha, response, paper_name FROM revisions WHERE submission_id = ? ORDER BY version").bind(id).all();
    return json({ item: row, events: ev.results, reviews: rv.results, revisions: rs.results });
  }
  if (p === "paper") {
    const id = url.searchParams.get("id") || "";
    const ver = parseInt(url.searchParams.get("v") || "0", 10);
    const row = await env.DB.prepare("SELECT version FROM submissions WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "not found" }, 404);
    const { value, metadata } = await env.FILES.getWithMetadata(paperKey(id, ver || row.version), { type: "arrayBuffer" });
    if (!value) return json({ error: "not found" }, 404);
    return new Response(value, { headers: { "content-type": "application/pdf",
      "content-disposition": 'inline; filename="' + id + '.pdf"', "x-file-name": encodeURIComponent((metadata && metadata.name) || "") } });
  }
  if (p === "update" && req.method === "POST") {
    const b = await req.json();
    const row = await env.DB.prepare("SELECT id, status FROM submissions WHERE id = ?").bind(b.id || "").first();
    if (!row) return json({ error: "not found" }, 404);
    if (b.status) {
      if (!STATUSES.includes(b.status)) return json({ error: "unknown status" }, 400);
      if (b.status !== row.status) {
        await env.DB.prepare("UPDATE submissions SET status = ?, updated_at = ? WHERE id = ?").bind(b.status, now(), b.id).run();
        await log(env, b.id, "editor", "status: " + b.status);
      }
    }
    if (typeof b.notes === "string") {
      await env.DB.prepare("UPDATE submissions SET editor_notes = ? WHERE id = ?").bind(b.notes.slice(0, 20000), b.id).run();
    }
    if (b.unpublish) {
      // after the article files are removed from the site repository: status back to accepted so it can be republished
      await env.DB.prepare("UPDATE submissions SET published_at = NULL, article_url = NULL, status = 'accepted', updated_at = ? WHERE id = ?").bind(now(), b.id).run();
      await log(env, b.id, "editor", "unpublished");
    }
    if (b.requeue) {
      await env.DB.prepare("UPDATE submissions SET verify_status = 'queued', verify_updated_at = ? WHERE id = ? AND repo_url != ''").bind(now(), b.id).run();
      await log(env, b.id, "editor", "verification requeued");
    }
    return json({ ok: true });
  }
  if (p === "final") {
    const id = url.searchParams.get("id") || "";
    const { value, metadata } = await env.FILES.getWithMetadata("final/" + id, { type: "arrayBuffer" });
    if (!value) return json({ error: "not found" }, 404);
    const name = (metadata && metadata.name) || (id + "-sources");
    return new Response(value, { headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="' + id + "-" + name.replace(/[^A-Za-z0-9._-]/g, "_") + '"' } });
  }
  if (p === "referee" && req.method === "POST") {
    const b = await req.json();
    const row = await env.DB.prepare("SELECT id, version FROM submissions WHERE id = ?").bind(b.id || "").first();
    if (!row) return json({ error: "not found" }, 404);
    const name = String(b.name || "").trim().slice(0, 200);
    if (!name) return json({ error: "referee name is required" }, 400);
    const rid = "R-" + randChars(8), tok = token();
    await env.DB.prepare("INSERT INTO reviews (id, submission_id, version, created_at, referee_name, referee_email, token_hash, status, due_date) VALUES (?, ?, ?, ?, ?, ?, ?, 'invited', ?)")
      .bind(rid, row.id, row.version || 1, now(), name, String(b.email || "").slice(0, 200), await sha256(tok), String(b.due || "").slice(0, 20)).run();
    await log(env, row.id, "editor", "referee invited", name);
    return json({ review_id: rid, link: "referee.html?r=" + rid + "&t=" + tok });
  }
  if (p === "referee-cancel" && req.method === "POST") {
    const b = await req.json();
    await env.DB.prepare("UPDATE reviews SET status = 'cancelled' WHERE id = ? AND status = 'invited'").bind(b.review_id || "").run();
    return json({ ok: true });
  }
  if (p === "decision" && req.method === "POST") {
    const b = await req.json();
    if (!["revision_requested", "accepted", "rejected"].includes(b.status)) return json({ error: "decision must be revision_requested, accepted or rejected" }, 400);
    const row = await env.DB.prepare("SELECT id FROM submissions WHERE id = ?").bind(b.id || "").first();
    if (!row) return json({ error: "not found" }, 404);
    await env.DB.prepare("UPDATE submissions SET status = ?, decision_letter = ?, decision_at = ?, updated_at = ? WHERE id = ?")
      .bind(b.status, String(b.letter || "").slice(0, 30000), now(), now(), b.id).run();
    await log(env, b.id, "editor", "decision: " + b.status);
    return json({ ok: true });
  }
  if (p === "author-link" && req.method === "POST") {
    const b = await req.json();
    const tok = token();
    const r = await env.DB.prepare("UPDATE submissions SET author_token_hash = ? WHERE id = ?").bind(await sha256(tok), b.id || "").run();
    if (!r.meta || !r.meta.changes) return json({ error: "not found" }, 404);
    await log(env, b.id, "editor", "author link reissued");
    return json({ link: "status.html?id=" + encodeURIComponent(b.id) + "&token=" + tok });
  }
  if (p === "applications") {
    const r = await env.DB.prepare("SELECT * FROM applications ORDER BY created_at DESC LIMIT 500").all();
    return json({ items: r.results });
  }
  if (p === "application" && req.method === "POST") {
    const b = await req.json();
    if (b.status && !["new", "contacted", "accepted", "declined"].includes(b.status)) return json({ error: "unknown status" }, 400);
    await env.DB.prepare("UPDATE applications SET status = COALESCE(?, status), notes = COALESCE(?, notes) WHERE id = ?")
      .bind(b.status || null, typeof b.notes === "string" ? b.notes.slice(0, 10000) : null, b.id || "").run();
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}
