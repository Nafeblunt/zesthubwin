-- Store SHA-256('site-invite:' || UPPER(TRIM(code))) for each invite.
-- max_uses=0 allows unlimited Discord accounts to redeem the code.
CREATE TABLE IF NOT EXISTS site_invites (
  code_hash TEXT PRIMARY KEY,
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 0),
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS site_invite_redemptions (
  discord_id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL REFERENCES site_invites(code_hash),
  redeemed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS site_invite_redemptions_code
  ON site_invite_redemptions(code_hash);
