-- The connector for AI assistants (MCP): OAuth clients registered by the assistant's app, one-time authorization
-- codes, the tokens a person granted, and what is needed to tell which company a document belongs to.
CREATE TABLE oauth_clients (
  id bigserial PRIMARY KEY,
  client_id text NOT NULL UNIQUE,
  name text NOT NULL DEFAULT '',
  redirect_uris jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_codes (
  id bigserial PRIMARY KEY,
  code_hash text NOT NULL UNIQUE,
  client_id text NOT NULL,
  user_id bigint NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  challenge text NOT NULL,
  scope text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

-- One row per connection a person approved. Only hashes are kept. The refresh token changes at every use; the
-- previous one is remembered for a moment, because the reply to a refresh may get lost on the way.
CREATE TABLE oauth_tokens (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
  client_id text NOT NULL,
  client_name text NOT NULL DEFAULT '',
  code_id bigint,
  access_hash text NOT NULL UNIQUE,
  refresh_hash text NOT NULL UNIQUE,
  prev_refresh_hash text,
  rotated_at timestamptz,
  access_expires_at timestamptz NOT NULL,
  refresh_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX oauth_tokens_user ON oauth_tokens(user_id) WHERE revoked_at IS NULL;
CREATE INDEX oauth_tokens_prev ON oauth_tokens(prev_refresh_hash) WHERE prev_refresh_hash IS NOT NULL;

-- A copy of each company's identifiers (kept in the company's own database), so that a statement or an invoice can
-- be matched to a company without starting every company's application.
CREATE TABLE company_identity (
  company_id bigint PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  legal_name text NOT NULL DEFAULT '',
  company_code text NOT NULL DEFAULT '',
  vat_code text NOT NULL DEFAULT '',
  vat_registered boolean NOT NULL DEFAULT false,
  bank_accounts jsonb NOT NULL DEFAULT '[]',
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- A one-time address the assistant is given to send a file (the original statement or invoice) straight to one
-- company; only the hash of the address is kept.
CREATE TABLE mcp_uploads (
  id bigserial PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  user_id bigint NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
  company_id bigint NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('bank_statement', 'invoice')),
  file_name text NOT NULL,
  iban text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
