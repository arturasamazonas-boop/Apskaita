// OAuth 2.1 authorization server for the MCP connector (src/accounts/mcp.mjs).
//   * The assistant's app registers itself (dynamic client registration), sends the person to /oauth/authorize,
//     where they sign in with their own account (the e-mail code) and approve, and exchanges the code for tokens
//     (PKCE S256, public client).
//   * An access token lasts an hour; the refresh token lasts 90 days and changes at every use.
//   * Only hashes of codes and tokens are stored. A person sees their connections in the portal and can end any.
import crypto from 'node:crypto';
import {AppError} from '../db.mjs';
import {SECURITY_HEADERS} from '../http.mjs';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const s = (v, n = 300) => (v === null || v === undefined ? '' : String(v).trim().slice(0, n));
const ACCESS_SECONDS = 3600, REFRESH_DAYS = 90, CODE_SECONDS = 300, REFRESH_GRACE_SECONDS = 120;
export const SCOPE = 'apskaita';
const CORS = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '600'};

/** The site's own address as the caller sees it (PUBLIC_URL, or the request's host behind the proxy). */
export function originOf(config, req) {
  if (config.publicUrl) return config.publicUrl;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (config.secureCookies ? 'https' : 'http');
  return `${proto === 'https' ? 'https' : 'http'}://${req.headers.host}`;
}

const isLoopback = (u) => u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
function validRedirect(uri) {
  let u;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash || u.username || u.password) return false;
  return u.protocol === 'https:' || isLoopback(u);
}
/** Exact match; a loopback address (a native app on the person's own computer) matches on any port. */
function redirectAllowed(client, uri) {
  if (!validRedirect(uri)) return false;
  const u = new URL(uri);
  return client.redirect_uris.some((r) => {
    if (r === uri) return true;
    const k = new URL(r);
    return isLoopback(u) && isLoopback(k) && k.pathname === u.pathname && k.search === u.search;
  });
}

