// Accounts above the companies (ACCOUNTS=true).
//   * A person is an e-mail address. Signing in (and registering – the same step): a 6-digit code is sent to the
//     address; entering it starts a long-lived session ("stay signed in").
//   * A person may create several companies and be invited into others. Every company is the same application with
//     its own database, served under /c/<slug>/; the company's app is started when it is first opened and stopped
//     after a while without use.
//   * The company's app trusts the account layer for who the user is and what role they have in that company
//     (req.accountUser, set here and nowhere else).
// The portal (sign-in, list of companies, members) is served at "/"; its API is under /api/account/.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import {ROOT} from '../config.mjs';
import {createPool, migrate, AppError, translateDbError, tx} from '../db.mjs';
import {createApp} from '../app.mjs';
import {createRouter, parseCookies, readJson, sameOrigin, send, serveStatic, SECURITY_HEADERS} from '../http.mjs';
import {startScheduler} from '../scheduler.mjs';
import {tenantDatabaseUrl, ensureDatabase} from '../tenants.mjs';
import {mailConfigured, sendMail} from './mail.mjs';
import {createOAuth, originOf as publicOrigin} from './oauth.mjs';
import {createMcp} from './mcp.mjs';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/;
const ROLES = ['admin', 'accountant', 'readonly'];
const ROLE_LT = {admin: 'administratorius', accountant: 'buhalteris', readonly: 'tik peržiūra'};
const COOKIE = 'acc';
const CODE_MINUTES = 10, CODE_ATTEMPTS = 5, RESEND_SECONDS = 60, CODES_PER_HOUR = 6, CODES_PER_HOUR_IP = 30;
const RESERVED = new Set(['api', 'c', 'css', 'js', 'img', 'nauja', 'new', 'admin', 'account', 'login']);
const s = (v, n = 200) => (v === null || v === undefined ? '' : String(v).trim().slice(0, n));
const normEmail = (v) => s(v, 200).toLowerCase();

/** "UAB „Ąžuolo dirbtuvės“" → "azuolo-dirbtuves". */
export function slugify(name) {
  const base = String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/\b(uab|mb|ab|ii|vsi|tub|kub)\b/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '');
  return base.length >= 2 ? base : 'imone';
}

