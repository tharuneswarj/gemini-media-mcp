-- Library sign-ins. Kept here, and not only in the cookie, so that signing out ends one for good.
CREATE TABLE library_sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires INTEGER NOT NULL -- unix seconds
);