async function readBody(req, limit = 65536) {
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) throw new AppError(413, 'too_large', 'Užklausa per didelė.'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

export function createOAuth({pool, config, now = () => new Date(), log = console, audit}) {
  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, {...SECURITY_HEADERS, ...CORS, 'Cache-Control': 'no-store', Pragma: 'no-cache', 'Content-Type': 'application/json; charset=utf-8', ...headers});
    res.end(JSON.stringify(body));
  };
  const oauthError = (res, status, error, description) => json(res, status, {error, error_description: description});

  const metadata = (origin) => ({
    issuer: origin, authorization_endpoint: `${origin}/oauth/authorize`, token_endpoint: `${origin}/oauth/token`, registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'], scopes_supported: [SCOPE], service_documentation: `${origin}/`,
  });
  const resourceMetadata = (origin) => ({resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: 'Apskaita'});

  // ---------------------------------------------------------------- registration
  async function register(req, res) {
    let b;
    try { b = JSON.parse(await readBody(req)); } catch { return oauthError(res, 400, 'invalid_client_metadata', 'The body must be JSON.'); }
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map((u) => s(u, 500)) : [];
    if (!uris.length || uris.length > 10 || !uris.every(validRedirect)) return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris: 1–10 https addresses (or http on localhost).');
    // Registration is open by design, so clients nobody ever used are not kept.
    await pool.query(`DELETE FROM oauth_clients c WHERE c.created_at < $1 AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id=c.client_id)`, [new Date(now().getTime() - 86400000)]);
    if (Number((await pool.query('SELECT count(*) AS n FROM oauth_clients')).rows[0].n) > 5000) return oauthError(res, 429, 'temporarily_unavailable', 'Too many registrations. Try again tomorrow.');
    const clientId = `mcp_${crypto.randomBytes(16).toString('hex')}`;
    const name = s(b.client_name, 80) || 'MCP klientas';
    const t = now();
    await pool.query('INSERT INTO oauth_clients(client_id, name, redirect_uris, created_at) VALUES ($1,$2,$3,$4)', [clientId, name, JSON.stringify(uris), t]);
    json(res, 201, {client_id: clientId, client_id_issued_at: Math.floor(t.getTime() / 1000), client_name: name, redirect_uris: uris,
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: SCOPE});
  }

  // ---------------------------------------------------------------- authorization (the person's approval)
  /** What the approval page shows; throws when the request cannot be trusted enough to send the person back. */
  async function describeRequest(q) {
    const client = (await pool.query('SELECT * FROM oauth_clients WHERE client_id=$1', [s(q.client_id, 100)])).rows[0];
    if (!client) throw new AppError(400, 'oauth_client', 'Programa, kuri prašo prieigos, neatpažinta. Pabandykite prijungti iš naujo.');
    const redirectUri = s(q.redirect_uri, 500);
    if (!redirectAllowed(client, redirectUri)) throw new AppError(400, 'oauth_redirect', 'Grįžimo adresas nesutampa su tuo, kurį programa užregistravo.');
    if (q.response_type !== 'code') throw new AppError(400, 'oauth_request', 'Nepalaikomas prašymo tipas.');
    const challenge = s(q.code_challenge, 200);
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) throw new AppError(400, 'oauth_request', 'Prašyme trūksta PKCE (S256).');
    const host = new URL(redirectUri).host;
    // The name is whatever the app called itself; the address the person is sent back to is what can be trusted.
    return {client, redirectUri, challenge, state: s(q.state, 1000), host, loopback: isLoopback(new URL(redirectUri)), known: ['claude.ai', 'claude.com'].includes(host)};
  }

  async function approve(user, q, allow) {
    const r = await describeRequest(q);
    const back = new URL(r.redirectUri);
    if (r.state) back.searchParams.set('state', r.state);
    if (!allow) { back.searchParams.set('error', 'access_denied'); return {redirect: back.toString()}; }
    const code = crypto.randomBytes(32).toString('hex');
    const t = now();
    await pool.query('INSERT INTO oauth_codes(code_hash, client_id, user_id, redirect_uri, challenge, scope, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [sha(code), r.client.client_id, user.id, r.redirectUri, r.challenge, SCOPE, t, new Date(t.getTime() + CODE_SECONDS * 1000)]);
    await audit(pool, user.id, 'mcp.approve', null, {client: r.client.name, host: r.host});
    back.searchParams.set('code', code);
    return {redirect: back.toString()};
  }

  // ---------------------------------------------------------------- tokens
  const newTokens = (t) => {
    const access = `at_${crypto.randomBytes(32).toString('hex')}`, refresh = `rt_${crypto.randomBytes(32).toString('hex')}`;
    return {access, refresh, accessExpires: new Date(t.getTime() + ACCESS_SECONDS * 1000), refreshExpires: new Date(t.getTime() + REFRESH_DAYS * 86400000)};
  };
  const tokenReply = (k) => ({access_token: k.access, token_type: 'Bearer', expires_in: ACCESS_SECONDS, refresh_token: k.refresh, scope: SCOPE});

  async function token(req, res) {
    const raw = await readBody(req);
    let p;
    try { p = String(req.headers['content-type'] || '').includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw)); } catch { return oauthError(res, 400, 'invalid_request', 'Unreadable body.'); }
    const clientId = s(p.client_id, 100);
    const client = clientId ? (await pool.query('SELECT * FROM oauth_clients WHERE client_id=$1', [clientId])).rows[0] : null;
    // An unknown client is told to register again (RFC 6749 §5.2).
    if (!client) return oauthError(res, 401, 'invalid_client', 'Unknown client_id.');
    const t = now();
    if (p.grant_type === 'authorization_code') {
      const code = (await pool.query('SELECT * FROM oauth_codes WHERE code_hash=$1', [sha(s(p.code, 200))])).rows[0];
      if (!code || code.client_id !== clientId) return oauthError(res, 400, 'invalid_grant', 'Unknown authorization code.');
      if (code.used_at) {
        // A code presented twice: whoever holds the tokens from it may not be the person who approved.
        await pool.query('UPDATE oauth_tokens SET revoked_at=$2 WHERE code_id=$1 AND revoked_at IS NULL', [code.id, t]);
        verifyCache.clear();
        return oauthError(res, 400, 'invalid_grant', 'The authorization code was already used.');
      }
      if (new Date(code.expires_at) <= t) return oauthError(res, 400, 'invalid_grant', 'The authorization code has expired.');
      if (p.redirect_uri !== undefined && p.redirect_uri !== code.redirect_uri) return oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match.');
      const verifier = s(p.code_verifier, 200);
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || crypto.createHash('sha256').update(verifier).digest('base64url') !== code.challenge) return oauthError(res, 400, 'invalid_grant', 'PKCE verification failed.');
      if (!(await pool.query('UPDATE oauth_codes SET used_at=$2 WHERE id=$1 AND used_at IS NULL', [code.id, t])).rowCount) return oauthError(res, 400, 'invalid_grant', 'The authorization code was already used.');
      const k = newTokens(t);
      await pool.query(`INSERT INTO oauth_tokens(user_id, client_id, client_name, code_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [code.user_id, clientId, client.name, code.id, sha(k.access), sha(k.refresh), k.accessExpires, k.refreshExpires, t]);
      return json(res, 200, tokenReply(k));
    }
    if (p.grant_type === 'refresh_token') {
      const h = sha(s(p.refresh_token, 200));
      let row = (await pool.query('SELECT * FROM oauth_tokens WHERE refresh_hash=$1', [h])).rows[0];
      if (!row) {
        // The previous refresh token is accepted for a moment (the reply to the last refresh may not have arrived);
        // later it means the token was copied, and the connection is ended.
        const old = (await pool.query('SELECT * FROM oauth_tokens WHERE prev_refresh_hash=$1', [h])).rows[0];
        if (old && !old.revoked_at && old.rotated_at && t.getTime() - new Date(old.rotated_at).getTime() <= REFRESH_GRACE_SECONDS * 1000) row = old;
        else if (old) { await pool.query('UPDATE oauth_tokens SET revoked_at=$2 WHERE id=$1 AND revoked_at IS NULL', [old.id, t]); verifyCache.clear(); }
      }
      if (!row || row.revoked_at || row.client_id !== clientId || new Date(row.refresh_expires_at) <= t) return oauthError(res, 400, 'invalid_grant', 'The refresh token is not valid any more. Connect again.');
      const k = newTokens(t);
      const done = await pool.query(`UPDATE oauth_tokens SET access_hash=$2, refresh_hash=$3, prev_refresh_hash=$4, rotated_at=$5, access_expires_at=$6, refresh_expires_at=$7 WHERE id=$1 AND refresh_hash=$8 AND revoked_at IS NULL`,
        [row.id, sha(k.access), sha(k.refresh), row.refresh_hash, t, k.accessExpires, k.refreshExpires, row.refresh_hash]);
      if (!done.rowCount) return oauthError(res, 400, 'invalid_grant', 'The refresh token was used at the same moment elsewhere. Try again.');
      verifyCache.clear();
      return json(res, 200, tokenReply(k));
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'authorization_code or refresh_token.');
  }

  // ---------------------------------------------------------------- checking a bearer token
  const verifyCache = new Map(); // access hash → {at, value}
  async function verify(req) {
    const m = /^Bearer\s+(at_[a-f0-9]{64})$/i.exec(String(req.headers.authorization || ''));
    if (!m) return null;
    const key = sha(m[1]), t = now(), hit = verifyCache.get(key);
    if (hit && t.getTime() - hit.at < 5000) return hit.value;
    const r = (await pool.query(`SELECT k.id, k.client_name, k.last_used_at, u.id AS user_id, u.email, u.name FROM oauth_tokens k JOIN account_users u ON u.id=k.user_id
      WHERE k.access_hash=$1 AND k.revoked_at IS NULL AND k.access_expires_at > $2`, [key, t])).rows[0];
    const value = r ? {tokenId: String(r.id), client: r.client_name, user: {id: String(r.user_id), email: r.email, name: r.name}} : null;
    if (r && (!r.last_used_at || t.getTime() - new Date(r.last_used_at).getTime() > 300000)) pool.query('UPDATE oauth_tokens SET last_used_at=$2 WHERE id=$1', [r.id, t]).catch(() => {});
    if (verifyCache.size > 2000) verifyCache.clear();
    verifyCache.set(key, {at: t.getTime(), value});
    return value;
  }

  // ---------------------------------------------------------------- a person's connections
  async function connections(userId) {
    return (await pool.query(`SELECT id, client_name, created_at, last_used_at FROM oauth_tokens WHERE user_id=$1 AND revoked_at IS NULL AND refresh_expires_at > $2 ORDER BY id DESC`, [userId, now()])).rows
      .map((r) => ({id: String(r.id), client: r.client_name, createdAt: r.created_at, lastUsedAt: r.last_used_at}));
  }
  async function disconnect(userId, id) {
    const r = await pool.query('UPDATE oauth_tokens SET revoked_at=$3 WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING client_name', [id, userId, now()]);
    if (!r.rowCount) throw new AppError(404, 'not_found', 'Jungtis nerasta.');
    verifyCache.clear();
    await audit(pool, userId, 'mcp.disconnect', null, {client: r.rows[0].client_name});
    return {ok: true};
  }

  /** The OAuth endpoints; true when the request was one of them. */
  async function handle(req, res, url) {
    const p = url.pathname.replace(/\/$/, '');
    const known = p.startsWith('/.well-known/oauth-') || p === '/oauth/register' || p === '/oauth/token';
    if (!known) return false;
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return true; }
      const origin = originOf(config, req);
      if (req.method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')) json(res, 200, resourceMetadata(origin), {'Cache-Control': 'public, max-age=300'});
      else if (req.method === 'GET' && (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/oauth-authorization-server/mcp')) json(res, 200, metadata(origin), {'Cache-Control': 'public, max-age=300'});
      else if (req.method === 'POST' && p === '/oauth/register') await register(req, res);
      else if (req.method === 'POST' && p === '/oauth/token') await token(req, res);
      else oauthError(res, 404, 'not_found', 'No such endpoint.');
    } catch (e) {
      if (e instanceof AppError) oauthError(res, e.status, 'invalid_request', e.message);
      else { log.error?.(`[oauth] ${req.method} ${p} failed:`, e.stack || e.message); if (!res.headersSent) oauthError(res, 500, 'server_error', 'Server error.'); }
    }
    return true;
  }

  return {handle, verify, describeRequest, approve, connections, disconnect, resourceMetadataUrl: (origin) => `${origin}/.well-known/oauth-protected-resource/mcp`};
}
