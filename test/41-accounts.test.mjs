// Accounts above the companies: registration and sign-in by a 6-digit code sent by e-mail, a long-lived session,
// several companies per person (each with its own database), invitations and roles, and the environments that
// existed before accounts.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {loadConfig} from '../src/config.mjs';
import {createPool, migrate} from '../src/db.mjs';
import {createAccounts, slugify} from '../src/accounts/accounts.mjs';
import {TEST_DB} from './helpers.mjs';

const quiet = {info() {}, warn() {}, error: (...a) => console.error(...a)};
const mainDb = new URL(TEST_DB).pathname.slice(1);
async function dropCompanyDbs() {
  const c = new pg.Client({connectionString: TEST_DB}); await c.connect();
  try {
    const rows = (await c.query(`SELECT datname FROM pg_database WHERE datname ~ $1`, [`^${mainDb}_(accounts|demo|c[0-9]+)$`])).rows;
    for (const r of rows) await c.query(`DROP DATABASE IF EXISTS "${r.datname}" WITH (FORCE)`);
  } finally { await c.end(); }
}

let acc, server, base, storageDir, clock, mails;
const now = () => new Date(clock);
const tick = (seconds) => { clock += seconds * 1000; };

/** A browser: keeps the cookie and the CSRF token. */
function client() {
  let cookie = '', csrf = '';
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {method, redirect: 'manual', headers: {...(cookie && {cookie}), ...(csrf && {'x-csrf-token': csrf}), ...(body && {'content-type': 'application/json'})}, body: body ? JSON.stringify(body) : undefined});
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return {status: res.status, body: json, headers: res.headers, setCookie: sc};
  };
  const c = {
    get: (u) => call('GET', u), post: (u, b) => call('POST', u, b || {}), put: (u, b) => call('PUT', u, b), del: (u) => call('DELETE', u),
    async signIn(email, name) {
      tick(61);
      const r = await call('POST', '/api/account/code', {email});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const code = acc.sentCodes.filter((x) => x.email === email.toLowerCase()).at(-1).code;
      const v = await call('POST', '/api/account/verify', {email, code, name});
      assert.equal(v.status, 200, JSON.stringify(v.body));
      csrf = v.body.csrf;
      return v;
    },
    cookie: () => cookie, drop() { cookie = ''; csrf = ''; },
  };
  return c;
}

before(async () => {
  const admin = createPool(TEST_DB); await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'); await migrate(admin);
  await admin.query(`UPDATE company_settings SET name='UAB Senoji įmonė' WHERE id=1`); await admin.end();
  await dropCompanyDbs();
  storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apskaita-acc-'));
  clock = Date.parse('2026-12-01T08:00:00Z'); mails = [];
  const config = {...loadConfig({NODE_ENV: 'test', DATABASE_URL: TEST_DB, STORAGE_DIR: storageDir, STORAGE_BACKEND: 'postgres', ACCOUNTS: 'true', TENANTS: 'demo', ACCOUNT_DEMO: 'demo', ACCOUNT_ENVIRONMENTS: 'main=Savininkas@Test.lt', ACCOUNT_MAX_COMPANIES: '3'}), fxUrl: '', accountsKeepCodes: true};
  acc = await createAccounts(config, {log: quiet, env: {}, now, mailer: async (m) => { mails.push(m); }});
  server = http.createServer(acc.handle); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await acc?.close(); await dropCompanyDbs(); await fs.rm(storageDir, {recursive: true, force: true}); });

test('slugs for company addresses', () => {
  assert.equal(slugify('UAB „Ąžuolo dirbtuvės“'), 'azuolo-dirbtuves');
  assert.equal(slugify('VšĮ Vytneris'), 'vytneris');
  assert.equal(slugify('!!'), 'imone');
});

