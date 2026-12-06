-- adds publishing columns to an existing database
ALTER TABLE submissions ADD COLUMN published_at TEXT;
ALTER TABLE submissions ADD COLUMN article_url TEXT;
