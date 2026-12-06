-- JMVM submission database (Cloudflare D1)

CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,                -- e.g. S-2026-7F3K9Q
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL,               -- submitted, desk_review, under_review, revision_requested, accepted, rejected, withdrawn
  article_type TEXT NOT NULL,         -- research, note, verification
  title TEXT NOT NULL,
  abstract TEXT NOT NULL,
  authors_json TEXT NOT NULL,         -- [{"name","affiliation","email","orcid"}]
  corresponding_email TEXT NOT NULL,
  msc TEXT,
  level TEXT NOT NULL,                -- A, B, C (claimed by authors)
  proof_assistant TEXT,
  repo_url TEXT,
  commit_sha TEXT,
  correspondence TEXT,                -- paper result -> formal theorem name, one per line
  problem_source TEXT,
  ai_use TEXT NOT NULL,
  prior_search TEXT,
  registry_id TEXT,
  paper_name TEXT,
  paper_size INTEGER,
  author_token_hash TEXT NOT NULL,
  verify_status TEXT NOT NULL,        -- not_applicable, queued, running, passed, failed
  verify_record TEXT,                 -- JSON verification record
  verify_run_url TEXT,
  verify_updated_at TEXT,
  editor_notes TEXT DEFAULT '',
  published_at TEXT,
  article_url TEXT,
  version INTEGER DEFAULT 1,
  decision_letter TEXT,
  decision_at TEXT,
  final_name TEXT,
  final_size INTEGER,
  doi TEXT,
  zenodo_id INTEGER,
  zenodo_status TEXT,
  article_number TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id TEXT NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,                -- author, editor, system
  kind TEXT NOT NULL,
  detail TEXT
);

CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  position TEXT,
  institution TEXT,
  roles TEXT,
  areas TEXT,
  assistants TEXT,
  publications_url TEXT,
  statement TEXT,
  status TEXT NOT NULL DEFAULT 'new', -- new, contacted, accepted, declined
  notes TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_sub_verify ON submissions(verify_status);
CREATE INDEX IF NOT EXISTS idx_events_sub ON events(submission_id);

CREATE TABLE IF NOT EXISTS revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  repo_url TEXT,
  commit_sha TEXT,
  response TEXT,
  paper_name TEXT,
  paper_size INTEGER
);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  referee_name TEXT NOT NULL,
  referee_email TEXT,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL,               -- invited, submitted, declined, cancelled
  due_date TEXT,
  recommendation TEXT,                -- accept, minor, major, reject
  novelty TEXT,
  significance TEXT,
  exposition TEXT,
  statement_ok TEXT,
  comments_author TEXT,
  comments_editor TEXT,
  submitted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_reviews_sub ON reviews(submission_id);
CREATE INDEX IF NOT EXISTS idx_revisions_sub ON revisions(submission_id);
