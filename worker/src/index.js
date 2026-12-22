// JMVM submission API and editor back end (Cloudflare Worker).
// Bindings: DB (D1), FILES (KV), secrets ADMIN_KEY, QUEUE_SECRET (optional), RESEND_KEY (optional), ZENODO_TOKEN (optional),
// vars SITE_ORIGIN, RUNNER_REPOSITORY, ZENODO_MODE ("publish" or "draft").
import { ADMIN_HTML } from "./admin.js";

const STATUSES = ["submitted", "desk_review", "under_review", "revision_requested", "revised", "accepted", "published", "rejected", "withdrawn"];
const MAX_FINAL = 24 * 1024 * 1024;
const MAX_SOURCE = 24 * 1024 * 1024;
const MAX_PDF = 20 * 1024 * 1024;
// any public git host over https (GitHub, GitLab, Codeberg, ...): host with a dot, 2 to 6 path segments
const GIT_REPO = /^https:\/\/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(\/[A-Za-z0-9_.~-]+){2,6}\/?$/;
const UPLOAD = "upload"; // repo_url value when the author uploaded an archive instead of naming a repository
const MAX_ARCHIVE = 24 * 1024 * 1024;
const FROM = "Journal of Machine-Verified Mathematics <jmvm@informaze.org>";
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
      if (p === "/api/project" && req.method === "POST") return cors(env, await reproject(req, env));
      if (p === "/api/final" && req.method === "POST") return cors(env, await finalFiles(req, env));
      if (p === "/api/review" && req.method === "GET") return cors(env, await reviewGet(url, env));
      if (p === "/api/review/paper" && req.method === "GET") return cors(env, await reviewPaper(url, env));
      if (p === "/api/review/source" && req.method === "GET") return cors(env, await reviewSource(url, env));
      if (p === "/api/recover" && req.method === "POST") return cors(env, await recover(req, env));
      if (p === "/api/review" && req.method === "POST") return cors(env, await reviewPost(req, env));
      if (p === "/api/runner/source" && req.method === "POST") return runnerGuard(req, env, () => sourcePut(req, url, env));
      if (p === "/api/runner/source" && req.method === "GET") return runnerGuard(req, env, () => sourceGet(url, env));
      if (p === "/api/queue" && req.method === "GET") return runnerGuard(req, env, () => queue(env));
      if (p === "/api/result" && req.method === "POST") return runnerGuard(req, env, () => result(req, env));
      if (p === "/api/publish-queue" && req.method === "GET") return runnerGuard(req, env, () => publishQueue(env));
      if (p === "/api/runner/paper" && req.method === "GET") return runnerGuard(req, env, () => runnerPaper(url, env));
      if (p === "/api/published" && req.method === "POST") return runnerGuard(req, env, () => published(req, env));
      if (p === "/api/runner/doi" && req.method === "POST") return runnerGuard(req, env, () => reserveDoi(req, env));
      if (p === "/api/runner/stamped" && req.method === "POST") return runnerGuard(req, env, () => stampedPut(req, url, env));
      if (p === "/api/runner/zenodo-sync" && req.method === "POST") return runnerGuard(req, env, () => zenodoSync(env));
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
function normRepo(r) { return r.replace(/\/$/, "").replace(/\.git$/, ""); }
// Project archive uploaded instead of a repository: zip or tar.gz, stored under source/<id>/<hash>.
// The hash (first 40 hex digits of its SHA-256) takes the place of the commit everywhere.
async function readArchive(file) {
  if (!file || typeof file === "string" || !file.size) return null;
  if (file.size > MAX_ARCHIVE) throw new Bad("The project archive is larger than 24 MB (leave out the .lake build folder)");
  const buf = await file.arrayBuffer();
  const b = new Uint8Array(buf.slice(0, 4));
  const zip = b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
  const gz = b[0] === 0x1f && b[1] === 0x8b;
  if (!zip && !gz) throw new Bad("The project archive must be a .zip or .tar.gz file");
  const d = await crypto.subtle.digest("SHA-256", buf);
  const hash = Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("").slice(0, 40);
  return { buf, hash, name: String(file.name || "project").slice(0, 200) };
}
async function sendMail(env, to, subject, text, id, kind) {
  if (!env.RESEND_KEY) return false;
  try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST",
      headers: { authorization: "Bearer " + env.RESEND_KEY, "content-type": "application/json", "user-agent": "jmvm-api/1.0" },
      body: JSON.stringify({ from: FROM, to: [to], subject, text }) });
    if (id) await log(env, id, "system", r.ok ? "email sent: " + kind : "email failed: " + kind, r.ok ? null : String(r.status));
    return r.ok;
  } catch (e) {
    if (id) await log(env, id, "system", "email failed: " + kind, String(e.message || e));
    return false;
  }
}
const statusLink = (env, id, tok) => (env.SITE_ORIGIN || "https://jmvm.informaze.org") + "/status.html?id=" + encodeURIComponent(id) + "&token=" + encodeURIComponent(tok);
const SIGNOFF = "\n\n-- \nJournal of Machine-Verified Mathematics\nhttps://jmvm.informaze.org\nThis message was sent automatically.";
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
function verifyErrorOf(row) {
  if (!row.verify_record) return null;
  try { return JSON.parse(row.verify_record).error || null; } catch { return null; }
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
  const hp = !!(f.get("hp_x9") || f.get("website")); // honeypot: kept and flagged, never rejected (browser autofill can fill it)
  if (await limited(env, ip, "submit", 5)) return json({ error: "too many submissions from this address; try again in an hour" }, 429);
  try {
    const type = str(f.get("article_type"), 20, false, "Article type") || "research";
    if (!["research", "note", "verification"].includes(type)) throw new Bad("Unknown article type");
    const title = str(f.get("title"), 300, true, "Title");
    const abstract = str(f.get("abstract"), 5000, false, "Abstract");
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
    const level = str(f.get("level"), 1, false, "Verification level") || "C";
    if (!["A", "B", "C"].includes(level)) throw new Bad("Unknown verification level");
    let repo = "", commit = "", archive = null;
    if (level === "A") {
      archive = await readArchive(f.get("project_archive"));
      if (archive) { repo = UPLOAD; commit = archive.hash; }
      else {
        repo = str(f.get("repo_url"), 300, true, "Repository URL (or a project archive)");
        commit = str(f.get("commit_sha"), 40, true, "Commit").toLowerCase();
        if (!GIT_REPO.test(repo)) throw new Bad("Repository must be the https address of a public git repository, e.g. https://github.com/owner/name");
        if (!SHA.test(commit)) throw new Bad("Commit must be the full 40-character hash");
        repo = normRepo(repo);
      }
    }
    const corrTable = str(f.get("correspondence"), 5000, level === "A", "Correspondence table");
    const aiUse = str(f.get("ai_use"), 5000, false, "AI-use statement") || "No AI used.";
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
    if (archive) await env.FILES.put("source/" + id + "/" + archive.hash, archive.buf, { metadata: { size: archive.buf.byteLength, name: archive.name, at: now(), uploaded: true } });
    const t = now();
    await env.DB.prepare(`INSERT INTO submissions (id, created_at, updated_at, status, article_type, title, abstract, authors_json,
      corresponding_email, msc, level, proof_assistant, repo_url, commit_sha, correspondence, problem_source, ai_use, prior_search,
      registry_id, paper_name, paper_size, author_token_hash, verify_status) VALUES (?, ?, ?, 'submitted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, t, t, type, title, abstract, JSON.stringify(authors), corr, str(f.get("msc"), 200, false, "MSC"), level,
        str(f.get("proof_assistant"), 100, false, "Proof assistant"), repo, commit, corrTable,
        str(f.get("problem_source"), 3000, false, "Problem source"), aiUse, str(f.get("prior_search"), 3000, false, "Prior work search"),
        str(f.get("registry_id"), 100, false, "Registry ID"), String(paper.name || "paper.pdf").slice(0, 200), paper.size,
        await sha256(tok), level === "A" ? "queued" : "not_applicable")
      .run();
    await log(env, id, "author", "submitted", level === "A" ? "verification queued" : null);
    if (hp) await log(env, id, "system", "honeypot field was filled", null);
    const emailed = await sendMail(env, corr, "JMVM submission received: " + id,
      "Dear " + authors[0].name + ",\n\nThank you for your submission to the Journal of Machine-Verified Mathematics.\n\n" +
      "Submission ID: " + id + "\nTitle: " + title + "\nVerification level: " + level + "\n\n" +
      "Your private link to follow the submission, read the editor's decisions and send revisions:\n" + statusLink(env, id, tok) + "\n\n" +
      "Keep this link private: anyone who has it can see the submission and act on it. If you lose it, request a new one at " +
      (env.SITE_ORIGIN || "https://jmvm.informaze.org") + "/status.html with this email address." +
      (level === "A" ? "\n\nThe formal proof is checked automatically. The check starts within 15 minutes and its result appears on the status page." : "") + SIGNOFF,
      id, "receipt");
    return json({ id, token: tok, emailed });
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
  const ev = await env.DB.prepare("SELECT at, kind FROM events WHERE submission_id = ? AND actor != 'editor-private' AND kind NOT LIKE 'Zenodo%' AND kind NOT LIKE 'email failed%' AND kind != 'DOI reserved' ORDER BY id").bind(id).all();
  let reports = [];
  if (row.decision_at) {
    const rv = await env.DB.prepare("SELECT comments_author, recommendation FROM reviews WHERE submission_id = ? AND status = 'submitted' AND version = ? ORDER BY submitted_at")
      .bind(id, row.version || 1).all();
    reports = rv.results.filter((x) => (x.comments_author || "").trim()).map((x, i) => ({ referee: "Referee " + (i + 1), comments: x.comments_author }));
  }
  return json({ id: row.id, title: row.title, status: row.status, level: row.level, version: row.version || 1, created_at: row.created_at,
    updated_at: row.updated_at, verify_status: row.verify_status, verify_checks: checksOf(row), verify_error: verifyErrorOf(row), verify_run_url: row.verify_run_url,
    article_url: row.article_url || null, doi: row.zenodo_status === "published" ? row.doi : null, repo_url: row.repo_url, commit_sha: row.commit_sha,
    decision_letter: row.decision_at ? row.decision_letter : null, decision_at: row.decision_at || null, reports,
    can_revise: row.status === "revision_requested", can_reupload_project: canReupload(row), can_upload_final: ["accepted", "published"].includes(row.status),
    final_name: row.final_name || null, events: ev.results });
}

// ---------- author: corrected formal project after a failed check ----------
function canReupload(row) {
  return row.level === "A" && row.verify_status === "failed" && ["submitted", "under_review", "revised"].includes(row.status);
}
async function reproject(req, env) {
  let f;
  try { f = await req.formData(); } catch { return json({ error: "expected a multipart form" }, 400); }
  try {
    const row = await authorRow(env, f.get("id"), f.get("token"));
    if (!row) return json({ error: "No submission with this ID and access key" }, 404);
    if (!canReupload(row)) throw new Bad("A corrected project can be sent only after a verification run that did not pass");
    let repo, commit;
    const archive = await readArchive(f.get("project_archive"));
    if (archive) {
      repo = UPLOAD; commit = archive.hash;
      await env.FILES.put("source/" + row.id + "/" + archive.hash, archive.buf, { metadata: { size: archive.buf.byteLength, name: archive.name, at: now(), uploaded: true } });
    } else {
      const newRepo = str(f.get("repo_url"), 300, false, "Repository URL");
      commit = str(f.get("commit_sha"), 40, false, "Commit").toLowerCase();
      if (!newRepo || !commit) throw new Bad("Upload the corrected project, or give a repository and a commit");
      if (!GIT_REPO.test(newRepo)) throw new Bad("Repository must be the https address of a public git repository");
      if (!SHA.test(commit)) throw new Bad("Commit must be the full 40-character hash");
      repo = normRepo(newRepo);
    }
    await env.DB.prepare("UPDATE submissions SET repo_url = ?, commit_sha = ?, verify_status = 'queued', verify_record = NULL, updated_at = ? WHERE id = ?")
      .bind(repo, commit, now(), row.id).run();
    await log(env, row.id, "author", "corrected formal project sent", "verification queued");
    return json({ ok: true });
  } catch (e) {
    if (e instanceof Bad) return json({ error: e.message }, 400);
    throw e;
  }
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
    const archive = row.level === "A" ? await readArchive(f.get("project_archive")) : null;
    if (archive) { repo = UPLOAD; commit = archive.hash; }
    else {
      const newCommit = str(f.get("commit_sha"), 40, false, "Commit").toLowerCase();
      const newRepo = str(f.get("repo_url"), 300, false, "Repository URL");
      if (newRepo) { if (!GIT_REPO.test(newRepo)) throw new Bad("Repository must be the https address of a public git repository"); repo = normRepo(newRepo); }
      if (newCommit) { if (!SHA.test(newCommit)) throw new Bad("Commit must be the full 40-character hash"); commit = newCommit; }
      if (row.level === "A" && !newCommit) throw new Bad("Give the commit of the revised formal project (it may be the same as before), or upload the revised project");
      if (row.level === "A" && repo === UPLOAD) throw new Bad("This submission used an uploaded archive: upload the revised project, or give a repository and a commit");
    }
    const v = (row.version || 1) + 1;
    const paper = f.get("paper");
    if (archive) await env.FILES.put("source/" + row.id + "/" + archive.hash, archive.buf, { metadata: { size: archive.buf.byteLength, name: archive.name, at: now(), uploaded: true } });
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
async function reviewSource(url, env) {
  const rv = await refereeRow(env, url.searchParams.get("r"), url.searchParams.get("t"));
  if (!rv) return json({ error: "This review link is not valid or has been withdrawn" }, 404);
  const s = await env.DB.prepare("SELECT id, commit_sha FROM submissions WHERE id = ?").bind(rv.submission_id).first();
  const v = s && s.commit_sha ? await env.FILES.get("source/" + s.id + "/" + s.commit_sha, { type: "arrayBuffer" }) : null;
  if (!v) return json({ error: "The source archive is not available yet" }, 404);
  const gz = new Uint8Array(v.slice(0, 2));
  const ext = gz[0] === 0x1f && gz[1] === 0x8b ? ".tar.gz" : ".zip";
  return new Response(v, { headers: { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=\"" + s.id + "-project" + ext + "\"" } });
}
async function sourceGet(url, env) {
  const id = url.searchParams.get("id") || "", commit = (url.searchParams.get("commit") || "").toLowerCase();
  const v = await env.FILES.get("source/" + id + "/" + commit, { type: "arrayBuffer" });
  if (!v) return json({ error: "not found" }, 404);
  return new Response(v, { headers: { "content-type": "application/gzip" } });
}

// ---------- public: lost status links ----------
// Sends fresh links for every submission whose corresponding email matches. Earlier links stop working.
// The answer is the same whether or not the address matches, so the form cannot be used to probe addresses.
async function recover(req, env) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  let b;
  try { b = await req.json(); } catch { return json({ error: "expected JSON" }, 400); }
  if (await limited(env, ip, "recover", 5)) return json({ error: "too many requests from this address; try again in an hour" }, 429);
  const email = String(b.email || "").trim().toLowerCase().slice(0, 200);
  if (!EMAIL.test(email)) return json({ error: "Give the corresponding author's email address" }, 400);
  const answer = json({ ok: true, message: "If this address is the corresponding email of a submission, new links have been sent to it." });
  if (!env.RESEND_KEY) return json({ error: "Email is not available at the moment; please try again later" }, 503);
  const rows = (await env.DB.prepare("SELECT id, title FROM submissions WHERE lower(corresponding_email) = ? AND status != 'withdrawn' ORDER BY created_at")
    .bind(email).all()).results;
  if (!rows.length) return answer;
  if (await env.FILES.get("recover/" + email)) return answer; // at most one message per address every 10 minutes
  await env.FILES.put("recover/" + email, "1", { expirationTtl: 600 });
  const lines = [];
  for (const r of rows) {
    const tok = token();
    await env.DB.prepare("UPDATE submissions SET author_token_hash = ? WHERE id = ?").bind(await sha256(tok), r.id).run();
    await log(env, r.id, "author", "status link reissued by email");
    lines.push(r.id + "  " + r.title + "\n" + statusLink(env, r.id, tok));
  }
  await sendMail(env, email, "JMVM: your submission links",
    "Someone, probably you, asked for new links to your submissions to the Journal of Machine-Verified Mathematics.\n\n" +
    lines.join("\n\n") + "\n\nThese links replace all earlier ones, which no longer work. Keep them private." + SIGNOFF, rows[0].id, "link recovery");
  return answer;
}

// ---------- public: board application ----------
async function apply(req, env) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  let f;
  try { f = await req.formData(); } catch { return json({ error: "expected a form" }, 400); }
  const hp = !!(f.get("hp_x9") || f.get("website")); // honeypot: kept and flagged, never rejected
  if (await limited(env, ip, "apply", 5)) return json({ error: "too many applications from this address; try again in an hour" }, 429);
  try {
    const email = str(f.get("email"), 200, true, "Email");
    if (!EMAIL.test(email)) throw new Bad("Email is not valid");
    const id = "A-" + randChars(8);
    await env.DB.prepare(`INSERT INTO applications (id, created_at, name, email, position, institution, roles, areas, assistants,
      publications_url, statement) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, now(), str(f.get("name"), 200, true, "Name"), email, str(f.get("position"), 200, false, "Position"),
        str(f.get("institution"), 300, false, "Institution"), (str(f.getAll("roles").join(", "), 300, false, "Role") || "Referee"),
        str(f.get("areas"), 500, false, "Areas"), str(f.get("assistants"), 300, false, "Proof assistants"),
        str(f.get("publications_url"), 500, false, "Publication list"), ((hp ? "[honeypot field was filled] " : "") + (str(f.get("statement"), 4000, false, "Statement") || "")))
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

// ---------- DOIs through Zenodo ----------
// The runner reserves a DOI before it builds the article (so the DOI is on the page and the PDF cover),
// uploads the stamped PDF, and after the site is pushed asks for a sync, which uploads the files and publishes the record.
// ZENODO_MODE "draft" stops before publishing (for tests); anything else publishes.
const ZENODO = "https://zenodo.org/api/deposit/depositions";
async function zenodo(env, method, url, body, ctype) {
  const h = { authorization: "Bearer " + env.ZENODO_TOKEN, "user-agent": "jmvm-publisher/1.0 (+https://jmvm.informaze.org)" };
  if (body !== undefined) h["content-type"] = ctype || "application/json";
  const r = await fetch(url, { method, headers: h, body: body === undefined ? undefined : (ctype ? body : JSON.stringify(body)) });
  const t = await r.text();
  if (!r.ok) throw new Error("Zenodo " + method + " " + r.status + ": " + t.slice(0, 300));
  return t ? JSON.parse(t) : {};
}
function zenodoName(n) {
  const parts = String(n || "").trim().split(/\s+/);
  return parts.length > 1 ? parts[parts.length - 1] + ", " + parts.slice(0, -1).join(" ") : parts[0] || "Unknown";
}
async function reserveDoi(req, env) {
  const b = await req.json();
  const row = await env.DB.prepare("SELECT * FROM submissions WHERE id = ? AND status = 'accepted'").bind(b.id || "").first();
  if (!row) return json({ error: "not an accepted submission" }, 404);
  if (row.doi) return json({ doi: row.doi });
  if (!env.ZENODO_TOKEN) return json({ doi: null, reason: "no Zenodo token configured" });
  const authors = JSON.parse(row.authors_json || "[]");
  const md = {
    upload_type: "publication", publication_type: "article", title: row.title,
    creators: authors.map((a) => Object.assign({ name: zenodoName(a.name) }, a.affiliation ? { affiliation: a.affiliation } : {},
      /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(a.orcid || "") ? { orcid: a.orcid } : {})),
    description: "<p>" + String(row.abstract || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n\s*\n/g, "</p><p>") + "</p>",
    access_right: "open", license: "cc-by-nc-nd-4.0", publication_date: new Date().toISOString().slice(0, 10),
    journal_title: "Journal of Machine-Verified Mathematics", prereserve_doi: true,
    communities: [{ identifier: "jmvm" }], // https://zenodo.org/communities/jmvm
    notes: "Article " + String(b.number || "") + ". Verification level " + row.level + ".",
    keywords: String(row.msc || "").split(/[,;]\s*/).filter(Boolean).map((x) => "MSC " + x.trim()),
    related_identifiers: b.url ? [{ identifier: String(b.url), relation: "isIdenticalTo", resource_type: "publication-article" }] : [],
  };
  if (!md.keywords.length) delete md.keywords;
  const d = await zenodo(env, "POST", ZENODO, { metadata: md });
  const doi = d.metadata && d.metadata.prereserve_doi && d.metadata.prereserve_doi.doi;
  if (!doi) throw new Error("Zenodo did not reserve a DOI");
  await env.DB.prepare("UPDATE submissions SET doi = ?, zenodo_id = ?, zenodo_status = 'reserved', article_number = ? WHERE id = ?")
    .bind(doi, d.id, String(b.number || "").slice(0, 40), row.id).run();
  await log(env, row.id, "system", "DOI reserved", doi);
  return json({ doi });
}
async function stampedPut(req, url, env) {
  const id = url.searchParams.get("id") || "";
  const buf = await req.arrayBuffer();
  if (buf.byteLength > MAX_PDF + 2 * 1024 * 1024) return json({ error: "too large" }, 413);
  await env.FILES.put("stamped/" + id, buf);
  return json({ ok: true });
}
async function zenodoSync(env) {
  if (!env.ZENODO_TOKEN) return json({ items: [] });
  const rows = (await env.DB.prepare("SELECT id, zenodo_id, commit_sha, level, article_number FROM submissions WHERE status = 'published' AND zenodo_id IS NOT NULL AND zenodo_status IN ('reserved', 'error')").all()).results;
  const out = [];
  for (const r of rows) {
    try {
      const d = await zenodo(env, "GET", ZENODO + "/" + r.zenodo_id);
      if (d.submitted) {
        await env.DB.prepare("UPDATE submissions SET zenodo_status = 'published' WHERE id = ?").bind(r.id).run();
        out.push({ id: r.id, state: "published" });
        continue;
      }
      const base = r.article_number || r.id;
      const pdf = await env.FILES.get("stamped/" + r.id, { type: "arrayBuffer" });
      if (!pdf) throw new Error("stamped PDF missing");
      await zenodo(env, "PUT", d.links.bucket + "/" + base + ".pdf", pdf, "application/octet-stream");
      if (r.level === "A" && r.commit_sha) {
        const src = await env.FILES.get("source/" + r.id + "/" + r.commit_sha, { type: "arrayBuffer" });
        if (src) {
          const gz = new Uint8Array(src.slice(0, 2));
          await zenodo(env, "PUT", d.links.bucket + "/" + base + "-formal-project" + (gz[0] === 0x1f && gz[1] === 0x8b ? ".tar.gz" : ".zip"), src, "application/octet-stream");
        }
      }
      if (env.ZENODO_MODE === "draft") {
        await env.DB.prepare("UPDATE submissions SET zenodo_status = 'draft' WHERE id = ?").bind(r.id).run();
        out.push({ id: r.id, state: "draft" });
        continue;
      }
      await zenodo(env, "POST", ZENODO + "/" + r.zenodo_id + "/actions/publish", "", "application/json");
      await env.DB.prepare("UPDATE submissions SET zenodo_status = 'published' WHERE id = ?").bind(r.id).run();
      await log(env, r.id, "system", "DOI registered (Zenodo record published)");
      out.push({ id: r.id, state: "published" });
    } catch (e) {
      await env.DB.prepare("UPDATE submissions SET zenodo_status = 'error' WHERE id = ?").bind(r.id).run();
      await log(env, r.id, "system", "Zenodo sync failed", String(e.message || e).slice(0, 500));
      out.push({ id: r.id, state: "error", error: String(e.message || e).slice(0, 300) });
    }
  }
  return json({ items: out });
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
  if (p === "source") {
    const id = url.searchParams.get("id") || "";
    const s = await env.DB.prepare("SELECT commit_sha FROM submissions WHERE id = ?").bind(id).first();
    const v = s && s.commit_sha ? await env.FILES.get("source/" + id + "/" + s.commit_sha, { type: "arrayBuffer" }) : null;
    if (!v) return json({ error: "no source archive yet" }, 404);
    const gz = new Uint8Array(v.slice(0, 2));
    return new Response(v, { headers: { "content-type": "application/octet-stream",
      "content-disposition": "attachment; filename=\"" + id + "-project" + (gz[0] === 0x1f && gz[1] === 0x8b ? ".tar.gz" : ".zip") + "\"" } });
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
