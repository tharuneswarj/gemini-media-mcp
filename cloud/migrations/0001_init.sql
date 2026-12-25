CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  created TEXT NOT NULL,
  state TEXT NOT NULL,
  cost REAL NOT NULL,
  billed INTEGER NOT NULL DEFAULT 1, -- 0 once a job failed in a way Google doesn't charge for
  data TEXT NOT NULL
);
CREATE INDEX jobs_created ON jobs (created);
CREATE INDEX jobs_state ON jobs (state);

CREATE TABLE sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);

CREATE TABLE media (
  path TEXT PRIMARY KEY, -- the R2 key
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  created TEXT NOT NULL,
  sidecar TEXT
);
CREATE INDEX media_created ON media (created);
