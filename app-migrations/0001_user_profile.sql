CREATE TABLE IF NOT EXISTS user_profile (
  singleton_key TEXT PRIMARY KEY CHECK (singleton_key = 'primary'),
  user_id TEXT NOT NULL UNIQUE CHECK (length(trim(user_id)) > 0),
  telegram_bot_id TEXT NOT NULL CHECK (length(trim(telegram_bot_id)) > 0),
  telegram_user_id TEXT NOT NULL CHECK (length(trim(telegram_user_id)) > 0),
  destinations_json TEXT NOT NULL CHECK (json_valid(destinations_json)),
  timezone TEXT,
  sources_json TEXT NOT NULL CHECK (json_valid(sources_json)),
  revision INTEGER NOT NULL CHECK (revision > 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
