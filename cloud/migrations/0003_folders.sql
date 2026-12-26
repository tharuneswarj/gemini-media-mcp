-- A file's folder in the library. The path stays the same when it changes, so links and finished jobs keep working.
ALTER TABLE media ADD COLUMN folder TEXT NOT NULL DEFAULT '';
CREATE INDEX media_folder ON media (folder, created);
