-- Accounts above the companies: who a person is (an e-mail address), how they sign in (a 6-digit code sent to that
-- address), which companies they may open and with what rights. Every company keeps its own database, as before;
-- this database only knows that the company exists and who its members are.

CREATE TABLE account_users (
  id bigserial PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(email)),
  name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

-- One-time sign-in codes. Only a hash is kept; a code is valid for a few minutes, for a few attempts, once.
CREATE TABLE login_codes (
  id bigserial PRIMARY KEY,
  email text NOT NULL,
  code_hash text NOT NULL,
  ip text NOT NULL DEFAULT '',
  attempts int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX login_codes_email_idx ON login_codes(email, created_at DESC);
CREATE INDEX login_codes_ip_idx ON login_codes(ip, created_at DESC);

-- Long-lived sessions ("stay signed in"): the cookie holds a random token, the table its hash.
CREATE TABLE account_sessions (
  token_hash text PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
  csrf_token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  user_agent text NOT NULL DEFAULT ''
);
CREATE INDEX account_sessions_user_idx ON account_sessions(user_id);

CREATE TABLE companies (
  id bigserial PRIMARY KEY,
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,40}$'),
  name text NOT NULL,
  db_name text,                         -- its own database; NULL for an environment that existed before accounts
  legacy_env text UNIQUE,               -- 'main' or the old test environment's name (ieva, sonata, test)
  created_by bigint REFERENCES account_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_opened_at timestamptz,
  archived_at timestamptz
);

CREATE TABLE memberships (
  company_id bigint NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('admin','accountant','readonly')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_opened_at timestamptz,
  PRIMARY KEY (company_id, user_id)
);
CREATE INDEX memberships_user_idx ON memberships(user_id);

-- An invitation waits for the address to sign in; then it becomes a membership.
CREATE TABLE invitations (
  id bigserial PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  email text NOT NULL CHECK (email = lower(email)),
  role text NOT NULL CHECK (role IN ('admin','accountant','readonly')),
  invited_by bigint REFERENCES account_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, email)
);

CREATE TABLE account_audit (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  user_id bigint,
  action text NOT NULL,
  company_id bigint,
  details jsonb NOT NULL DEFAULT '{}'
);
