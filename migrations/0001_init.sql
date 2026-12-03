-- ログインした人と、みんなのランキング
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,              -- 表示する名前
  name_key TEXT NOT NULL UNIQUE,   -- 同じ名前かどうかの判定用（NFKC＋小文字）
  pass_hash TEXT NOT NULL,         -- PBKDF2-SHA256 の結果（16進）
  salt TEXT NOT NULL,
  fails INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,     -- トークンそのものは保存せず、SHA-256 だけ持つ
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE scores (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL,              -- 電鍵-お題-シフト（例 paddle-short-90）
  yen INTEGER NOT NULL,
  wpm REAL NOT NULL,
  items INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX scores_mode ON scores(mode, user_id, yen);
CREATE INDEX scores_user ON scores(user_id, created_at);