test('registration and sign-in: a 6-digit code by e-mail, wrong codes counted, one use, limits', async () => {
  const c = client();
  assert.equal((await c.get('/api/account/me')).status, 401);
  assert.equal((await c.post('/api/account/code', {email: 'ne-pastas'})).status, 400);
  const r = await c.post('/api/account/code', {email: 'Jonas@Test.lt'});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.minutes, r.body.resendIn], [10, 60]);
  assert.equal(r.body.code, undefined, 'the code is never in the answer');
  const mail = mails.at(-1);
  assert.equal(mail.to, 'jonas@test.lt');
  const code = /kodas: (\d{6})\n/.exec(mail.text)[1];
  assert.match(mail.subject, new RegExp(`prisijungimo kodas ${code}$`));
  // The database holds only a hash.
  const stored = (await acc.pool.query(`SELECT code_hash FROM login_codes WHERE email='jonas@test.lt'`)).rows[0].code_hash;
  assert.ok(!stored.includes(code) && stored.length === 64);
  // Asking again at once is refused.
  const again = await c.post('/api/account/code', {email: 'jonas@test.lt'});
  assert.equal(again.status, 429); assert.equal(again.body.code, 'too_soon');
  // Wrong codes: counted, the fifth spends the code.
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 1; i <= 4; i++) { const w = await c.post('/api/account/verify', {email: 'jonas@test.lt', code: wrong}); assert.equal(w.status, 401); assert.match(w.body.error, new RegExp(`Liko bandymų: ${5 - i}`)); }
  assert.match((await c.post('/api/account/verify', {email: 'jonas@test.lt', code: wrong})).body.error, /Per daug neteisingų/);
  assert.equal((await c.post('/api/account/verify', {email: 'jonas@test.lt', code})).status, 401, 'the right code no longer works after five wrong ones');
  // A new code: works once, registers the person and starts a session.
  const v = await c.signIn('jonas@test.lt', 'Jonas Jonaitis');
  assert.equal(v.body.isNew, true); assert.deepEqual(v.body.companies, []);
  assert.deepEqual(v.body.user.email, 'jonas@test.lt');
  const usedCode = acc.sentCodes.at(-1).code;
  assert.equal((await client().post('/api/account/verify', {email: 'jonas@test.lt', code: usedCode})).status, 401, 'a code is used once');
  // An expired code.
  const d = client();
  tick(61); await d.post('/api/account/code', {email: 'velai@test.lt'});
  const late = acc.sentCodes.at(-1).code;
  tick(11 * 60);
  assert.equal((await d.post('/api/account/verify', {email: 'velai@test.lt', code: late})).body.code, 'code_expired');
  // Hourly limit per address.
  const e = client();
  let last;
  for (let i = 0; i < 7; i++) { tick(61); last = await e.post('/api/account/code', {email: 'daug@test.lt'}); }
  assert.equal(last.status, 429); assert.equal(last.body.code, 'too_many');
});

test('staying signed in: a 365-day cookie, renewed while in use; sign-out ends it', async () => {
  const c = client();
  const v = await c.signIn('ilgai@test.lt');
  assert.match(v.setCookie, /^acc=[a-f0-9]{64}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=31536000/);
  tick(300 * 86400);
  const me = await c.get('/api/account/me');
  assert.equal(me.status, 200); assert.match(me.setCookie || '', /Max-Age=31536000/, 'renewed');
  tick(300 * 86400);
  assert.equal((await c.get('/api/account/me')).status, 200, 'still signed in 600 days after the code, because it was used meanwhile');
  tick(366 * 86400);
  assert.equal((await c.get('/api/account/me')).status, 401, 'unused for more than 365 days');
  const d = client(); await d.signIn('ilgai@test.lt');
  const cookie = d.cookie();
  assert.equal((await d.post('/api/account/logout')).status, 200);
  tick(6);
  const res = await fetch(base + '/api/account/me', {headers: {cookie}});
  assert.equal(res.status, 401, 'the old cookie no longer opens the account');
  // Changing requests need the CSRF token.
  const f = client(); await f.signIn('ilgai@test.lt');
  assert.equal((await fetch(base + '/api/account/companies', {method: 'POST', headers: {cookie: f.cookie(), 'content-type': 'application/json'}, body: '{"name":"Be žetono"}'})).status, 403);
});

