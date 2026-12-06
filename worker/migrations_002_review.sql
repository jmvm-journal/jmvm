-- review workflow, revisions, final files, source archive
ALTER TABLE submissions ADD COLUMN version INTEGER DEFAULT 1;
ALTER TABLE submissions ADD COLUMN decision_letter TEXT;
ALTER TABLE submissions ADD COLUMN decision_at TEXT;
ALTER TABLE submissions ADD COLUMN final_name TEXT;
ALTER TABLE submissions ADD COLUMN final_size INTEGER;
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
