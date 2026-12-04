CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  sources TEXT NOT NULL,
  targets TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS user_trust (
  user_id TEXT PRIMARY KEY,
  username TEXT,
  trust_status TEXT NOT NULL,
  consecutive_clean_count INTEGER DEFAULT 0,
  total_spam_count INTEGER DEFAULT 0,
  whitelisted_at INTEGER,
  whitelisted_by TEXT,
  last_message_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trust_status ON user_trust(trust_status);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  name TEXT,
  username TEXT,
  type TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS processed (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_chat TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  rule_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(source_chat, message_id, rule_id)
);