let jonas, ona, firstCo, secondCo;
test('several companies per person: each with its own database and data; others cannot see them', async () => {
  jonas = client(); await jonas.signIn('jonas@test.lt');
  const a = await jonas.post('/api/account/companies', {name: 'UAB Pirmoji'});
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const b = await jonas.post('/api/account/companies', {name: 'MB Antroji įmonė'});
  assert.equal(b.status, 200, JSON.stringify(b.body));
  firstCo = a.body; secondCo = b.body;
  assert.deepEqual([firstCo.slug, secondCo.slug, firstCo.role], ['pirmoji', 'antroji-imone', 'admin']);
  assert.equal((await jonas.post('/api/account/companies', {name: 'X'})).status, 400);
  // The same person in both, as administrator; the company's name is in its own settings.
  const me1 = await jonas.get(`/c/${firstCo.slug}/api/me`);
  assert.equal(me1.status, 200, JSON.stringify(me1.body));
  assert.deepEqual([me1.body.user.email, me1.body.user.role, me1.body.company.name], ['jonas@test.lt', 'admin', 'UAB Pirmoji']);
  assert.equal((await jonas.get(`/c/${secondCo.slug}/api/me`)).body.company.name, 'MB Antroji įmonė');
  // Data entered in one company is not in the other.
  const p = await jonas.post(`/c/${firstCo.slug}/api/products`, {sku: 'A-1', name: 'Tik pirmojoje', kind: 'goods'});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal((await jonas.get(`/c/${firstCo.slug}/api/products`)).body.items.length, 1);
  assert.equal((await jonas.get(`/c/${secondCo.slug}/api/products`)).body.items.length, 0);
  // The list, most recently opened first.
  const list = (await jonas.get('/api/account/me')).body.companies;
  assert.deepEqual(list.map((x) => x.slug).sort(), ['antroji-imone', 'pirmoji']);
  // The limit per person (3 here).
  assert.equal((await jonas.post('/api/account/companies', {name: 'UAB Trečioji'})).status, 200);
  const over = await jonas.post('/api/account/companies', {name: 'UAB Ketvirtoji'});
  assert.equal(over.status, 422); assert.equal(over.body.code, 'limit');
  // Someone else: sees none of them, cannot open them, and nobody gets in without signing in.
  ona = client(); await ona.signIn('ona@test.lt', 'Ona');
  assert.deepEqual((await ona.get('/api/account/me')).body.companies, []);
  assert.equal((await ona.get(`/c/${firstCo.slug}/api/me`)).status, 404);
  assert.equal((await ona.get(`/c/${firstCo.slug}/api/products`)).status, 404);
  assert.equal((await client().get(`/c/${firstCo.slug}/api/me`)).status, 401);
  assert.equal((await ona.get(`/api/account/companies/${firstCo.id}/members`)).status, 404);
  // Passwords and the old sign-in are switched off inside a company.
  assert.equal((await jonas.post(`/c/${firstCo.slug}/api/login`, {email: 'jonas@test.lt', password: 'x'})).status, 409);
  assert.equal((await jonas.post(`/c/${firstCo.slug}/api/users`, {email: 'kitas@test.lt', role: 'admin', password: 'slaptazodis-123'})).status, 409);
  // The page of a company is served to anyone (it holds no data) with its address and the accounts flag.
  const page = await client().get(`/c/${firstCo.slug}/`);
  assert.equal(page.status, 200);
  assert.match(page.body, new RegExp(`<meta name="app-base" content="/c/${firstCo.slug}">`)); assert.match(page.body, /<meta name="app-accounts" content="1">/);
  assert.equal((await client().get(`/c/${firstCo.slug}`)).status, 301);
  assert.match((await client().get('/')).body, /portal\.mjs/);
});