export async function createAccounts(config, {log = console, env = process.env, mailer = null, now = () => new Date()} = {}) {
  const mainUrl = config.databaseUrl;
  const controlUrl = config.accountsDatabaseUrl || tenantDatabaseUrl(mainUrl, 'accounts', {});
  if (!config.accountsDatabaseUrl) await ensureDatabase(mainUrl, controlUrl);
  const pool = createPool(controlUrl, {max: 4});
  await migrate(pool, (m) => log.info?.(`[paskyros] ${m}`), {dir: path.join(ROOT, 'migrations-accounts')});
  const mainDb = decodeURIComponent(new URL(mainUrl).pathname.replace(/^\//, '')) || 'postgres';
  const secret = config.secretKey || env.APP_SECRET_KEY || 'dev-only-secret';
  const audit = (db, userId, action, companyId = null, details = {}) => db.query('INSERT INTO account_audit(user_id, action, company_id, details) VALUES ($1,$2,$3,$4)', [userId, action, companyId, details]);
  const deliver = mailer || (mailConfigured(config) ? (m) => sendMail(config, m) : null);
  const sentCodes = []; // tests only (config.accountsKeepCodes): the last codes "sent"

  // ---------------------------------------------------------------- sign-in codes and sessions
  const codeHash = (email, code) => sha(`${secret}|${email}|${code}`);

  async function requestCode(email, ip) {
    email = normEmail(email);
    if (!EMAIL_RE.test(email)) throw new AppError(400, 'email', 'Įveskite teisingą el. pašto adresą.');
    if (!deliver) throw new AppError(503, 'email_not_configured', 'Prisijungimo kodų siųsti negalima: laiškų siuntimas nenustatytas (EMAIL_PROVIDER, EMAIL_API_KEY, EMAIL_FROM).');
    const t = now();
    const recent = (await pool.query(`SELECT created_at FROM login_codes WHERE email=$1 AND created_at > $2 ORDER BY created_at DESC`, [email, new Date(t.getTime() - 3600000)])).rows;
    if (recent[0] && t.getTime() - new Date(recent[0].created_at).getTime() < RESEND_SECONDS * 1000) {
      const wait = RESEND_SECONDS - Math.floor((t.getTime() - new Date(recent[0].created_at).getTime()) / 1000);
      throw new AppError(429, 'too_soon', `Kodas ką tik išsiųstas. Naują galėsite gauti po ${wait} s.`, {wait});
    }
    if (recent.length >= CODES_PER_HOUR) throw new AppError(429, 'too_many', 'Per daug kodų šiam adresui per valandą. Pabandykite vėliau.');
    if (ip && (await pool.query(`SELECT count(*)::int AS n FROM login_codes WHERE ip=$1 AND created_at > $2`, [ip, new Date(t.getTime() - 3600000)])).rows[0].n >= CODES_PER_HOUR_IP) throw new AppError(429, 'too_many', 'Per daug bandymų iš šio tinklo. Pabandykite vėliau.');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    // A new code replaces the earlier ones of the address.
    await pool.query('UPDATE login_codes SET used_at=$2 WHERE email=$1 AND used_at IS NULL', [email, t]);
    await pool.query('INSERT INTO login_codes(email, code_hash, ip, created_at, expires_at) VALUES ($1,$2,$3,$4,$5)', [email, codeHash(email, code), ip || '', t, new Date(t.getTime() + CODE_MINUTES * 60000)]);
    if (config.accountsKeepCodes) sentCodes.push({email, code});
    try {
      await deliver({to: email, subject: `Apskaita: prisijungimo kodas ${code}`,
        text: `Jūsų prisijungimo kodas: ${code}\n\nKodas galioja ${CODE_MINUTES} minučių ir tinka vieną kartą. Jei neprašėte prisijungti, šį laišką tiesiog ištrinkite – be kodo niekas neprisijungs.\n\nApskaita`});
    } catch (e) {
      log.error?.(`[paskyros] kodo laiškas neišsiųstas (${email}): ${e.message}`);
      await pool.query('UPDATE login_codes SET used_at=$2 WHERE email=$1 AND used_at IS NULL', [email, t]);
      throw new AppError(502, 'email_failed', 'Laiško su kodu išsiųsti nepavyko. Patikrinkite adresą ir pabandykite dar kartą.');
    }
    return {ok: true, minutes: CODE_MINUTES, resendIn: RESEND_SECONDS};
  }

  async function verifyCode(email, code, {name = '', userAgent = ''} = {}) {
    email = normEmail(email); code = String(code || '').replace(/\D/g, '');
    if (!EMAIL_RE.test(email) || code.length !== 6) throw new AppError(400, 'code', 'Įveskite 6 skaitmenų kodą iš laiško.');
    const row = (await pool.query('SELECT * FROM login_codes WHERE email=$1 AND used_at IS NULL ORDER BY id DESC LIMIT 1', [email])).rows[0];
    const t = now();
    if (!row || new Date(row.expires_at) <= t) throw new AppError(401, 'code_expired', 'Kodas nebegalioja. Paprašykite naujo kodo.');
    if (!crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(codeHash(email, code)))) {
      // Every wrong attempt counts; after a few the code is spent.
      const attempts = (await pool.query('UPDATE login_codes SET attempts=attempts+1 WHERE id=$1 RETURNING attempts', [row.id])).rows[0].attempts;
      if (attempts >= CODE_ATTEMPTS) await pool.query('UPDATE login_codes SET used_at=$2 WHERE id=$1 AND used_at IS NULL', [row.id, t]);
      throw new AppError(401, 'code_wrong', attempts >= CODE_ATTEMPTS ? 'Per daug neteisingų bandymų. Paprašykite naujo kodo.' : `Neteisingas kodas. Liko bandymų: ${CODE_ATTEMPTS - attempts}.`);
    }
    return tx(pool, async (db) => {
      // Spent here, once: a second request with the same code finds nothing to spend.
      if (!(await db.query('UPDATE login_codes SET used_at=$2 WHERE id=$1 AND used_at IS NULL AND attempts < $3 RETURNING id', [row.id, t, CODE_ATTEMPTS])).rowCount) throw new AppError(401, 'code_expired', 'Kodas nebegalioja. Paprašykite naujo kodo.');
      let user = (await db.query('SELECT * FROM account_users WHERE email=$1', [email])).rows[0];
      const isNew = !user;
      if (!user) user = (await db.query('INSERT INTO account_users(email, name) VALUES ($1,$2) RETURNING *', [email, s(name, 100)])).rows[0];
      await db.query('UPDATE account_users SET last_login_at=$2 WHERE id=$1', [user.id, t]);
      // Invitations waiting for this address become memberships.
      const inv = (await db.query('DELETE FROM invitations WHERE email=$1 RETURNING company_id, role', [email])).rows;
      for (const i of inv) await db.query('INSERT INTO memberships(company_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (company_id, user_id) DO NOTHING', [i.company_id, user.id, i.role]);
      const token = crypto.randomBytes(32).toString('hex'), csrf = crypto.randomBytes(24).toString('hex');
      await db.query('INSERT INTO account_sessions(token_hash, user_id, csrf_token, created_at, last_seen_at, expires_at, user_agent) VALUES ($1,$2,$3,$4,$4,$5,$6)',
        [sha(token), user.id, csrf, t, new Date(t.getTime() + config.accountSessionDays * 86400000), s(userAgent, 200)]);
      await audit(db, user.id, isNew ? 'register' : 'login', null, {invitationsAccepted: inv.length});
      return {token, csrf, user: publicUser(user), isNew};
    });
  }

  const publicUser = (u) => ({id: String(u.id), email: u.email, name: u.name});
  const sessionCache = new Map(); // token hash → {at, value}: one database read per few seconds, not per request

  async function session(token) {
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    const key = sha(token), hit = sessionCache.get(key), t = now();
    if (hit && t.getTime() - hit.at < 5000) return hit.value;
    const r = (await pool.query(`SELECT s.csrf_token, s.expires_at, s.last_seen_at, u.* FROM account_sessions s JOIN account_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at > $2`, [key, t])).rows[0];
    let value = null;
    if (r) {
      value = {user: publicUser(r), csrf: r.csrf_token, tokenHash: key, renew: false};
      // Sliding expiry, written at most once a day: a session in use does not run out.
      if (t.getTime() - new Date(r.last_seen_at).getTime() > 86400000) {
        await pool.query('UPDATE account_sessions SET last_seen_at=$2, expires_at=$3 WHERE token_hash=$1', [key, t, new Date(t.getTime() + config.accountSessionDays * 86400000)]);
        value.renew = true;
      }
    }
    if (sessionCache.size > 5000) sessionCache.clear();
    sessionCache.set(key, {at: t.getTime(), value});
    return value;
  }
  const cookieHeader = (token, maxAge) => `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${config.secureCookies ? '; Secure' : ''}`;

  // ---------------------------------------------------------------- companies and members
  const companyUrl = (c) => (c.legacy_env ? (c.legacy_env === 'main' ? mainUrl : tenantDatabaseUrl(mainUrl, c.legacy_env, env)) : (() => { const u = new URL(mainUrl); u.pathname = `/${c.db_name}`; return u.toString(); })());
  const storageOf = (c) => (c.legacy_env === 'main' ? config.storageDir : c.legacy_env ? path.join(config.storageDir, 'tenants', c.legacy_env) : path.join(config.storageDir, 'companies', String(c.id)));

  /** The person's companies: the default one first (it opens after signing in), the rest by name. */
  async function companiesOf(userId) {
    const rows = (await pool.query(`SELECT c.id, c.slug, c.name, c.legacy_env, m.role, m.last_opened_at, m.created_at AS joined, u.default_company_id,
        (SELECT count(*)::int FROM memberships x WHERE x.company_id=c.id) AS members
      FROM memberships m JOIN companies c ON c.id=m.company_id JOIN account_users u ON u.id=m.user_id
      WHERE m.user_id=$1 AND c.archived_at IS NULL AND (c.legacy_env IS NULL OR c.legacy_env <> $2::text) ORDER BY m.created_at, c.id`, [userId, demoEnv || ''])).rows;
    const def = rows.find((c) => String(c.id) === String(c.default_company_id)) || rows.find((c) => c.legacy_env === 'main') || rows[0];
    return rows.map((c) => ({id: String(c.id), slug: c.slug, name: c.name, role: c.role, lastOpened: c.last_opened_at, members: c.members, url: `/c/${c.slug}/`, isDefault: c === def}))
      .sort((x, y) => (y.isDefault - x.isDefault) || x.name.localeCompare(y.name, 'lt'));
  }

  async function freeSlug(db, name) {
    const base = slugify(name);
    for (let i = 0; i < 20; i++) {
      const slug = i === 0 && !RESERVED.has(base) ? base : `${base}-${crypto.randomBytes(2).toString('hex')}`;
      if (!(await db.query('SELECT 1 FROM companies WHERE slug=$1', [slug])).rowCount) return slug;
    }
    return `${base}-${crypto.randomBytes(4).toString('hex')}`;
  }

  async function createCompany(user, name) {
    name = s(name, 120);
    if (name.length < 2) throw new AppError(400, 'name', 'Įveskite įmonės pavadinimą.');
    const mine = (await pool.query('SELECT count(*)::int AS n FROM companies WHERE created_by=$1 AND archived_at IS NULL', [user.id])).rows[0].n;
    if (mine >= config.accountMaxCompanies) throw new AppError(422, 'limit', `Pasiekta riba: vienas žmogus gali sukurti iki ${config.accountMaxCompanies} įmonių.`);
    const total = (await pool.query('SELECT count(*)::int AS n FROM companies WHERE archived_at IS NULL AND legacy_env IS NULL')).rows[0].n;
    if (total >= config.accountMaxCompaniesTotal) throw new AppError(422, 'limit_total', 'Šiuo metu naujų įmonių sukurti nebegalima (pasiekta sistemos riba). Kreipkitės į administratorių.');
    const c = await tx(pool, async (db) => {
      const slug = await freeSlug(db, name);
      const row = (await db.query('INSERT INTO companies(slug, name, created_by) VALUES ($1,$2,$3) RETURNING *', [slug, name, user.id])).rows[0];
      const dbName = `${mainDb}_c${row.id}`;
      await db.query('UPDATE companies SET db_name=$2 WHERE id=$1', [row.id, dbName]);
      await db.query(`INSERT INTO memberships(company_id, user_id, role) VALUES ($1,$2,'admin')`, [row.id, user.id]);
      await audit(db, user.id, 'company.create', row.id, {name, slug});
      return {...row, db_name: dbName};
    });
    try {
      await ensureDatabase(mainUrl, companyUrl(c));
      const entry = await appFor(c);
      await entry.app.pool.query('UPDATE company_settings SET name=$1 WHERE id=1', [name]);
    } catch (e) {
      log.error?.(`[paskyros] įmonės „${name}“ sukurti nepavyko: ${e.message}`);
      await pool.query('DELETE FROM companies WHERE id=$1', [c.id]);
      throw new AppError(500, 'create_failed', 'Įmonės sukurti nepavyko. Pabandykite dar kartą.');
    }
    return {id: String(c.id), slug: c.slug, name: c.name, role: 'admin', url: `/c/${c.slug}/`};
  }

  // ---------------------------------------------------------------- the demo company
  // One of the earlier environments, open to everyone – signed in or not – as one shared user: anyone may look
  // around and enter data, and everyone sees the same.
  const demoEnv = config.accountDemo && (config.tenants || []).includes(config.accountDemo) ? config.accountDemo : '';
  const DEMO_USER = {email: 'demo@apskaita.local', name: 'Demonstracija', role: 'accountant'};
  const DEMO_COOKIE = 'demo';
  let demoRow = null, demoAt = 0;
  async function demoCompany() {
    if (!demoEnv) return null;
    if (Date.now() - demoAt > 60000) { demoRow = (await pool.query('SELECT * FROM companies WHERE legacy_env=$1 AND archived_at IS NULL', [demoEnv])).rows[0] || null; demoAt = Date.now(); }
    return demoRow;
  }
  const demoInfo = async () => { const c = await demoCompany(); return c ? {name: c.name, url: `/c/${c.slug}/`} : null; };

  async function membership(userId, key, by = 'slug') {
    return (await pool.query(`SELECT c.*, m.role FROM companies c JOIN memberships m ON m.company_id=c.id AND m.user_id=$1 WHERE c.${by === 'id' ? 'id' : 'slug'}=$2 AND c.archived_at IS NULL`, [userId, key])).rows[0] || null;
  }
  async function adminOf(user, id) {
    if (!/^\d+$/.test(String(id))) throw new AppError(404, 'not_found', 'Įmonė nerasta.');
    const c = await membership(user.id, id, 'id');
    if (!c) throw new AppError(404, 'not_found', 'Įmonė nerasta.');
    if (c.role !== 'admin') throw new AppError(403, 'forbidden', 'Tai gali daryti tik įmonės administratorius.');
    return c;
  }
  const flushCompany = (id) => { const e = apps.get(String(id)); if (e) e.users.clear(); };

  // ---------------------------------------------------------------- company apps, started when first opened
  const apps = new Map(); // company id → {promise, app, lastUsed, stopScheduler, users: Map(email → {at, session})}
  function appFor(c) {
    const key = String(c.id);
    let e = apps.get(key);
    if (!e) {
      e = {lastUsed: Date.now(), users: new Map(), app: null, stopScheduler: null};
      e.promise = (async () => {
        const cfg = {...config, databaseUrl: companyUrl(c), basePath: `/c/${c.slug}`, envLabel: '', storageDir: storageOf(c), dbPoolMax: Math.min(config.dbPoolMax || 10, 3),
          openAccess: false, externalAuth: true, accounts: true, tenants: [], copyMainTo: [], seedDemo: [], swapMainWith: ''};
        const app = await createApp(cfg, {log});
        e.app = app;
        if (config.runWorkerInProcess) {
          if (env.RECOVER_RUNNING_JOBS_ON_START === 'true') await app.pool.query(`UPDATE jobs SET status='queued', locked_by=NULL, run_at=now() WHERE status='running'`);
          app.worker.start();
          e.stopScheduler = startScheduler(app.pool, {fxUrl: cfg.fxUrl || ''});
        }
        // The list of companies shows the name kept in the company's own settings.
        const n = (await app.pool.query('SELECT name FROM company_settings WHERE id=1')).rows[0]?.name;
        if (n && n !== c.name && c.legacy_env) await pool.query('UPDATE companies SET name=$2 WHERE id=$1', [c.id, n]);
        return e;
      })().catch((err) => { apps.delete(key); throw err; });
      apps.set(key, e);
    }
    e.lastUsed = Date.now();
    return e.promise;
  }
  async function closeEntry(key) {
    const e = apps.get(key);
    if (!e) return;
    apps.delete(key);
    try { e.stopScheduler?.(); await e.app?.close(); } catch (err) { log.warn?.(`[paskyros] įmonės programa neuždaryta: ${err.message}`); }
  }
  // Companies not opened for a while are stopped (their database connections and workers freed), unless they have work queued.
  const IDLE_MS = Math.max(Number(env.ACCOUNT_IDLE_MINUTES || 20), 1) * 60000;
  const sweeper = setInterval(async () => {
    for (const [key, e] of apps) {
      if (!e.app || Date.now() - e.lastUsed < IDLE_MS) continue;
      try { if ((await e.app.pool.query(`SELECT 1 FROM jobs WHERE status IN ('queued','running') LIMIT 1`)).rowCount) continue; } catch { /* closed below */ }
      await closeEntry(key);
    }
    await pool.query(`DELETE FROM login_codes WHERE created_at < now() - interval '2 days'`).catch(() => {});
    await pool.query('DELETE FROM account_sessions WHERE expires_at < now()').catch(() => {});
  }, 5 * 60000);
  sweeper.unref?.();

  // ---------------------------------------------------------------- environments that existed before accounts
  const legacy = new Map((config.accountEnvironments || []).map((x) => [x.name, x.emails]));
  if (demoEnv && !legacy.has(demoEnv)) legacy.set(demoEnv, []);
  for (const [name, emails] of legacy) {
    if (name !== 'main' && !(config.tenants || []).includes(name)) { log.warn?.(`[paskyros] ACCOUNT_ENVIRONMENTS: aplinkos „${name}“ nėra (TENANTS).`); continue; }
    try {
      if (name === demoEnv) await ensureDatabase(mainUrl, tenantDatabaseUrl(mainUrl, name, env));
      let c = (await pool.query('SELECT * FROM companies WHERE legacy_env=$1', [name])).rows[0];
      if (!c) {
        // Its name comes from the environment's own company settings.
        let label = name === 'main' ? 'Pagrindinė įmonė' : name.charAt(0).toUpperCase() + name.slice(1);
        const cl = new pg.Client({connectionString: name === 'main' ? mainUrl : tenantDatabaseUrl(mainUrl, name, env)});
        try { await cl.connect(); label = (await cl.query('SELECT name FROM company_settings WHERE id=1')).rows[0]?.name || label; } catch { /* not created yet */ } finally { await cl.end().catch(() => {}); }
        c = await tx(pool, async (db) => (await db.query('INSERT INTO companies(slug, name, legacy_env) VALUES ($1,$2,$3) RETURNING *', [await freeSlug(db, name === demoEnv ? 'demo' : name === 'main' ? label : name), label, name])).rows[0]);
        log.info?.(`[paskyros] aplinka „${name}“ → įmonė /c/${c.slug}/ („${label}“)`);
      }
      for (const email of name === demoEnv ? [] : emails) {   // the demo company has no members: it is everyone's
        const u = (await pool.query(`INSERT INTO account_users(email) VALUES ($1) ON CONFLICT (email) DO UPDATE SET email=EXCLUDED.email RETURNING id`, [email])).rows[0];
        await pool.query(`INSERT INTO memberships(company_id, user_id, role) VALUES ($1,$2,'admin') ON CONFLICT (company_id, user_id) DO NOTHING`, [c.id, u.id]);
      }
    } catch (e) { log.error?.(`[paskyros] aplinkos „${name}“ priskirti nepavyko: ${e.message}`); }
  }
  // Companies opened lately are started again after a restart, so their queued work (document reading) goes on.
  const warm = (async () => {
    for (const c of (await pool.query(`SELECT * FROM companies WHERE archived_at IS NULL AND last_opened_at > now() - interval '2 days' ORDER BY last_opened_at DESC LIMIT 10`)).rows) {
      try { await appFor(c); } catch (e) { log.warn?.(`[paskyros] /c/${c.slug}/ nepaleista: ${e.message}`); }
    }
  })();

  // ---------------------------------------------------------------- portal API
  const router = createRouter();
  const ipOf = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '';
  const originOf = (req) => publicOrigin(config, req);

  router.post('/api/account/code', async ({req}) => requestCode((await readJson(req)).email, ipOf(req)), {public: true});
  router.post('/api/account/verify', async ({req, res}) => {
    const b = await readJson(req);
    const r = await verifyCode(b.email, b.code, {name: b.name, userAgent: req.headers['user-agent']});
    res.setHeader('Set-Cookie', cookieHeader(r.token, config.accountSessionDays * 86400));
    return {user: r.user, csrf: r.csrf, isNew: r.isNew, companies: await companiesOf(r.user.id), demo: await demoInfo()};
  }, {public: true});
  router.get('/api/account/demo', async () => ({demo: await demoInfo()}), {public: true});
  router.get('/api/account/me', async ({user, sess, res, token}) => {
    if (sess.renew) res.setHeader('Set-Cookie', cookieHeader(token, config.accountSessionDays * 86400));
    return {user, csrf: sess.csrf, companies: await companiesOf(user.id), demo: await demoInfo(), limits: {companies: config.accountMaxCompanies}};
  });
  router.post('/api/account/logout', async ({res, sess}) => {
    await pool.query('DELETE FROM account_sessions WHERE token_hash=$1', [sess.tokenHash]);
    sessionCache.delete(sess.tokenHash);
    res.setHeader('Set-Cookie', cookieHeader('', 0));
    return {ok: true};
  });
  router.put('/api/account/profile', async ({req, user}) => {
    const name = s((await readJson(req)).name, 100);
    await pool.query('UPDATE account_users SET name=$2 WHERE id=$1', [user.id, name]);
    sessionCache.clear();
    for (const e of apps.values()) e.users.clear();
    return {...user, name};
  });
  router.post('/api/account/companies', async ({req, user}) => createCompany(user, (await readJson(req)).name));
  // The company that opens after signing in.
  router.put('/api/account/default', async ({req, user}) => {
    const id = String((await readJson(req)).companyId || '');
    if (!(await companiesOf(user.id)).some((c) => c.id === id)) throw new AppError(404, 'not_found', 'Įmonė nerasta.');
    await pool.query('UPDATE account_users SET default_company_id=$2 WHERE id=$1', [user.id, id]);
    return {ok: true, companies: await companiesOf(user.id)};
  });
  router.put('/api/account/companies/:id', async ({req, user, params}) => {
    const c = await adminOf(user, params.id);
    const name = s((await readJson(req)).name, 120);
    if (name.length < 2) throw new AppError(400, 'name', 'Įveskite įmonės pavadinimą.');
    await pool.query('UPDATE companies SET name=$2 WHERE id=$1', [c.id, name]);
    const e = await appFor(c);
    await e.app.pool.query('UPDATE company_settings SET name=$1 WHERE id=1', [name]);
    await audit(pool, user.id, 'company.rename', c.id, {name});
    return {ok: true, name};
  });
  // Hidden from every member's list; its database and data stay.
  router.delete('/api/account/companies/:id', async ({user, params}) => {
    const c = await adminOf(user, params.id);
    await pool.query('UPDATE companies SET archived_at=now() WHERE id=$1', [c.id]);
    await closeEntry(String(c.id));
    await audit(pool, user.id, 'company.archive', c.id, {name: c.name});
    return {ok: true};
  });
  router.get('/api/account/companies/:id/members', async ({user, params}) => {
    const c = await adminOf(user, params.id);
    const members = (await pool.query(`SELECT u.id, u.email, u.name, m.role, m.created_at, m.last_opened_at FROM memberships m JOIN account_users u ON u.id=m.user_id WHERE m.company_id=$1 ORDER BY m.created_at, u.id`, [c.id])).rows;
    const invited = (await pool.query('SELECT id, email, role, created_at FROM invitations WHERE company_id=$1 ORDER BY id', [c.id])).rows;
    return {company: {id: String(c.id), name: c.name, slug: c.slug}, members: members.map((m) => ({...m, id: String(m.id), self: String(m.id) === String(user.id)})), invitations: invited.map((i) => ({...i, id: String(i.id)}))};
  });
  router.post('/api/account/companies/:id/members', async ({req, user, params}) => {
    const c = await adminOf(user, params.id);
    const b = await readJson(req);
    const email = normEmail(b.email), role = ROLES.includes(b.role) ? b.role : 'accountant';
    if (!EMAIL_RE.test(email)) throw new AppError(400, 'email', 'Įveskite teisingą el. pašto adresą.');
    const known = (await pool.query('SELECT id FROM account_users WHERE email=$1 AND last_login_at IS NOT NULL', [email])).rows[0];
    if (known) {
      if ((await pool.query('SELECT 1 FROM memberships WHERE company_id=$1 AND user_id=$2', [c.id, known.id])).rowCount) throw new AppError(409, 'exists', 'Šis žmogus jau yra įmonės narys.');
      await pool.query('INSERT INTO memberships(company_id, user_id, role) VALUES ($1,$2,$3)', [c.id, known.id, role]);
    } else {
      await pool.query(`INSERT INTO invitations(company_id, email, role, invited_by) VALUES ($1,$2,$3,$4) ON CONFLICT (company_id, email) DO UPDATE SET role=EXCLUDED.role, invited_by=EXCLUDED.invited_by`, [c.id, email, role, user.id]);
    }
    await audit(pool, user.id, 'member.invite', c.id, {email, role, existing: !!known});
    let mailed = false;
    if (deliver) {
      try {
        await deliver({to: email, subject: `Apskaita: kvietimas į įmonę „${c.name}“`,
          text: `${user.name || user.email} pakvietė jus dirbti su įmone „${c.name}“ (teisės: ${ROLE_LT[role]}).\n\nPrisijunkite šiuo el. pašto adresu: ${originOf(req)}/\nPrisijungimui gausite 6 skaitmenų kodą į šį adresą – slaptažodžio nereikia.\n\nApskaita`});
        mailed = true;
      } catch (e) { log.warn?.(`[paskyros] kvietimo laiškas neišsiųstas (${email}): ${e.message}`); }
    }
    return {ok: true, added: !!known, invited: !known, mailed};
  });
  router.put('/api/account/companies/:id/members/:userId', async ({req, user, params}) => {
    const c = await adminOf(user, params.id);
    const role = (await readJson(req)).role;
    if (!ROLES.includes(role)) throw new AppError(400, 'role', 'Netinkamos teisės.');
    await tx(pool, async (db) => {
      const m = (await db.query('SELECT role FROM memberships WHERE company_id=$1 AND user_id=$2 FOR UPDATE', [c.id, params.userId])).rows[0];
      if (!m) throw new AppError(404, 'not_found', 'Narys nerastas.');
      if (m.role === 'admin' && role !== 'admin' && (await db.query(`SELECT count(*)::int AS n FROM memberships WHERE company_id=$1 AND role='admin'`, [c.id])).rows[0].n <= 1) throw new AppError(422, 'last_admin', 'Įmonėje turi likti bent vienas administratorius.');
      await db.query('UPDATE memberships SET role=$3 WHERE company_id=$1 AND user_id=$2', [c.id, params.userId, role]);
      await audit(db, user.id, 'member.role', c.id, {userId: params.userId, role});
    });
    flushCompany(c.id);
    return {ok: true};
  });
  router.delete('/api/account/companies/:id/members/:userId', async ({user, params}) => {
    const c = await adminOf(user, params.id);
    await tx(pool, async (db) => {
      const m = (await db.query('SELECT role FROM memberships WHERE company_id=$1 AND user_id=$2 FOR UPDATE', [c.id, params.userId])).rows[0];
      if (!m) throw new AppError(404, 'not_found', 'Narys nerastas.');
      if (m.role === 'admin' && (await db.query(`SELECT count(*)::int AS n FROM memberships WHERE company_id=$1 AND role='admin'`, [c.id])).rows[0].n <= 1) throw new AppError(422, 'last_admin', 'Įmonėje turi likti bent vienas administratorius.');
      await db.query('DELETE FROM memberships WHERE company_id=$1 AND user_id=$2', [c.id, params.userId]);
      await audit(db, user.id, 'member.remove', c.id, {userId: params.userId});
    });
    flushCompany(c.id);
    return {ok: true};
  });
  router.delete('/api/account/companies/:id/invitations/:invId', async ({user, params}) => {
    const c = await adminOf(user, params.id);
    await pool.query('DELETE FROM invitations WHERE id=$1 AND company_id=$2', [params.invId, c.id]);
    return {ok: true};
  });

  // ---------------------------------------------------------------- the connector for AI assistants (MCP)
  const oauth = createOAuth({pool, config, now, log, audit});
  const mcp = createMcp({pool, config, oauth, companiesOf, membership, appFor, createCompany, audit, log, now});
  // What the approval page shows, and the person's answer.
  router.get('/api/account/oauth/request', async ({user, url}) => {
    const r = await oauth.describeRequest(Object.fromEntries(url.searchParams));
    return {client: r.client.name, host: r.host, loopback: r.loopback, known: r.known, user, companies: (await companiesOf(user.id)).map((c) => ({name: c.name, role: c.role}))};
  });
  router.post('/api/account/oauth/approve', async ({req, user}) => {
    const b = await readJson(req);
    return oauth.approve(user, b.request && typeof b.request === 'object' ? b.request : {}, b.allow === true);
  });
  router.get('/api/account/connections', async ({req, user}) => ({url: `${originOf(req)}/mcp`, connections: await oauth.connections(user.id)}));
  router.delete('/api/account/connections/:id', async ({user, params}) => {
    if (!/^\d+$/.test(params.id)) throw new AppError(404, 'not_found', 'Jungtis nerasta.');
    return oauth.disconnect(user.id, params.id);
  });

  async function accountApi(req, res, url) {
    try {
      const m = router.match(req.method, url.pathname);
      if (!m) throw new AppError(404, 'not_found', 'Maršrutas nerastas.');
      const token = parseCookies(req.headers.cookie)[COOKIE] || '';
      const sess = await session(token);
      if (!m.route.opts.public) {
        if (!sess) throw new AppError(401, 'unauthenticated', 'Prisijunkite.');
        if (req.method !== 'GET') {
          if (!sameOrigin(req)) throw new AppError(403, 'csrf', 'Užklausa iš kitos svetainės atmesta.');
          if (req.headers['x-csrf-token'] !== sess.csrf) throw new AppError(403, 'csrf', 'Saugumo žetonas netinkamas. Atnaujinkite puslapį.');
        }
      } else if (req.method !== 'GET' && !sameOrigin(req)) throw new AppError(403, 'csrf', 'Užklausa iš kitos svetainės atmesta.');
      const result = await m.route.handler({req, res, url, params: m.params, user: sess?.user || null, sess, token});
      if (!res.writableEnded) send(res, 200, result ?? {ok: true});
    } catch (e0) {
      const e = translateDbError(e0);
      if (e instanceof AppError) return send(res, e.status, {error: e.message, code: e.code, ...(e.details?.wait ? {wait: e.details.wait} : {})});
      log.error?.(`[paskyros] ${req.method} ${url.pathname} failed:`, e.stack || e.message);
      send(res, 500, {error: 'Serverio klaida. Bandykite dar kartą.', code: 'internal'});
    }
  }

  // ---------------------------------------------------------------- request routing
  const publicDir = path.join(ROOT, 'public');
  async function portalPage(res, file = 'portal.html') {
    const buf = await fs.readFile(path.join(publicDir, file));
    res.writeHead(200, {...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache'});
    res.end(buf);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    try {
      if (p === '/api/health') { await pool.query('SELECT 1'); return send(res, 200, {ok: true}); }
      if (p.startsWith('/api/account/')) return await accountApi(req, res, url);
      if (await oauth.handle(req, res, url)) return;
      if (p === '/mcp' || p === '/mcp/') return await mcp.handle(req, res);
      if (p.startsWith('/mcp/upload/')) return await mcp.upload(req, res, p.slice('/mcp/upload/'.length));
      if (p === '/oauth/authorize') return await portalPage(res, 'oauth.html');
      const m = /^\/c\/([a-z0-9][a-z0-9-]{1,40})(\/.*)?$/.exec(p);
      if (m) {
        const [, slug, rest] = m;
        if (!rest) { res.writeHead(301, {Location: `/c/${slug}/${url.search}`}); return res.end(); }
        delete req.accountUser;
        if (!rest.startsWith('/api/')) {
          // The page itself carries no data: it is the same for everyone and asks the API who is signed in.
          return await serveStatic(res, publicDir, rest, {basePath: `/c/${slug}`, accounts: true});
        }
        const cookies = parseCookies(req.headers.cookie);
        const demo = await demoCompany();
        let sess = null, c = null, who = null;
        if (demo && demo.slug === slug) {
          // The shared user; the CSRF token is tied to a cookie of this browser.
          let t = cookies[DEMO_COOKIE] || '';
          if (!/^[a-f0-9]{32}$/.test(t)) { t = crypto.randomBytes(16).toString('hex'); res.setHeader('Set-Cookie', `${DEMO_COOKIE}=${t}; HttpOnly; SameSite=Lax; Path=/c/${slug}/; Max-Age=${30 * 86400}${config.secureCookies ? '; Secure' : ''}`); }
          c = demo; who = {...DEMO_USER, csrf: sha(`${secret}|demo|${t}`).slice(0, 40)};
        } else {
          sess = await session(cookies[COOKIE] || '');
          if (!sess) return send(res, 401, {error: 'Prisijunkite.', code: 'unauthenticated'});
          c = await membership(sess.user.id, slug);
          if (!c) return send(res, 404, {error: 'Įmonė nerasta arba neturite prieigos.', code: 'no_company'});
          who = {email: sess.user.email, name: sess.user.name, role: c.role, csrf: sess.csrf};
        }
        let entry;
        try { entry = await appFor(c); } catch (e) { log.error?.(`[paskyros] /c/${slug}/ nepaleista: ${e.message}`); return send(res, 503, {error: 'Įmonės duomenų bazė šiuo metu nepasiekiama. Pabandykite po minutės.', code: 'unavailable'}); }
        if (rest === '/api/me' && sess) pool.query('UPDATE memberships SET last_opened_at=now() WHERE company_id=$1 AND user_id=$2', [c.id, sess.user.id]).then(() => pool.query('UPDATE companies SET last_opened_at=now() WHERE id=$1', [c.id])).catch(() => {});
        req.accountUser = who;
        req.accountUsers = entry.users;
        req.url = rest + url.search;
        // The company's own name follows what is typed into its settings.
        if (sess && req.method === 'PUT' && rest === '/api/settings/company') res.on('finish', () => { if (res.statusCode === 200) entry.app.pool.query('SELECT name FROM company_settings WHERE id=1').then((r) => r.rows[0]?.name && pool.query('UPDATE companies SET name=$2 WHERE id=$1', [c.id, r.rows[0].name])).catch(() => {}); });
        return await entry.app.handle(req, res);
      }
      // Old addresses of the test environments lead to their companies.
      const old = /^\/([a-z][a-z0-9-]{1,30})(\/.*)?$/.exec(p);
      if (old && (config.tenants || []).includes(old[1])) {
        const c = (await pool.query('SELECT slug FROM companies WHERE legacy_env=$1 AND archived_at IS NULL', [old[1]])).rows[0];
        res.writeHead(302, {Location: c ? `/c/${c.slug}/` : '/'}); return res.end();
      }
      if (p.startsWith('/api/')) return send(res, 404, {error: 'Maršrutas nerastas.', code: 'not_found'});
      if (p === '/' || !path.extname(p)) return await portalPage(res);
      return await serveStatic(res, publicDir, p, {});
    } catch (e) {
      log.error?.(`[paskyros] ${req.method} ${p} failed:`, e.stack || e.message);
      if (!res.headersSent) send(res, 500, {error: 'Serverio klaida. Bandykite dar kartą.', code: 'internal'});
    }
  }

  return {handle, pool, apps, stopCompany: closeEntry, sentCodes, warm, requestCode, verifyCode, createCompany, companiesOf,
    all: () => [...apps.values()].filter((e) => e.app).map((e) => e.app),
    async close() { clearInterval(sweeper); await warm.catch(() => {}); for (const key of [...apps.keys()]) { await apps.get(key)?.promise?.catch(() => {}); await closeEntry(key); } await pool.end(); }};
}
