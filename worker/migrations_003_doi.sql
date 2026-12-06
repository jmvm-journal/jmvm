-- DOIs through Zenodo
ALTER TABLE submissions ADD COLUMN doi TEXT;
ALTER TABLE submissions ADD COLUMN zenodo_id INTEGER;
ALTER TABLE submissions ADD COLUMN zenodo_status TEXT;
ALTER TABLE submissions ADD COLUMN article_number TEXT;