test('invitations and roles: an invited address becomes a member on signing in; the role holds inside the company', async () => {
  // Ona already has an account: added at once, as a read-only member.
  const add = await jonas.post(`/api/account/companies/${firstCo.id}/members`, {email: 'Ona@Test.lt', role: 'readonly'});
  assert.equal(add.status, 200, JSON.stringify(add.body)); assert.deepEqual([add.body.added, add.body.mailed], [true, true]);
  assert.match(mails.at(-1).subject, /kvietimas į įmonę „UAB Pirmoji“/); assert.match(mails.at(-1).text, /tik peržiūra/);
  assert.deepEqual((await ona.get('/api/account/me')).body.companies.map((x) => [x.slug, x.role]), [['pirmoji', 'readonly']]);
  assert.equal((await ona.get(`/c/${firstCo.slug}/api/products`)).body.items.length, 1);
  const denied = await ona.post(`/c/${firstCo.slug}/api/products`, {name: 'Negalima', kind: 'goods'});
  assert.equal(denied.status, 403, 'read-only inside the company');
  assert.equal((await ona.post(`/api/account/companies/${firstCo.id}/members`, {email: 'x@test.lt'})).status, 403, 'only an administrator invites');
  assert.equal((await ona.get(`/c/${secondCo.slug}/api/me`)).status, 404, 'a member of one company only');
  // Promoted to accountant: may write from the next request on.
  const members = (await jonas.get(`/api/account/companies/${firstCo.id}/members`)).body;
  const onaId = members.members.find((m) => m.email === 'ona@test.lt').id;
  assert.equal((await jonas.put(`/api/account/companies/${firstCo.id}/members/${onaId}`, {role: 'accountant'})).status, 200);
  tick(6);
  assert.equal((await ona.post(`/c/${firstCo.slug}/api/products`, {name: 'Jau galima', kind: 'goods'})).status, 200);
  // A new address: an invitation that waits; on the first sign-in the company is there.
  const inv = await jonas.post(`/api/account/companies/${firstCo.id}/members`, {email: 'buhaltere@test.lt', role: 'accountant'});
  assert.deepEqual([inv.body.added, inv.body.invited], [false, true]);
  assert.deepEqual((await jonas.get(`/api/account/companies/${firstCo.id}/members`)).body.invitations.map((i) => [i.email, i.role]), [['buhaltere@test.lt', 'accountant']]);
  const b = client(); const v = await b.signIn('buhaltere@test.lt');
  assert.deepEqual(v.body.companies.map((x) => [x.slug, x.role]), [['pirmoji', 'accountant']]);
  assert.equal((await jonas.get(`/api/account/companies/${firstCo.id}/members`)).body.invitations.length, 0);
  // Removed: the company is gone from her list and closed to her.
  const bid = (await jonas.get(`/api/account/companies/${firstCo.id}/members`)).body.members.find((m) => m.email === 'buhaltere@test.lt').id;
  assert.equal((await jonas.del(`/api/account/companies/${firstCo.id}/members/${bid}`)).status, 200);
  assert.equal((await b.get(`/c/${firstCo.slug}/api/me`)).status, 404);
  // The last administrator cannot be removed or demoted.
  const jid = members.members.find((m) => m.self).id;
  assert.equal((await jonas.del(`/api/account/companies/${firstCo.id}/members/${jid}`)).status, 422);
  assert.equal((await jonas.put(`/api/account/companies/${firstCo.id}/members/${jid}`, {role: 'readonly'})).status, 422);
});

test('renaming follows both ways; an archived company leaves the lists', async () => {
  assert.equal((await jonas.put(`/api/account/companies/${secondCo.id}`, {name: 'MB Antroji (nauja)'})).status, 200);
  assert.equal((await jonas.get(`/c/${secondCo.slug}/api/me`)).body.company.name, 'MB Antroji (nauja)');
  const cur = (await jonas.get(`/c/${secondCo.slug}/api/settings/company`)).body;
  assert.equal((await jonas.put(`/c/${secondCo.slug}/api/settings/company`, {...cur, name: 'MB Antroji iš nustatymų'})).status, 200);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await jonas.get('/api/account/me')).body.companies.find((x) => x.slug === secondCo.slug).name, 'MB Antroji iš nustatymų');
  assert.equal((await jonas.del(`/api/account/companies/${secondCo.id}`)).status, 200);
  assert.equal((await jonas.get('/api/account/me')).body.companies.some((x) => x.slug === secondCo.slug), false);
  assert.equal((await jonas.get(`/c/${secondCo.slug}/api/me`)).status, 404);
});

