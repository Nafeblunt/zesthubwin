-- Banned Discord accounts can't log in. Adding a ban also logs them out everywhere.
CREATE TABLE IF NOT EXISTS banned_users (
  discord_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  banned_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TRIGGER IF NOT EXISTS banned_users_logout AFTER INSERT ON banned_users
BEGIN
  DELETE FROM website_sessions WHERE discord_id = NEW.discord_id;
END;

-- What happened and who did it. Old rows are removed after 90 days.
CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  discord_id TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS activity_log_at ON activity_log(at);
CREATE INDEX IF NOT EXISTS activity_log_user ON activity_log(discord_id, at);

-- Everyone who has logged in on the website. Roles are a snapshot from their last page load.
CREATE TABLE IF NOT EXISTS website_users (
  discord_id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  avatar_url TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  buyer INTEGER NOT NULL DEFAULT 0,
  market_owner INTEGER NOT NULL DEFAULT 0,
  shoutbox_writer INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  login_count INTEGER NOT NULL DEFAULT 0,
  last_ip TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS website_users_last_seen ON website_users(last_seen);

-- Fill it with people who logged in before this table existed.
INSERT OR IGNORE INTO website_users(discord_id,username,first_seen,last_seen)
  SELECT discord_id, MAX(username), unixepoch(), unixepoch() FROM website_sessions GROUP BY discord_id;
INSERT OR IGNORE INTO website_users(discord_id,username,first_seen,last_seen)
  SELECT discord_id, MAX(discord_username), MIN(redeemed_at), MAX(redeemed_at) FROM website_account_licenses GROUP BY discord_id;
-- Anyone who ever posted in chat, the shoutbox, forum or market, even if they're not logged in right now.
INSERT OR IGNORE INTO website_users(discord_id,username,avatar_url,first_seen,last_seen)
  SELECT author_id, MAX(author_name), MAX(author_avatar), MIN(created_at), MAX(created_at) FROM public_chat_messages GROUP BY author_id;
INSERT OR IGNORE INTO website_users(discord_id,username,avatar_url,first_seen,last_seen)
  SELECT author_id, MAX(author_name), MAX(author_avatar), MIN(created_at), MAX(created_at) FROM chat_messages GROUP BY author_id;
INSERT OR IGNORE INTO website_users(discord_id,username,first_seen,last_seen)
  SELECT author_id, MAX(author_name), MIN(created_at), MAX(created_at) FROM community_posts GROUP BY author_id;
-- Anyone in the activity log (logins, downloads, redeems since the log was added).
INSERT OR IGNORE INTO website_users(discord_id,username,first_seen,last_seen)
  SELECT discord_id, MAX(CASE WHEN action='login' THEN detail END), MIN(at), MAX(at) FROM activity_log
  WHERE discord_id IS NOT NULL GROUP BY discord_id HAVING MAX(CASE WHEN action='login' THEN detail END) IS NOT NULL;
