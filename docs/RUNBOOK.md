# JMVM operations runbook

Everything the editorial office does, in the order it happens.

The system sends two kinds of email by itself, from `jmvm@informaze.org` through Resend: the submission
receipt with the author's private link, and new links when an author asks for them on the status page.
Every other message (referee invitations, decision letters) is shown in the back end as text to copy into
your own mail client. All mail to any `@informaze.org` address, including replies to `jmvm@informaze.org`,
is forwarded to `informazepublishing@gmail.com` (Cloudflare Email Routing, catch-all rule).

## Addresses

| What | Where |
|---|---|
| Public site | https://jmvm.informaze.org (GitHub Pages, repo `jmvm-journal/jmvm`, branch `main`) |
| API | https://jmvm-api.informaze.org (Cloudflare Worker `jmvm-api`, D1 database `jmvm`, KV namespace `jmvm-files`) |
| Editor back end | https://jmvm-api.informaze.org/admin (sign in with the editor key, kept in `F:\onec\jmvm_admin_key.txt`) |
| Cloudflare token | `F:\onec\cloudflareapi.txt` (only needed to redeploy the Worker) |
| Email key (send only) | `F:\onec\vps-access\resend-key.txt` (Resend; domain informaze.org) |
| Zenodo token | `F:\onec\zenodo_token.txt` (scopes deposit:write, deposit:actions) |
| DOIs | Zenodo records, prefix 10.5281 (registered with DataCite) |
| Zenodo community | https://zenodo.org/communities/jmvm (every article is added; only members can submit) |

## The life of a submission

1. **Author submits** at `/submit.html`: PDF, authors, verification level, the formal project (Level A: a
   public git repository on any host with a commit, or a .zip/.tar.gz upload of at most 24 MB), statement
   correspondence, AI-use statement. The author gets a private status link on screen and by email.
   Status: `submitted`.
2. **Verification (Level A only)** runs by itself. `queue.yml` runs every 15 minutes, picks up queued
   submissions and starts `verify-submission.yml`, which builds the project at the pinned Lean/Mathlib versions
   and runs six checks: build, no `sorry`, no new axioms or trusted code, standard axioms only, statement
   match, Lean FRO Comparator. The verified version is archived in KV (`source/<id>/<commit or archive hash>`,
   max 24 MB); for an upload the archive is unpacked safely and stored again as a clean tar.gz.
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
   not passed). It assigns the number `JMVM-YYYY-NNN`, reserves a DOI in Zenodo, adds a cover page and running
   footer to the PDF (`tools/stamp_pdf.py`), writes the article page with Google Scholar meta tags and the DOI,
   renders the browsable formal proof, publishes the source archive, commits to the repo and redeploys the
   site. Then it uploads the stamped PDF and the formal project to the Zenodo record and publishes it, which
   registers the DOI. A failed Zenodo step is retried by the next hourly run (the back end shows the record
   state). To publish at once: Actions, `publish`, Run workflow.

Lost author link: the author asks for new links on `/status.html` with the corresponding email, or the
editor uses "Reissue author link" in the back end. Either way the old link stops working at once.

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
3. Run `python3 deploy_worker.py <F:\onec>` (the folder holding cloudflareapi.txt, jmvm_admin_key.txt,
   zenodo_token.txt and vps-access\resend-key.txt). It creates the database and KV namespace if missing,
   applies migrations (re-running is safe), uploads the Worker with its bindings and keys, and binds the
   custom domain. Set `JMVM_ZENODO_MODE=draft` for tests: Zenodo records are then left as drafts, which can
   be deleted; a published Zenodo record and its DOI are permanent.

New database columns go in a new `worker/migrations_NNN_*.sql` file and also in `schema.sql`.

## Removing a published article

1. Delete `content/articles/<slug>/`, `static/papers/<slug>.pdf`, `static/sources/<slug>.tar.gz` if present,
   and its entry in `content/articles/articles.json`. Commit and push.
2. Clear its publication record, then set the status to `withdrawn` so it is not published again:
   `POST /api/admin/update` with `{"id": "...", "unpublish": true}` and then `{"id": "...", "status": "withdrawn"}`
   (header `Authorization: Bearer <editor key>`). To republish instead, send only the first call.
Removing a published article should be rare: the policies page promises a retraction notice instead.
The DOI and the Zenodo record stay: once published, a Zenodo record cannot be deleted by the journal.

## Known limits

- DOIs are Zenodo (DataCite) DOIs, not Crossref DOIs: they lead to the Zenodo record, and references are not
  deposited with Crossref. Crossref membership would be needed for journal-branded DOIs.
- Only the receipt and lost-link messages are emailed automatically. Every other letter is copied by the editor.
- Level A verification supports Lean 4 only (any public git host, or an uploaded archive).
- The GitHub Actions free tier limits run time; a Mathlib build from cache takes about 15 minutes.
- Files in KV are limited to 25 MB each (paper PDFs, final sources, source archives).
- The editor key is a single shared secret. Change it by editing `jmvm_admin_key.txt` and redeploying.