test('the default company opens after signing in: the first one until the person chooses another; only their own', async () => {
  const p = client(); await p.signIn('numatytoji@test.lt');
  const a = (await p.post('/api/account/companies', {name: 'UAB Zeta'})).body;
  const b = (await p.post('/api/account/companies', {name: 'UAB Alfa'})).body;
  const list = async () => (await p.get('/api/account/me')).body.companies.map((x) => [x.name, x.isDefault]);
  assert.deepEqual(await list(), [['UAB Zeta', true], ['UAB Alfa', false]], 'the default first, the rest by name');
  assert.equal((await p.put('/api/account/default', {companyId: b.id})).status, 200);
  assert.deepEqual(await list(), [['UAB Alfa', true], ['UAB Zeta', false]]);
  const again = client(); const v = await again.signIn('numatytoji@test.lt');
  assert.equal(v.body.companies.find((x) => x.isDefault).name, 'UAB Alfa', 'kept across sign-ins');
  const foreign = (await jonas.get('/api/account/me')).body.companies[0];
  assert.equal((await p.put('/api/account/default', {companyId: foreign.id})).status, 404);
  assert.equal((await p.del(`/api/account/companies/${b.id}`)).status, 200);
  assert.deepEqual(await list(), [['UAB Zeta', true]], 'an archived default falls back');
});

test('the demo company: open to everyone without signing in, as one shared user; signed-in people reach it too', async () => {
  const guest = client();
  const info = (await guest.get('/api/account/demo')).body.demo;
  assert.equal(info.url, '/c/demo/');
  const me = await guest.get('/c/demo/api/me');
  assert.equal(me.status, 200); assert.equal(me.body.user.email, 'demo@apskaita.local'); assert.equal(me.body.user.role, 'accountant');
  // Entering data needs the token given to this browser; another site cannot post on its behalf.
  assert.equal((await guest.post('/c/demo/api/products', {name: 'Be žetono', kind: 'goods'})).status, 403);
  const withToken = async (c, token, body) => fetch(`${base}/c/demo/api/products`, {method: 'POST', headers: {cookie: c.cookie(), 'content-type': 'application/json', 'x-csrf-token': token}, body: JSON.stringify(body)});
  assert.equal((await withToken(guest, me.body.csrf, {name: 'Svečio prekė', kind: 'goods'})).status, 200);
  // Someone else – a second visitor – sees the same data.
  const other = client(); await other.get('/c/demo/api/me');
  assert.equal((await other.get('/c/demo/api/products')).body.items.some((x) => x.name === 'Svečio prekė'), true);
  // The shared user manages neither the company's settings nor its users.
  const s = await other.get('/c/demo/api/me');
  assert.equal((await fetch(`${base}/c/demo/api/users`, {method: 'POST', headers: {cookie: other.cookie(), 'content-type': 'application/json', 'x-csrf-token': s.body.csrf}, body: '{}'})).status, 409);
  // A signed-in person is offered the demo, but it is not one of their companies; their own stay closed to guests.
  const mine = (await jonas.get('/api/account/me')).body;
  assert.equal(mine.demo.url, '/c/demo/'); assert.equal(mine.companies.some((x) => x.slug === 'demo'), false);
  assert.equal((await guest.get(`${mine.companies[0].url}api/me`)).status, 401);
});

test('an environment that existed before accounts belongs to the addresses named in ACCOUNT_ENVIRONMENTS', async () => {
  const owner = client(); const v = await owner.signIn('savininkas@test.lt');
  assert.equal(v.body.isNew, false, 'the address was prepared at start-up');
  assert.deepEqual(v.body.companies.map((x) => [x.name, x.role]), [['UAB Senoji įmonė', 'admin']]);
  const me = await owner.get(`${v.body.companies[0].url}api/me`);
  assert.equal(me.status, 200); assert.equal(me.body.company.name, 'UAB Senoji įmonė');
  assert.equal((await jonas.get(`${v.body.companies[0].url}api/me`)).status, 404);
});

test('the container image holds every folder the program reads at run time', async () => {
  const docker = await fs.readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
  const copied = new Set([...docker.matchAll(/^COPY\s+(\S+)\s+\.\/\S+\s*$/gm)].map((m) => m[1]));
  const used = new Set();
  const walk = async (dir) => { for (const e of await fs.readdir(dir, {withFileTypes: true})) { const p = path.join(dir, e.name); if (e.isDirectory()) await walk(p); else if (p.endsWith('.mjs')) for (const m of (await fs.readFile(p, 'utf8')).matchAll(/path\.join\(ROOT, '([a-z-]+)'/g)) used.add(m[1]); } };
  await walk(new URL('../src', import.meta.url).pathname);
  assert.ok(used.has('migrations-accounts'));
  for (const dir of used) if (dir !== 'var') assert.ok(copied.has(dir), `Dockerfile does not copy "${dir}"`);
});
