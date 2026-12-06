#!/usr/bin/env python3
"""Render a Lean 4 project as a static, browsable code site.

Each .lean file becomes one page with syntax highlighting, line anchors (#L12), declaration anchors,
and cross-links: names declared in the project link to their definition, other dotted names link to
the Mathlib documentation search. The index page lists files and the verification record summary.

Usage:
  render_lean.py --project DIR --out DIR [--record record.json] [--title TITLE]
  render_lean.py --project DIR --site-content DIR --base articles/slug/code [--record ...]
       (writes page fragments for build_site.py instead of standalone pages)
"""
import argparse
import html
import json
import os
import re

KEYWORDS = set("""theorem lemma def abbrev instance inductive structure class example opaque axiom where
by have show from fun let in match with if then else do return at calc suffices obtain intro intros
exact apply refine rw simp simpa omega linarith nlinarith positivity norm_num decide native_decide
namespace section end open import variable universe noncomputable private protected public module
deriving extends mutual termination_by decreasing_by rcases rintro constructor induction cases
use exists refine' unfold field_simp ring ring_nf gcongr filter_upwards congr ext funext aesop
sorry admit set_option attribute local scoped macro syntax""".split())
DECL_KW = r"(theorem|lemma|def|abbrev|instance|inductive|structure|class|opaque|axiom)"
DECL_RE = re.compile(
    r"^\s*(?:@\[[^\]]*\]\s*)?(?:(?:private|protected|noncomputable|nonrec|partial|unsafe|public)\s+)*" + DECL_KW +
    r"\s+([^\s:({\[⦃]+)")
IDENT = r"[^\W\d][\w'!?.₀-₉ₐ-ₜ]*"
TOKEN = re.compile(r"(/-.*?-/)|(--[^\n]*)|(\"(?:\\.|[^\"\\])*\")|(%s)|(\d+(?:\.\d+)?)|(\s+)|(.)" % IDENT, re.S)
MATHLIB_FIND = "https://leanprover-community.github.io/mathlib4_docs/find/?pattern=%s#doc"

CSS = """
.lean{font-family:"JetBrains Mono",ui-monospace,Menlo,Consolas,monospace;font-size:13.5px;line-height:1.6;background:var(--code,#f6f6f3);border:1px solid var(--hair,#ccc);overflow-x:auto}
.lean table{border-collapse:collapse;width:auto;font-size:inherit}
.lean td{border:0;padding:0 14px 0 0;vertical-align:top;white-space:pre}
.lean td.n{text-align:right;color:var(--mute,#888);user-select:none;padding:0 12px 0 14px;border-right:1px solid var(--hair,#ccc)}
.lean td.n a{color:inherit;text-decoration:none}
.lean td.c{padding-left:14px}
.lean tr:target{background:#ffe60066}
.lean .k{font-weight:600;color:light-dark(#7a1fa2,#d7a6ff)}
.lean .cm{color:light-dark(#5c6b4e,#a6b896);font-style:italic}
.lean .s{color:light-dark(#9c3d00,#ffb38a)}
.lean .nu{color:light-dark(#0b5e7a,#8fd3ea)}
.lean .sorry{background:#ffd4d4;color:#900;font-weight:700}
.lean a.x{color:inherit;text-decoration:underline dotted;text-underline-offset:3px}
.lean a.m{color:inherit;text-decoration:none;border-bottom:1px dotted var(--mute,#999)}
.lean .def{background:light-dark(#ffe60055,#ffe60033);font-weight:600}
.files td,.files th{font-size:14.5px}
"""


def project_files(root):
    out = []
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in ("lake-packages", "docs", "paper"))
        for n in sorted(files):
            if n.endswith(".lean"):
                out.append(os.path.relpath(os.path.join(dirpath, n), root).replace(os.sep, "/"))
    return out


def page_name(rel):
    return rel[:-5].replace("/", ".") + ".html"


def index_decls(root, files):
    """Map short and fully qualified declaration names to (file, anchor); also per-file line -> full name."""
    idx = {}
    lines_by_file = {}
    for rel in files:
        ns = []
        text = open(os.path.join(root, rel), encoding="utf-8").read()
        text = re.sub(r"/-.*?-/", lambda m: "\n" * m.group(0).count("\n"), text, flags=re.S)
        per = lines_by_file.setdefault(rel, {})
        for lineno, line in enumerate(text.splitlines(), 1):
            m = re.match(r"^\s*namespace\s+([\w.]+)", line)
            if m:
                ns.append(m.group(1))
                continue
            m = re.match(r"^\s*end\s+([\w.]+)\s*$", line)
            if m and ns and ns[-1] == m.group(1):
                ns.pop()
                continue
            m = DECL_RE.match(line)
            if m:
                short = m.group(2)
                full = ".".join(ns + [short]) if not short.startswith("_root_.") else short[7:]
                anchor = "d-" + full
                per[lineno] = full
                for key in {full, short}:
                    idx.setdefault(key, (rel, anchor))
                # suffixes, so that `Inp.Gen` resolves to `E424.Inp.Gen`
                parts = full.split(".")
                for i in range(1, len(parts)):
                    idx.setdefault(".".join(parts[i:]), (rel, anchor))
    return idx, lines_by_file


