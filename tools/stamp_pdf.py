#!/usr/bin/env python3
"""Add publication marks to an accepted paper: a cover page and a footer on every page.

Usage (as a module): stamp(in_pdf, out_pdf, meta) where meta has
  number, title, authors (list of names), received, published, url, level, checks (list of (label, passed)),
  licence, citation
Needs pypdf and reportlab. Uses DejaVu Sans when installed (covers accented names), else Helvetica.
"""
import io
import os
import textwrap

from pypdf import PdfReader, PdfWriter
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

JOURNAL = "Journal of Machine-Verified Mathematics"
FONT, BOLD = "Helvetica", "Helvetica-Bold"
for d in ("/usr/share/fonts/truetype/dejavu", "/usr/share/fonts/dejavu"):
    if os.path.exists(os.path.join(d, "DejaVuSans.ttf")):
        pdfmetrics.registerFont(TTFont("DejaVu", os.path.join(d, "DejaVuSans.ttf")))
        pdfmetrics.registerFont(TTFont("DejaVu-Bold", os.path.join(d, "DejaVuSans-Bold.ttf")))
        FONT, BOLD = "DejaVu", "DejaVu-Bold"
        break


def _text(s):
    if FONT == "Helvetica":
        return s.encode("latin-1", "replace").decode("latin-1")
    return s


def _wrap(c, text, font, size, width):
    words, lines, cur = _text(text).split(), [], ""
    for w in words:
        t = (cur + " " + w).strip()
        if c.stringWidth(t, font, size) <= width:
            cur = t
        else:
            if cur:
                lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


def cover(meta, size):
    W, H = size
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=size)
    m = 64
    y = H - m
    c.setFillColorRGB(1, 0.902, 0)
    c.rect(0, H - 40, W, 40, stroke=0, fill=1)
    c.setFillColorRGB(0.07, 0.07, 0.07)
    c.setFont(BOLD, 11)
    c.drawString(m, H - 26, JOURNAL)
    c.setFont(FONT, 10)
    c.drawRightString(W - m, H - 26, meta["number"])
    y = H - 110
    c.setFont(BOLD, 22)
    for line in _wrap(c, meta["title"], BOLD, 22, W - 2 * m):
        c.drawString(m, y, line)
        y -= 28
    y -= 6
    c.setFont(FONT, 12.5)
    for line in _wrap(c, ", ".join(meta["authors"]), FONT, 12.5, W - 2 * m):
        c.drawString(m, y, line)
        y -= 17
    y -= 18
    c.setLineWidth(1.2)
    c.line(m, y, W - m, y)
    y -= 26
    rows = [("Article", meta["number"]), ("Received", meta["received"]), ("Published", meta["published"]),
            ("Online", meta["url"]), ("Verification level", meta["level"]), ("Licence", meta["licence"])]
    if meta.get("doi"):
        rows.insert(1, ("DOI", "https://doi.org/" + meta["doi"]))
    for k, v in rows:
        c.setFont(BOLD, 10.5)
        c.drawString(m, y, _text(k))
        c.setFont(FONT, 10.5)
        for i, line in enumerate(_wrap(c, v, FONT, 10.5, W - 2 * m - 130)):
            c.drawString(m + 130, y, line)
            y -= 15
        y -= 4
    if meta.get("checks"):
        y -= 14
        c.setFont(BOLD, 12)
        c.drawString(m, y, "Machine verification")
        y -= 20
        for label, ok in meta["checks"]:
            c.setFillColorRGB(1, 0.902, 0) if ok else c.setFillColorRGB(0.69, 0, 0.13)
            c.rect(m, y - 3, 11, 11, stroke=1, fill=1)
            c.setFillColorRGB(0.07, 0.07, 0.07)
            c.setFont(FONT, 10.5)
            c.drawString(m + 20, y, _text(label))
            y -= 17
        c.setFont(FONT, 9.5)
        c.setFillColorRGB(0.36, 0.36, 0.34)
        for line in _wrap(c, "The full verification record, the formal statement and the browsable formal proof are on the article page.", FONT, 9.5, W - 2 * m):
            c.drawString(m, y - 4, line)
            y -= 13
        c.setFillColorRGB(0.07, 0.07, 0.07)
    y -= 26
    c.setFont(BOLD, 12)
    c.drawString(m, y, "How to cite")
    y -= 18
    c.setFont(FONT, 10)
    for line in _wrap(c, meta["citation"], FONT, 10, W - 2 * m):
        c.drawString(m, y, line)
        y -= 14
    c.setFont(FONT, 8.5)
    c.setFillColorRGB(0.36, 0.36, 0.34)
    for i, line in enumerate(_wrap(c, "This cover page was added by the journal. The paper that follows is the authors' accepted version. "
                                      "Published under " + meta["licence"] + ".", FONT, 8.5, W - 2 * m)):
        c.drawString(m, m + 12 - 12 * i, line)
    c.showPage()
    c.save()
    return PdfReader(io.BytesIO(buf.getvalue())).pages[0]


def footer(meta, size, i, n):
    W, H = size
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=size)
    c.setFont(FONT, 7.5)
    c.setFillColorRGB(0.36, 0.36, 0.34)
    c.drawString(28, 14, _text("%s · %s · %s" % (JOURNAL, meta["number"], ("https://doi.org/" + meta["doi"]) if meta.get("doi") else meta["url"])))
    c.drawRightString(W - 28, 14, "%d / %d" % (i, n))
    c.showPage()
    c.save()
    return PdfReader(io.BytesIO(buf.getvalue())).pages[0]


def stamp(in_pdf, out_pdf, meta):
    src = PdfReader(in_pdf)
    first = src.pages[0].mediabox
    size = (float(first.width), float(first.height)) if first.width else A4
    out = PdfWriter()
    out.add_page(cover(meta, size))
    n = len(src.pages)
    for i, page in enumerate(src.pages, 1):
        box = page.mediabox
        size_i = (float(box.width), float(box.height))
        added = out.add_page(page)  # merge on the writer's copy (required by pypdf 7)
        added.merge_page(footer(meta, size_i, i, n))
    out.add_metadata({"/Title": meta["title"], "/Author": "; ".join(meta["authors"]),
                      "/Subject": "%s, %s" % (JOURNAL, meta["number"]), "/Keywords": meta["url"]})
    with open(out_pdf, "wb") as f:
        out.write(f)


if __name__ == "__main__":
    import sys
    stamp(sys.argv[1], sys.argv[2], {"number": "JMVM-2026-000", "title": "Test of the stamp: Erdős, Hofstadter and ab − 1",
                                     "authors": ["Ada Author", "Bálint Example"], "received": "2026-12-06", "published": "2026-12-07",
                                     "url": "https://jmvm.informaze.org/articles/test/index.html", "level": "A, fully formal",
                                     "checks": [("Builds at pinned versions", True), ("Standard axioms only", True)],
                                     "licence": "CC BY-NC-ND 4.0", "citation": "A. Author, Test, Journal of Machine-Verified Mathematics, JMVM-2026-000 (2026)."})
    print("ok")
