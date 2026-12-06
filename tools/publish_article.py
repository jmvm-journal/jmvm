#!/usr/bin/env python3
"""Turn an accepted submission into a published article page.

Usage:
  publish_article.py --submission sub.json --pdf paper.pdf --project DIR [--root REPO_ROOT]

Writes:
  content/articles/<slug>/index.html      article page (with Google Scholar meta tags)
  content/articles/<slug>/code/...        browsable formal proof (Level A only)
  static/papers/<slug>.pdf                the paper
  content/articles/articles.json          manifest, newest first (article number assigned here)
Prints the article URL path.
"""
import argparse
import datetime
import html
import json
import os
import re
import shutil
import subprocess
import sys

SITE = "https://jmvm.informaze.org"
JOURNAL = "Journal of Machine-Verified Mathematics"


def esc(s):
    return html.escape(str(s or ""), quote=True)


def tree_url(repo, sha, path=""):
    """Link to the pinned source tree on the common git hosts."""
    repo = repo.rstrip("/")
    if "github.com/" in repo:
        return "%s/%s/%s%s" % (repo, "blob" if path else "tree", sha, path)
    if "gitlab" in repo:
        return "%s/-/%s/%s%s" % (repo, "blob" if path else "tree", sha, path)
    return "%s/src/commit/%s%s" % (repo, sha, path)