def highlight(src, rel, idx, here_page, modules=(), decl_lines=None):
    lines_out, cur = [], []
    decl_lines = decl_lines or {}

    def link(name):
        mod = name.replace(".", "/") + ".lean"
        if mod in modules:
            return '<a class="x" href="%s">%s</a>' % (html.escape(page_name(mod)), html.escape(name))
        local = [f for f in decl_lines.values() if f == name or f.endswith("." + name)]
        tgt = (rel, "d-" + local[0]) if local else idx.get(name)
        if tgt and "." not in name and len(name) < 4 and not name[0].isupper():
            tgt = None  # short lower-case names are usually local variables
        if tgt:
            href = ("" if page_name(tgt[0]) == here_page else page_name(tgt[0])) + "#" + tgt[1]
            return '<a class="x" href="%s">%s</a>' % (html.escape(href), html.escape(name))
        if "." in name and name[0].isupper():
            return '<a class="m" href="%s" rel="nofollow">%s</a>' % (html.escape(MATHLIB_FIND % name), html.escape(name))
        return html.escape(name)

    for mt in TOKEN.finditer(src):
        comment, line_comment, string, ident, number, space, other = mt.groups()
        tok = mt.group(0)
        if comment or line_comment:
            piece = '<span class="cm">%s</span>' % html.escape(tok)
            parts = piece.split("\n")
            if len(parts) > 1:
                parts = [parts[0] + "</span>"] + ['<span class="cm">' + p + "</span>" for p in parts[1:-1]] + ['<span class="cm">' + parts[-1]]
            cur.append(parts[0])
            for p in parts[1:]:
                lines_out.append("".join(cur))
                cur = [p]
            continue
        if space:
            segs = tok.split("\n")
            cur.append(segs[0])
            for s in segs[1:]:
                lines_out.append("".join(cur))
                cur = [s]
            continue
        if string:
            cur.append('<span class="s">%s</span>' % html.escape(tok))
        elif ident:
            if tok in ("sorry", "admit"):
                cur.append('<span class="sorry">%s</span>' % tok)
            elif tok in KEYWORDS:
                cur.append('<span class="k">%s</span>' % tok)
            else:
                cur.append(link(tok))
        elif number:
            cur.append('<span class="nu">%s</span>' % tok)
        else:
            cur.append(html.escape(tok))
    lines_out.append("".join(cur))

    rows = []
    for i, code in enumerate(lines_out, 1):
        rid = "L%d" % i
        extra = ""
        if i in decl_lines:
            extra = '<span id="d-%s"></span>' % html.escape(decl_lines[i])
        rows.append('<tr id="%s"><td class="n"><a href="#%s">%d</a></td><td class="c">%s%s</td></tr>' % (rid, rid, i, extra, code))
    return '<div class="lean"><table>%s</table></div>' % "".join(rows)


