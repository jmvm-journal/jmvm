#!/usr/bin/env python3
"""Assemble the static JMVM site from page fragments.

Each fragment in content/ starts with a JSON header line:
  <!--{"title": "...", "desc": "...", "nav": "about", "head": "...extra head html..."}-->
followed by the page body HTML. Output goes to site/ with the shared masthead and footer.
Relative links are rewritten with a depth prefix so pages work from any folder.
"""
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONTENT = os.path.join(ROOT, "content")
SITE = os.path.join(ROOT, "site")

JOURNAL = "Journal of Machine-Verified Mathematics"
TAGLINE = "Peer-reviewed mathematics with machine-checked proofs, for the age of AI"

NAV = [
    ("home", "index.html", "Home"),
    ("articles", "articles/index.html", "Articles"),
    ("authors", "authors.html", "For authors"),
    ("policies", "policies.html", "Policies"),
    ("board", "board.html", "Editorial board"),
    ("about", "about.html", "About"),
]

MARK = (
    '<svg class="mk" viewBox="0 0 96 96" aria-hidden="true">'
    '<circle cx="48" cy="48" r="44" fill="#ffe600" stroke="#111" stroke-width="5"/>'
    '<path d="M29 49 L43 63 L68 33" fill="none" stroke="#111" stroke-width="10" stroke-linecap="square"/></svg>'
)

FONTS = (
    '<link rel="preconnect" href="https://fonts.googleapis.com">'
    '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@400;500;600;700'
    '&family=JetBrains+Mono:wght@400;600&display=swap">'
)


def articles_list(pre):
    path = os.path.join(CONTENT, "articles", "articles.json")
    items = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else []
    out = []
    for m in items:
        out.append('<div class="item"><div><h2><a href="%s%s">%s</a></h2><p class="meta">%s · %s · %s</p></div>'
                   '<div><span class="seal">Level %s</span></div></div>' % (
                       pre, esc(m["path"]), esc(m["title"]), esc(m["number"]), esc(", ".join(m["authors"])),
                       esc(m["published"]), esc(m.get("level") or "")))
    return "".join(out)


def page(rel_out, header, body):
    depth = rel_out.count("/")
    pre = "../" * depth
    if "<!--ARTICLES-->" in body:
        body = body.replace("<!--ARTICLES-->", articles_list(pre))
    navhtml = "".join(
        '<a href="%s%s"%s>%s</a>' % (pre, href, ' aria-current="page"' if header.get("nav") == key else "", label)
        for key, href, label in NAV
    )
    notice = header.get(
        "notice",
        'This journal is in preparation. Submissions are open as a pilot and the '
        '<a href="%sboard.html">editorial board</a> is being formed. Articles marked <strong>Demonstration</strong> show the format only.' % pre,
    )
    title = header["title"]
    full_title = title if title == JOURNAL else "%s | %s" % (title, JOURNAL)
    html = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{full_title}</title>
<meta name="description" content="{desc}">
<meta property="og:title" content="{title}">
<meta property="og:description" content="{desc}">
<meta property="og:site_name" content="{journal}">
{fonts}
<link rel="icon" href="{pre}favicon.ico" sizes="48x48">
<link rel="icon" href="{pre}favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="{pre}apple-touch-icon.png">
<link rel="stylesheet" href="{pre}assets/site.css">
{robots}{head}
</head>
<body>
<div class="notice"><div class="wrap">{notice}</div></div>
<header class="mast band" style="padding-block:0"><div class="wrap">
<a class="brand" href="{pre}index.html">{mark}<span>{journal}<small>{tagline}</small></span></a>
<nav class="nav" aria-label="Main">{nav}</nav>
</div></header>
<main>
{body}
</main>
<footer class="foot band"><div class="wrap">
<div><h4>{journal}</h4><p>{tagline}.</p><p>Free to read. Free to publish.</p></div>
<div><h4>Journal</h4><p><a href="{pre}about.html">Aims and scope</a></p><p><a href="{pre}about.html#levels">Verification levels</a></p><p><a href="{pre}about.html#independence">Editorial independence</a></p></div>
<div><h4>Authors</h4><p><a href="{pre}authors.html">Submission guide</a></p><p><a href="{pre}policies.html#ai">AI-use policy</a></p><p><a href="{pre}policies.html#archiving">Archiving and identifiers</a></p></div>
<div><h4>Contact</h4><p><a href="mailto:jmvm@informaze.org">jmvm@informaze.org</a></p><p>Published by Informaze.</p><p><a href="{pre}policies.html#privacy">Privacy</a> &middot; <a href="{pre}board.html">Join the editorial board</a></p></div>
</div></footer>
</body>
</html>
""".format(
        full_title=esc(full_title), desc=esc(header.get("desc", TAGLINE)), title=esc(title), journal=JOURNAL,
        tagline=TAGLINE, fonts=FONTS, pre=pre, head=header.get("head", "").replace("{pre}", pre),
        notice=notice, mark=MARK, robots='<meta name="robots" content="noindex">\n' if header.get("noindex") else "", nav=navhtml, body=body.replace("{pre}", pre),
    )
    out = os.path.join(SITE, rel_out)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        f.write(html)
    return out


def esc(s):
    return s.replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;").replace(">", "&gt;")


def build_fragment(path):
    with open(path, encoding="utf-8") as f:
        text = f.read()
    m = re.match(r"\s*<!--(\{.*?\})-->\s*", text, re.S)
    if not m:
        sys.exit("missing header in %s" % path)
    header = json.loads(m.group(1))
    rel = os.path.relpath(path, CONTENT).replace(os.sep, "/")
    return page(rel, header, text[m.end():])


def main():
    built = []
    for dirpath, _, files in os.walk(CONTENT):
        for name in sorted(files):
            if name.endswith(".html"):
                built.append(build_fragment(os.path.join(dirpath, name)))
    # robots.txt and sitemap.xml: private pages and noindex pages are left out of the sitemap
    private = {"status.html", "referee.html"}
    urls = []
    for b in sorted(built):
        rel = os.path.relpath(b, SITE).replace(os.sep, "/")
        with open(b, encoding="utf-8") as f:
            if rel in private or 'name="robots" content="noindex"' in f.read():
                continue
        urls.append("https://jmvm.informaze.org/" + ("" if rel == "index.html" else rel))
    with open(os.path.join(SITE, "sitemap.xml"), "w", encoding="utf-8") as f:
        f.write('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n')
        f.write("".join("<url><loc>%s</loc></url>\n" % u for u in urls))
        f.write("</urlset>\n")
    with open(os.path.join(SITE, "robots.txt"), "w", encoding="utf-8") as f:
        f.write("User-agent: *\nDisallow: /status.html\nDisallow: /referee.html\nSitemap: https://jmvm.informaze.org/sitemap.xml\n")
    for b in sorted(built):
        print(os.path.relpath(b, SITE))


if __name__ == "__main__":
    main()