def slugify(title, number):
    import unicodedata
    ascii_title = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode()
    words = re.sub(r"[^a-z0-9]+", "-", ascii_title.lower()).strip("-").split("-")
    return "%s-%s" % (number.lower(), "-".join(words[:6]) or "article")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--submission", required=True)
    ap.add_argument("--pdf", required=True)
    ap.add_argument("--project")
    ap.add_argument("--source-archive", help="tar.gz of the verified commit, published with the article")
    ap.add_argument("--root", default=".")
    ap.add_argument("--doi", help="DOI reserved for this article")
    ap.add_argument("--plan", action="store_true", help="print the number, slug and URL the article would get, and stop")
    a = ap.parse_args()
    root = os.path.abspath(a.root)
    sub = json.load(open(a.submission, encoding="utf-8"))
    authors = json.loads(sub.get("authors_json") or "[]")
    rec = json.loads(sub["verify_record"]) if sub.get("verify_record") else None

    manifest_path = os.path.join(root, "content", "articles", "articles.json")
    manifest = json.load(open(manifest_path, encoding="utf-8")) if os.path.exists(manifest_path) else []
    if any(m["submission_id"] == sub["id"] for m in manifest):
        m = next(m for m in manifest if m["submission_id"] == sub["id"])
        print(m["path"])
        return
    today = datetime.date.today()
    year = today.year
    seq = 1 + sum(1 for m in manifest if m["number"].startswith("JMVM-%d-" % year))
    number = "JMVM-%d-%03d" % (year, seq)
    slug = slugify(sub["title"], number)
    if a.plan:
        print(json.dumps({"number": number, "slug": slug, "url": "%s/articles/%s/index.html" % (SITE, slug)}))
        return
    out_dir = os.path.join(root, "content", "articles", slug)
    os.makedirs(out_dir, exist_ok=True)
    papers = os.path.join(root, "static", "papers")
    os.makedirs(papers, exist_ok=True)
    pdf_url = "%s/papers/%s.pdf" % (SITE, slug)
    has_archive = bool(a.source_archive and os.path.exists(a.source_archive))
    if has_archive:
        os.makedirs(os.path.join(root, "static", "sources"), exist_ok=True)
        shutil.copyfile(a.source_archive, os.path.join(root, "static", "sources", slug + ".tar.gz"))
    page_url = "%s/articles/%s/index.html" % (SITE, slug)

    has_code = sub.get("level") == "A" and a.project and os.path.isdir(a.project)
    is_repo = bool(sub.get("repo_url")) and sub.get("repo_url") != "upload"
    if has_code:
        tree = tree_url(sub["repo_url"], sub["commit_sha"], "/").rstrip("/") if is_repo else ""
        rec_path = os.path.join(out_dir, "_record.json")
        json.dump(rec or {}, open(rec_path, "w"))
        subprocess.run([sys.executable, os.path.join(root, "pipeline", "render_lean.py"), "--project", a.project,
                        "--site-content", os.path.join(root, "content"), "--base", "articles/%s/code" % slug,
                        "--record", rec_path, "--title", sub["title"], "--source-url", tree], check=True)
        os.remove(rec_path)

    # Google Scholar / Highwire meta tags
    date = today.strftime("%Y/%m/%d")
    meta = ['<meta name="citation_title" content="%s">' % esc(sub["title"])]
    meta += ['<meta name="citation_author" content="%s">' % esc(x["name"]) for x in authors]
    meta += ['<meta name="citation_publication_date" content="%s">' % date,
             '<meta name="citation_journal_title" content="%s">' % JOURNAL,
             '<meta name="citation_publisher" content="Informaze">',
             '<meta name="citation_id" content="%s">' % number,
             '<meta name="citation_pdf_url" content="%s">' % pdf_url,
             ('<meta name="citation_doi" content="%s">' % esc(a.doi)) if a.doi else "",
             '<meta name="citation_abstract_html_url" content="%s">' % page_url,
             '<link rel="canonical" href="%s">' % page_url]
    head = "".join(meta) + "<style>.art{display:grid;grid-template-columns:minmax(0,1fr);gap:36px}@media(min-width:980px){.art{grid-template-columns:minmax(0,1fr) 300px}}.side{border-top:2px solid var(--rule);padding-top:14px;font-size:14.5px}.side h2{font-size:15px;margin:18px 0 6px;border:0;padding:0}.check{display:flex;gap:10px;align-items:center;margin:8px 0}.ok{display:inline-flex;width:24px;height:24px;align-items:center;justify-content:center;background:var(--seal);border:1.5px solid #111;flex:none;font-weight:700;color:#111}</style>"

    names = {"build": "Builds at pinned versions", "sorry": "No sorry outside the statement file",
             "sources": "No new axioms or trusted code", "axioms": "Standard axioms only",
             "statement": "Theorem proved is the theorem stated", "comparator": "Lean FRO Comparator accepts the proof"}
    checks = ""
    if rec and rec.get("checks"):
        checks = "".join('<div class="check"><span class="ok">%s</span>%s</div>' % ("✓" if v.get("pass") else "✕", esc(names.get(k, k)))
                         for k, v in rec["checks"].items())
        flags = rec.get("flags") or []
        if flags:
            checks += "<p class=\"meta\">Recorded for readers: %s.</p>" % esc(", ".join("%s ×%s" % (f["kind"], f["count"]) for f in flags))
    level_txt = {"A": "A, fully formal", "B": "B, certified computation", "C": "C, human-verified"}.get(sub.get("level"), sub.get("level"))
    seal = ('<span class="seal"><svg viewBox="0 0 16 16"><path d="M2 8l4 4 8-8" fill="none" stroke="#111" stroke-width="2.4"/></svg>'
            'Level %s%s</span>' % (esc(sub.get("level")), (" · " + esc(rec.get("toolchain", "").split(":")[-1])) if rec else ""))
    corr = "".join("<li><code>%s</code></li>" % esc(l) for l in (sub.get("correspondence") or "").splitlines() if l.strip())
    author_line = "; ".join(esc(x["name"]) + (' <span class="meta">(%s)</span>' % esc(x["affiliation"]) if x.get("affiliation") else "") for x in authors)
    cite = "%s, %s, %s, %s (%d). %s" % (", ".join(x["name"] for x in authors), sub["title"], JOURNAL, number, year,
                                         ("https://doi.org/" + a.doi) if a.doi else page_url)
    pdf_out = os.path.join(papers, slug + ".pdf")
    try:
        sys.path.insert(0, os.path.join(root, "tools"))
        from stamp_pdf import stamp
        stamp(a.pdf, pdf_out, {"number": number, "title": sub["title"], "authors": [x["name"] for x in authors],
                               "received": (sub.get("created_at") or "")[:10] or "-", "published": today.isoformat(),
                               "url": page_url, "level": level_txt, "doi": a.doi,
                               "checks": [(names.get(k, k), bool(v.get("pass"))) for k, v in (rec or {}).get("checks", {}).items()],
                               "licence": "CC BY-NC-ND 4.0", "citation": cite})
    except Exception as e:
        print("warning: PDF stamping failed (%s); publishing the unstamped PDF" % e, file=sys.stderr)
        shutil.copyfile(a.pdf, pdf_out)

    body = """<section class="band"><div class="wrap art">
<article class="prose" style="max-width:none">
<p class="meta">{number} · {atype} · Published {pub}</p>
<h1>{title}</h1>
<p style="margin:14px 0 4px;font-size:18px">{authors}</p>
<div class="row" style="margin-top:18px">{seal}{browse}<a class="btn" href="{{pre}}papers/{slug}.pdf">Paper (PDF)</a>{archive}</div>
<h2>Abstract</h2>
<p style="white-space:pre-wrap">{abstract}</p>
{corr}
{problem}
<h2 id="verification">Verification record</h2>
{checks_or_none}
<h2 id="ai">AI-use statement</h2>
<p style="white-space:pre-wrap">{ai}</p>
<h2>How to cite</h2>
<pre style="white-space:pre-wrap"><code>{cite}</code></pre>
<p class="meta">Published under CC BY-NC-ND 4.0. Formal proof under its authors' licence.</p>
</article>
<aside class="side" aria-label="Article information">
<h2>Article</h2>
<dl class="kv"><dt>Number</dt><dd>{number}</dd>{doi_row}<dt>Published</dt><dd>{pub}</dd><dt>Level</dt><dd>{level}</dd><dt>MSC 2020</dt><dd>{msc}</dd></dl>
{repo_side}
</aside>
</div></section>
""".format(number=esc(number), atype=esc({"research": "Research article", "note": "Short note", "verification": "Verification"}.get(sub.get("article_type"), "Article")),
           pub=today.isoformat(), title=esc(sub["title"]), authors=author_line, seal=seal, slug=slug,
           browse='<a class="btn" href="code/index.html">Browse the formal proof</a>' if has_code else "",
           archive=('<a class="btn" href="{pre}sources/%s.tar.gz">Formal project (archive)</a>' % slug) if has_archive else "",
           abstract=esc(sub["abstract"]),
           corr=("<h2>Formal statements</h2><ul>%s</ul>" % corr) if corr else "",
           problem=("<h2>Problem source</h2><p style=\"white-space:pre-wrap\">%s</p>" % esc(sub["problem_source"])) if sub.get("problem_source") else "",
           checks_or_none=checks or "<p>Not applicable at this verification level.</p>",
           ai=esc(sub.get("ai_use")), cite=esc(cite), level=esc(level_txt), msc=esc(sub.get("msc")),
           doi_row=('<dt>DOI</dt><dd><a href="https://doi.org/%s">%s</a></dd>' % (esc(a.doi), esc(a.doi))) if a.doi else "",
           repo_side=('<h2>Formal project</h2><dl class="kv"><dt>Repository</dt><dd><a href="%s">%s</a></dd><dt>Commit</dt><dd><code>%s</code></dd></dl>'
                      % (esc(tree_url(sub["repo_url"], sub["commit_sha"])), esc(re.sub(r"^https://(www\.)?", "", sub["repo_url"])), esc(sub["commit_sha"][:12]))) if is_repo else "")
    hdr = {"title": sub["title"], "nav": "articles", "desc": (sub["abstract"] or "")[:300], "head": head}
    with open(os.path.join(out_dir, "index.html"), "w", encoding="utf-8") as f:
        f.write("<!--%s-->\n%s" % (json.dumps(hdr), body))

    manifest.insert(0, {"number": number, "submission_id": sub["id"], "slug": slug, "path": "articles/%s/index.html" % slug,
                        "title": sub["title"], "authors": [x["name"] for x in authors], "level": sub.get("level"),
                        "msc": sub.get("msc") or "", "published": today.isoformat()})
    json.dump(manifest, open(manifest_path, "w", encoding="utf-8"), indent=1, ensure_ascii=False)
    print("articles/%s/index.html" % slug)


if __name__ == "__main__":
    main()
