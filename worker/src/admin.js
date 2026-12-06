// Editor back end, served at /admin by the Worker. Plain HTML and JS, no external scripts.
export const ADMIN_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>JMVM editor</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@400;600&family=JetBrains+Mono&display=swap">
<style>
:root{color-scheme:light dark;--bg:light-dark(#fff,#1a1a19);--ink:light-dark(#111,#ecebe6);--mute:light-dark(#5b5b57,#a9a8a1);--hair:light-dark(#cfcfca,#3a3a37);--plane:light-dark(#efefec,#232321);--seal:#ffe600;--bad:light-dark(#b00020,#ff8a8a)}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 "Hanken Grotesk",system-ui,sans-serif}
header{display:flex;flex-wrap:wrap;gap:12px 24px;align-items:center;justify-content:space-between;padding:14px max(3vw,16px);border-bottom:2px solid var(--ink)}
header b{font-size:17px}
nav button{background:none;border:0;border-bottom:2px solid transparent;color:var(--ink);font:inherit;padding:8px 2px;margin-right:16px;cursor:pointer}
nav button[aria-current]{border-bottom-color:var(--ink);font-weight:600}
main{padding:20px max(3vw,16px);display:grid;grid-template-columns:minmax(0,1fr);gap:24px}
@media(min-width:1100px){main.split{grid-template-columns:minmax(0,1.1fr) minmax(0,1fr)}}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:8px;border-bottom:1px solid var(--hair);vertical-align:top}
th{border-bottom:2px solid var(--ink);font-weight:600}
tr.row{cursor:pointer}tr.row:hover,tr.sel{background:var(--plane)}
.tag{display:inline-block;padding:1px 7px;border:1.5px solid var(--ink);font-size:12.5px;white-space:nowrap}
.tag.passed{background:var(--seal);color:#111;border-color:#111}.tag.failed{color:var(--bad);border-color:var(--bad)}
.panel{border:2px solid var(--ink);padding:18px}
.panel h2{margin:0 0 4px;font-size:21px;line-height:1.2}
.kv{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 14px;margin:12px 0}
.kv dt{color:var(--mute)}.kv dd{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}
.mute{color:var(--mute)}
input,select,textarea,button.btn{font:inherit;font-size:16px;color:var(--ink);background:var(--bg);border:1.5px solid var(--ink);padding:8px 10px;min-height:42px}
textarea{width:100%;min-height:120px}
button.btn{cursor:pointer;font-weight:600}button.btn.solid{background:var(--ink);color:var(--bg)}
.row2{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:10px 0}
code,pre{font-family:"JetBrains Mono",monospace;font-size:13px}
pre{white-space:pre-wrap;background:var(--plane);padding:10px;max-height:300px;overflow:auto}
.err{color:var(--bad)}
#login{max-width:420px;margin:12vh auto;padding:0 16px}
.scroll{overflow-x:auto}
</style></head><body>
<div id="login">
<h1 style="font-size:28px">JMVM editor</h1>
<p class="mute">Enter the editor key. It stays in this browser tab only.</p>
<form id="lf" class="row2"><input id="key" type="password" autocomplete="current-password" placeholder="Editor key" style="flex:1"><button class="btn solid">Sign in</button></form>
<p id="lerr" class="err"></p>
</div>
<div id="app" hidden>
<header><b>JMVM editor</b><nav><button id="t-sub" aria-current="page">Submissions</button><button id="t-app">Board applications</button></nav>
<button class="btn" id="out">Sign out</button></header>
<main id="main" class="split"><section id="list"></section><section id="detail"></section></main>
</div>
<script>
{
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const STAT = ["submitted","desk_review","under_review","revision_requested","accepted","published","rejected","withdrawn"];
let key = "";
try { key = sessionStorage.getItem("jmvm_key") || ""; } catch (e) {}
let tab = "sub", selected = null;

async function api(path, opts) {
  opts = opts || {};
  const r = await fetch("/api/admin/" + path, Object.assign({}, opts, { headers: Object.assign({ authorization: "Bearer " + key }, opts.headers || {}) }));
  if (r.status === 401) { signOut(); throw new Error("unauthorized"); }
  const ct = r.headers.get("content-type") || "";
  return ct.includes("json") ? r.json() : r;
}
function signOut() { key = ""; try { sessionStorage.removeItem("jmvm_key"); } catch (e) {} $("#app").hidden = true; $("#login").hidden = false; }
async function signIn(k) {
  key = k;
  try { await api("submissions"); } catch (e) { $("#lerr").textContent = "That key was not accepted."; return; }
  try { sessionStorage.setItem("jmvm_key", k); } catch (e) {}
  $("#login").hidden = true; $("#app").hidden = false; render();
}
$("#lf").addEventListener("submit", (e) => { e.preventDefault(); signIn($("#key").value.trim()); });
$("#out").addEventListener("click", signOut);
$("#t-sub").addEventListener("click", () => { tab = "sub"; selected = null; render(); });
$("#t-app").addEventListener("click", () => { tab = "app"; selected = null; render(); });

async function render() {
  $("#t-sub").toggleAttribute("aria-current", tab === "sub");
  $("#t-app").toggleAttribute("aria-current", tab === "app");
  $("#detail").innerHTML = "";
  if (tab === "sub") return renderSubs();
  return renderApps();
}
function vtag(v) { return '<span class="tag ' + esc(v) + '">' + esc(String(v).replace(/_/g, " ")) + "</span>"; }

async function renderSubs() {
  const d = await api("submissions");
  if (!d.items.length) { $("#list").innerHTML = "<h1 style='font-size:26px'>Submissions</h1><p class='mute'>No submissions yet.</p>"; return; }
  $("#list").innerHTML = "<h1 style='font-size:26px'>Submissions</h1><div class='scroll'><table><thead><tr><th>ID</th><th>Title</th><th>Status</th><th>Verification</th><th>Received</th></tr></thead><tbody>" +
    d.items.map((s) => "<tr class='row' data-id='" + esc(s.id) + "'><td><code>" + esc(s.id) + "</code></td><td>" + esc(s.title) + "<br><span class='mute'>Level " + esc(s.level) + " · " + esc(s.article_type) + "</span></td><td>" + vtag(s.status) + "</td><td>" + vtag(s.verify_status) + "</td><td>" + esc(s.created_at.slice(0, 10)) + "</td></tr>").join("") +
    "</tbody></table></div>";
  document.querySelectorAll("tr.row").forEach((tr) => tr.addEventListener("click", () => showSub(tr.dataset.id)));
  if (selected) showSub(selected);
}

async function showSub(id) {
  selected = id;
  document.querySelectorAll("tr.row").forEach((tr) => tr.classList.toggle("sel", tr.dataset.id === id));
  const d = await api("submission?id=" + encodeURIComponent(id));
  const s = d.item;
  let authors = [];
  try { authors = JSON.parse(s.authors_json); } catch (e) {}
  let rec = null;
  try { rec = s.verify_record ? JSON.parse(s.verify_record) : null; } catch (e) {}
  const checks = rec && rec.checks ? Object.entries(rec.checks).map(([k, v]) => "<li>" + esc(k) + ": " + (v.pass ? "pass" : "<b class='err'>FAIL</b>") + "</li>").join("") : "";
  const flags = rec && rec.flags && rec.flags.length ? "<p>Flags: " + rec.flags.map((f) => esc(f.kind) + " ×" + esc(f.count)).join(", ") + "</p>" : "";
  $("#detail").innerHTML = "<div class='panel'><p class='mute' style='margin:0'><code>" + esc(s.id) + "</code> · received " + esc(s.created_at) + "</p><h2>" + esc(s.title) + "</h2>" +
    "<p>" + authors.map((a) => esc(a.name) + (a.affiliation ? " <span class='mute'>(" + esc(a.affiliation) + ")</span>" : "")).join("; ") + "</p>" +
    "<div class='row2'><label>Status <select id='st'>" + STAT.map((x) => "<option" + (x === s.status ? " selected" : "") + ">" + x + "</option>").join("") + "</select></label>" +
    "<button class='btn solid' id='save'>Save</button><a class='btn' style='display:inline-flex;align-items:center;text-decoration:none' href='#' id='pdf'>Open paper (PDF)</a>" +
    (s.repo_url ? "<button class='btn' id='rq'>Re-run verification</button>" : "") + "<span id='msg' class='mute'></span></div>" +
    (s.status === "accepted" ? "<p class='mute'>Accepted: the article page is generated and published automatically within an hour.</p>" : "") + (s.article_url ? "<p>Published: <a href='" + esc(s.article_url) + "'>" + esc(s.article_url) + "</a></p>" : "") + "<h3>Verification " + vtag(s.verify_status) + "</h3>" + (checks ? "<ul>" + checks + "</ul>" : "") + flags +
    (s.verify_run_url ? "<p><a href='" + esc(s.verify_run_url) + "' rel='noopener'>GitHub Actions run</a></p>" : "") +
    "<dl class='kv'><dt>Type</dt><dd>" + esc(s.article_type) + "</dd><dt>Level claimed</dt><dd>" + esc(s.level) + "</dd><dt>Corresponding</dt><dd>" + esc(s.corresponding_email) + "</dd><dt>MSC</dt><dd>" + esc(s.msc) + "</dd>" +
    "<dt>Repository</dt><dd>" + (s.repo_url ? "<a href='" + esc(s.repo_url) + "/tree/" + esc(s.commit_sha) + "' rel='noopener'>" + esc(s.repo_url) + "</a> @ <code>" + esc((s.commit_sha || "").slice(0, 12)) + "</code>" : "none") + "</dd>" +
    "<dt>Proof assistant</dt><dd>" + esc(s.proof_assistant) + "</dd><dt>Registry</dt><dd>" + esc(s.registry_id) + "</dd></dl>" +
    "<h3>Abstract</h3><p style='white-space:pre-wrap'>" + esc(s.abstract) + "</p>" +
    "<h3>Correspondence table</h3><pre>" + esc(s.correspondence) + "</pre>" +
    "<h3>Problem source</h3><p style='white-space:pre-wrap'>" + esc(s.problem_source) + "</p>" +
    "<h3>AI-use statement</h3><p style='white-space:pre-wrap'>" + esc(s.ai_use) + "</p>" +
    "<h3>Prior work search</h3><p style='white-space:pre-wrap'>" + esc(s.prior_search) + "</p>" +
    "<h3>Editor notes (private)</h3><textarea id='notes'>" + esc(s.editor_notes) + "</textarea>" +
    "<h3>History</h3><ul>" + d.events.map((e) => "<li><span class='mute'>" + esc(e.at) + "</span> " + esc(e.actor) + ": " + esc(e.kind) + "</li>").join("") + "</ul></div>";
  $("#save").addEventListener("click", async () => {
    await api("update", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, status: $("#st").value, notes: $("#notes").value }) });
    $("#msg").textContent = "Saved"; renderSubs();
  });
  const rq = $("#rq");
  if (rq) rq.addEventListener("click", async () => {
    await api("update", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, requeue: true }) });
    $("#msg").textContent = "Queued; the runner picks it up within 15 minutes"; renderSubs();
  });
  $("#pdf").addEventListener("click", async (e) => {
    e.preventDefault();
    const r = await api("paper?id=" + encodeURIComponent(id));
    const blob = await r.blob();
    window.open(URL.createObjectURL(blob), "_blank");
  });
}

