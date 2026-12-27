CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  link TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  repo TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL
);
CREATE INDEX sessions_last ON sessions (last_at DESC);

CREATE TABLE pieces (
  n INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  agent TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('user', 'claude', 'thinking', 'command', 'output', 'system')),
  tool TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL
);
CREATE INDEX pieces_session ON pieces (session_id, n);

CREATE VIRTUAL TABLE pieces_fts USING fts5 (text, content = 'pieces', content_rowid = 'n', tokenize = 'unicode61');
CREATE TRIGGER pieces_added AFTER INSERT ON pieces BEGIN
  INSERT INTO pieces_fts (rowid, text) VALUES (new.n, new.text);
END;
CREATE TRIGGER pieces_removed AFTER DELETE ON pieces BEGIN
  INSERT INTO pieces_fts (pieces_fts, rowid, text) VALUES ('delete', old.n, old.text);
END;

-- Sessions deleted on the page stay deleted: the hook's later sends for them are ignored.
CREATE TABLE removed (session_id TEXT PRIMARY KEY, at TEXT NOT NULL);

-- setup_code, password, ingest_key: only salted or random-token hashes are stored.
CREATE TABLE auth (name TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER);
CREATE TABLE logins (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE attempts (ip TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX attempts_at ON attempts (at);