def summary_html(rec):
    if not rec:
        return ""
    ch = rec.get("checks", {})
    rows = "".join('<tr><td>%s</td><td>%s</td></tr>' % (html.escape(k), "pass" if v.get("pass") else "<strong>FAIL</strong>") for k, v in ch.items())
    ax = rec.get("checks", {}).get("axioms", {}).get("by_theorem", {})
    axs = "".join("<li><code>%s</code>: %s</li>" % (html.escape(n), html.escape(", ".join(v or []))) for n, v in ax.items())
    return ('<h2>Verification record</h2><p>Toolchain <code>%s</code>, %d Lean files, %d lines, tree hash <code>%s</code>.</p>'
            '<div class="scroll"><table><thead><tr><th>Check</th><th>Result</th></tr></thead><tbody>%s</tbody></table></div>'
            '<p>Axioms used:</p><ul>%s</ul>') % (
        html.escape(rec.get("toolchain", "")), len(rec.get("files", [])), rec.get("lines_of_lean", 0),
        html.escape(rec.get("tree_sha256", "")[:16]) + "…", rows, axs)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--out")
    ap.add_argument("--site-content")
    ap.add_argument("--base", default="code")
    ap.add_argument("--record")
    ap.add_argument("--title", default="Formal proof")
    ap.add_argument("--main-files", default="Challenge.lean,Solution.lean")
    ap.add_argument("--noindex", action="store_true", help="mark pages noindex (demonstrations)")
    ap.add_argument("--source-url", default="", help="URL prefix for the pinned source tree, e.g. .../tree/<commit>")
    a = ap.parse_args()
    root = os.path.abspath(a.project)
    files = project_files(root)
    idx, lines_by_file = index_decls(root, files)
    rec = json.load(open(a.record, encoding="utf-8")) if a.record and os.path.exists(a.record) else None
    mains = [f for f in a.main_files.split(",") if f in files]
    ordered = mains + [f for f in files if f not in mains]

    pages = {}
    for rel in ordered:
        src = open(os.path.join(root, rel), encoding="utf-8").read()
        body = highlight(src, rel, idx, page_name(rel), set(files), lines_by_file.get(rel))
        n = src.count("\n") + 1
        src_link = (' · <a href="%s/%s">source at the verified commit</a>' % (a.source_url, rel)) if a.source_url else ""
        head = '<p class="meta"><a href="index.html">All files</a> · %d lines%s</p>' % (n, src_link)
        pages[page_name(rel)] = (rel, head + body, n)

    role = {}
    if mains:
        role[mains[0]] = " · statement"
    if len(mains) > 1:
        role[mains[1]] = " · proof of the statement"
    trs = "".join('<tr><td><a href="%s">%s</a>%s</td><td class="num">%d</td></tr>' % (
        html.escape(page_name(r)), html.escape(r), role.get(r, ""), pages[page_name(r)][2]) for r in ordered)
    index_body = ('%s<h2>Files</h2><p>Start with <a href="%s">the statement</a>, then <a href="%s">its proof</a>. '
                  'Names declared in this project link to their definitions; other names link to the Mathlib documentation.</p>'
                  '<div class="scroll"><table class="files"><thead><tr><th>File</th><th class="num">Lines</th></tr></thead><tbody>%s</tbody></table></div>') % (
        summary_html(rec), page_name(mains[0]) if mains else "", page_name(mains[1]) if len(mains) > 1 else "", trs)

    if a.site_content:
        out = os.path.join(a.site_content, a.base)
        os.makedirs(out, exist_ok=True)
        style = "<style>%s</style>" % CSS.replace("\n", "")
        for pname, (rel, body, _) in pages.items():
            hdr = {"title": "%s: %s" % (rel, a.title), "nav": "articles", "head": style,
                   "desc": "Lean source %s of the formal proof for: %s" % (rel, a.title), "noindex": a.noindex}
            with open(os.path.join(out, pname), "w", encoding="utf-8") as f:
                f.write("<!--%s-->\n<section class=\"band\"><div class=\"wrap\"><h1 style=\"font-size:26px\">%s</h1>%s</div></section>\n" % (
                    json.dumps(hdr), html.escape(rel), body))
        hdr = {"title": "Formal proof: %s" % a.title, "nav": "articles", "head": style,
               "desc": "Browsable Lean 4 formal proof for: %s" % a.title, "noindex": a.noindex}
        with open(os.path.join(out, "index.html"), "w", encoding="utf-8") as f:
            f.write("<!--%s-->\n<section class=\"band\"><div class=\"wrap\"><p class=\"meta\"><a href=\"../index.html\">Back to the article</a></p>"
                    "<h1 style=\"font-size:30px\">Formal proof</h1><p class=\"lede\">%s</p>%s</div></section>\n" % (
                        json.dumps(hdr), html.escape(a.title), index_body))
        print("wrote %d pages to %s" % (len(pages) + 1, out))
    else:
        out = a.out or "browse"
        os.makedirs(out, exist_ok=True)
        shell = ('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
                 '<title>%s</title><style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:16px;color-scheme:light dark}%s'
                 '.num{text-align:right}</style></head><body>%s</body></html>')
        for pname, (rel, body, _) in pages.items():
            open(os.path.join(out, pname), "w", encoding="utf-8").write(shell % (html.escape(rel), CSS, "<h1>%s</h1>%s" % (html.escape(rel), body)))
        open(os.path.join(out, "index.html"), "w", encoding="utf-8").write(shell % ("Formal proof", CSS, "<h1>%s</h1>%s" % (html.escape(a.title), index_body)))
        print("wrote %d pages to %s" % (len(pages) + 1, out))


if __name__ == "__main__":
    main()