async function renderApps() {
  const d = await api("applications");
  $("#list").innerHTML = "<h1 style='font-size:26px'>Board applications</h1>" + (d.items.length ? "<div class='scroll'><table><thead><tr><th>Name</th><th>Roles</th><th>Areas</th><th>Status</th><th>Received</th></tr></thead><tbody>" +
    d.items.map((a) => "<tr class='row' data-id='" + esc(a.id) + "'><td>" + esc(a.name) + "<br><span class='mute'>" + esc(a.institution) + "</span></td><td>" + esc(a.roles) + "</td><td>" + esc(a.areas) + "</td><td>" + vtag(a.status) + "</td><td>" + esc(a.created_at.slice(0, 10)) + "</td></tr>").join("") +
    "</tbody></table></div>" : "<p class='mute'>No applications yet.</p>");
  document.querySelectorAll("tr.row").forEach((tr) => tr.addEventListener("click", () => {
    const a = d.items.find((x) => x.id === tr.dataset.id);
    document.querySelectorAll("tr.row").forEach((t) => t.classList.toggle("sel", t === tr));
    $("#detail").innerHTML = "<div class='panel'><h2>" + esc(a.name) + "</h2><dl class='kv'><dt>Email</dt><dd>" + esc(a.email) + "</dd><dt>Position</dt><dd>" + esc(a.position) + "</dd><dt>Institution</dt><dd>" + esc(a.institution) + "</dd><dt>Roles</dt><dd>" + esc(a.roles) + "</dd><dt>Areas</dt><dd>" + esc(a.areas) + "</dd><dt>Proof assistants</dt><dd>" + esc(a.assistants) + "</dd><dt>Publications</dt><dd>" + esc(a.publications_url) + "</dd></dl><h3>Statement</h3><p style='white-space:pre-wrap'>" + esc(a.statement) + "</p>" +
      "<div class='row2'><label>Status <select id='ast'>" + ["new","contacted","accepted","declined"].map((x) => "<option" + (x === a.status ? " selected" : "") + ">" + x + "</option>").join("") + "</select></label><button class='btn solid' id='asave'>Save</button><span id='amsg' class='mute'></span></div><textarea id='anotes' placeholder='Private notes'>" + esc(a.notes) + "</textarea></div>";
    $("#asave").addEventListener("click", async () => {
      await api("application", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: a.id, status: $("#ast").value, notes: $("#anotes").value }) });
      $("#amsg").textContent = "Saved";
    });
  }));
}

if (key) signIn(key);
}
</script></body></html>`;
