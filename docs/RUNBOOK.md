# JMVM operations runbook

Everything the editorial office does, in the order it happens. No step sends email: every message the
system prepares is shown as text to copy into your own mail client.

## Addresses

| What | Where |
|---|---|
| Public site | https://jmvm.informaze.org (GitHub Pages, repo `jmvm-journal/jmvm`, branch `main`) |
| API | https://jmvm-api.informaze.org (Cloudflare Worker `jmvm-api`, D1 database `jmvm`, KV namespace `jmvm-files`) |
| Editor back end | https://jmvm-api.informaze.org/admin (sign in with the editor key, kept in `F:\onec\jmvm_admin_key.txt`) |
| Cloudflare token | `F:\onec\cloudflareapi.txt` (only needed to redeploy the Worker) |

## The life of a submission

1. **Author submits** at `/submit.html`: PDF, authors, verification level, repository and commit (Level A),
   statement correspondence, AI-use statement. The author gets a private status link (copy or save as receipt).
   Status: `submitted`.
2. **Verification (Level A only)** runs by itself. `queue.yml` runs every 15 minutes, picks up queued
   submissions and starts `verify-submission.yml`, which builds the project at the pinned Lean/Mathlib versions
   and runs six checks: build, no `sorry`, no new axioms or trusted code, standard axioms only, statement
   match, Lean FRO Comparator. The verified commit is archived in KV (`source/<id>/<commit>`, max 24 MB).
   The result appears in the back end and on the author's status page. A run takes 15 to 25 minutes.
   To run the queue at once: Actions, `queue`, Run workflow.
3. **Screening.** Open the submission in the back end. Set the status (`desk_review`, `under_review`, `rejected`, ...)
   with a note if needed.
4. **Referees.** "Invite referee" creates a private referee link and an invitation text to copy into email.
   The referee page shows the paper, the verification checks, the correspondence table and the AI-use
   statement, and takes a structured report (novelty, significance, exposition, statement check, comments to
   author, comments to editor, recommendation). A referee can decline. "Cancel" kills an invitation link.
5. **Decision.** The decision box is prefilled with the referees' comments to the author. Choose
   `revision_requested`, `accepted` or `rejected`, edit the letter, save, then copy the letter into email.
   The author sees the letter on the status page.
6. **Revision.** On `revision_requested` the status page shows a revision form (new PDF, new commit and
   repository for Level A, response to referees). A new commit is verified again automatically. Each version's
   PDF stays available in the back end (buttons v1, v2, ...).
7. **Final files.** After acceptance the author can upload LaTeX sources (zip or tar.gz) on the status page;
   download them from the back end. These are for your records; publication uses the accepted PDF.
8. **Publication** is automatic. `publish.yml` runs hourly at :17 and publishes every accepted submission
   that is Level B/C, or Level A with verification `passed` (the back end warns if an accepted Level A paper has
   not passed). It assigns the number `JMVM-YYYY-NNN`, adds a cover page and running footer to the PDF
   (`tools/stamp_pdf.py`), writes the article page with Google Scholar meta tags, renders the browsable
   formal proof, publishes the source archive, commits to the repo and redeploys the site. To publish at once:
   Actions, `publish`, Run workflow.

Lost author link: back end, "Reissue author link". The old link stops working at once.

## Board applications

Applications from `/board.html` appear under "Applications" in the back end. Nothing is published or sent
automatically; reply by your own email and add accepted editors to `content/board.html` by hand.

## Changing pages

Pages are HTML fragments in `content/` with a JSON header line (title, nav, description). Edit, commit,
push: `pages.yml` rebuilds and deploys within a minute. Styles are in `static/assets/site.css`.

## Redeploying the Worker

Only needed after changing `worker/`.

1. Bundle: `cd worker && npx wrangler deploy --dry-run --outdir /tmp/bundle`.
2. Copy `/tmp/bundle/index.js`, `schema.sql`, `migrations_*.sql` and `deploy_worker.py` into one folder on
   the Windows machine.
3. Run `python3 deploy_worker.py <folder holding cloudflareapi.txt and jmvm_admin_key.txt>`.
   It creates the database and KV namespace if missing, applies migrations (re-running is safe), uploads the
   Worker with its bindings and the editor key, and binds the custom domain.

New database columns go in a new `worker/migrations_NNN_*.sql` file and also in `schema.sql`.

## Removing a published article

1. Delete `content/articles/<slug>/`, `static/papers/<slug>.pdf`, `static/sources/<slug>.tar.gz` if present,
   and its entry in `content/articles/articles.json`. Commit and push.
2. Clear its publication record, then set the status to `withdrawn` so it is not published again:
   `POST /api/admin/update` with `{"id": "...", "unpublish": true}` and then `{"id": "...", "status": "withdrawn"}`
   (header `Authorization: Bearer <editor key>`). To republish instead, send only the first call.
Removing a published article should be rare: the policies page promises a retraction notice instead.

## Known limits

- No DOIs yet. Article numbers are `JMVM-YYYY-NNN`; Crossref membership would be needed for DOIs.
- No automatic email, by design. Every letter is copied by the editor.
- Level A verification supports Lean 4 projects on GitHub only (public repositories).
- The GitHub Actions free tier limits run time; a Mathlib build from cache takes about 15 minutes.
- Files in KV are limited to 25 MB each (paper PDFs, final sources, source archives).
- The editor key is a single shared secret. Change it by editing `jmvm_admin_key.txt` and redeploying.
