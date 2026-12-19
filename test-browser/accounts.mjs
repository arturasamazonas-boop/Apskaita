// Browser test (Chromium via Playwright) of accounts: registration and sign-in with a 6-digit e-mail code, staying
// signed in, a first and a second company, moving between companies from the top bar, inviting a member, sign-out.
// Run: node test-browser/accounts.mjs [screenshot dir]
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {chromium} from 'playwright';
import {loadConfig, ROOT} from '../src/config.mjs';
import {createPool} from '../src/db.mjs';
import {createAccounts} from '../src/accounts/accounts.mjs';
import {TEST_DB} from '../test/helpers.mjs';

const shots = process.argv[2] || process.env.SCREENSHOT_DIR || path.join(ROOT, 'var', 'screenshots');
await fs.mkdir(shots, {recursive: true});
const mainDb = new URL(TEST_DB).pathname.slice(1);
const dropDbs = async () => { const c = new pg.Client({connectionString: TEST_DB}); await c.connect(); try { for (const r of (await c.query(`SELECT datname FROM pg_database WHERE datname ~ $1`, [`^${mainDb}_(accounts|demo|c[0-9]+)$`])).rows) await c.query(`DROP DATABASE IF EXISTS "${r.datname}" WITH (FORCE)`); } finally { await c.end(); } };
{ const a = createPool(TEST_DB); await a.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'); await a.end(); }
await dropDbs();
const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apskaita-accb-'));
const mails = [];
const config = {...loadConfig({NODE_ENV: 'test', DATABASE_URL: TEST_DB, STORAGE_DIR: storageDir, STORAGE_BACKEND: 'postgres', ACCOUNTS: 'true', TENANTS: 'demo', ACCOUNT_DEMO: 'demo'}), fxUrl: '', accountsKeepCodes: true};
const acc = await createAccounts(config, {log: {info() {}, warn() {}, error: console.error}, env: {}, mailer: async (m) => { mails.push(m); }});
const server = http.createServer(acc.handle); await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch(process.env.PW_CHROMIUM ? {executablePath: process.env.PW_CHROMIUM} : {});
const errors = [], results = [];
const step = async (name, fn) => { const t0 = Date.now(); await fn(); results.push(`✓ ${name} (${Date.now() - t0} ms)`); };
const codeFor = (email) => acc.sentCodes.filter((x) => x.email === email).at(-1).code;
// The first-run wizard of a new company is not what is tested here.
const skipWizard = async () => { for (const e of acc.apps.values()) await (await e.promise).app.pool.query('UPDATE company_settings SET onboarding_done=true WHERE id=1'); };
try {
  const ctx = await browser.newContext({viewport: {width: 1400, height: 900}, locale: 'lt-LT'});
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  await step('registration: e-mail, 6-digit code from the letter, signed in', async () => {
    await page.goto(base + '/');
    await page.getByRole('heading', {name: 'Apskaita'}).waitFor();
    await page.screenshot({path: path.join(shots, '40-prisijungimas.png')});
    await page.getByLabel('El. paštas').fill('arturas@test.lt');
    await page.getByRole('button', {name: 'Gauti kodą'}).click();
    await page.getByRole('heading', {name: 'Įveskite kodą'}).waitFor();
    assert.match(mails.at(-1).subject, /prisijungimo kodas \d{6}$/);
    await page.screenshot({path: path.join(shots, '41-kodas.png')});
    // A wrong code first: the message says how many attempts are left.
    const code = codeFor('arturas@test.lt');
    await page.getByLabel('6 skaitmenų kodas').fill(code === '123456' ? '654321' : '123456');
    await page.getByText('Liko bandymų: 4').waitFor();
    await page.getByLabel('6 skaitmenų kodas').fill(code);   // entering the sixth digit signs in
    await page.getByRole('heading', {name: 'Jūsų įmonės'}).waitFor();
    await page.getByText('Sveiki prisijungę!').waitFor();
    await page.getByLabel('Jūsų vardas').fill('Artūras');
    await page.getByRole('button', {name: 'Išsaugoti'}).click();
    await page.getByText('Artūras · arturas@test.lt').waitFor();
  });

  await step('first company: created and opened; a second one from the top bar', async () => {
    await page.getByLabel('Naujos įmonės pavadinimas').fill('UAB Pirmoji');
    await page.getByRole('button', {name: 'Sukurti ir atidaryti'}).click();
    await page.waitForURL(/\/c\/pirmoji\//);
    await skipWizard(); await page.reload();
    await page.getByRole('heading', {name: 'Apžvalga'}).waitFor();
    await page.getByLabel('Įmonė', {exact: true}).selectOption({label: 'Tvarkyti įmones…'});
    await page.waitForURL(/\/#imones$/);
    await page.getByRole('button', {name: '+ Nauja įmonė'}).click();
    await page.getByLabel('Naujos įmonės pavadinimas').fill('MB Antroji');
    await page.getByRole('button', {name: 'Sukurti ir atidaryti'}).click();
    await page.waitForURL(/\/c\/antroji\//);
    await skipWizard(); await page.reload();
    await page.getByRole('heading', {name: 'Apžvalga'}).waitFor();
  });

  await step('moving between companies: one click in the top bar, on the same section; data stay apart', async () => {
    await page.goto(`${base}/c/antroji/#/pardavimai`);
    const sw = page.getByLabel('Įmonė', {exact: true});
    await sw.locator('option', {hasText: 'UAB Pirmoji'}).waitFor({state: 'attached'});
    assert.equal(await sw.evaluate((el) => el.selectedOptions[0].textContent), 'MB Antroji');
    // A product in the second company only.
    const csrf = await page.evaluate(async () => (await (await fetch('/api/account/me')).json()).csrf);
    const made = await page.evaluate(async (t) => (await fetch('/c/antroji/api/products', {method: 'POST', headers: {'content-type': 'application/json', 'x-csrf-token': t}, body: JSON.stringify({name: 'Antrosios prekė', kind: 'goods'})})).status, csrf);
    assert.equal(made, 200);
    await page.screenshot({path: path.join(shots, '42-imoniu-perjungimas.png')});
    await sw.selectOption({label: 'UAB Pirmoji'});
    await page.waitForURL(/\/c\/pirmoji\/#\/pardavimai$/);
    await page.getByRole('heading', {name: 'Pardavimai'}).waitFor();
    const count = async (slug) => page.evaluate(async (s) => (await (await fetch(`/c/${s}/api/products`)).json()).items.length, slug);
    assert.deepEqual([await count('pirmoji'), await count('antroji')], [0, 1]);
    await page.getByLabel('Įmonė', {exact: true}).locator('option', {hasText: 'MB Antroji'}).waitFor({state: 'attached'});
    await page.getByLabel('Įmonė', {exact: true}).selectOption({label: 'MB Antroji'});
    await page.waitForURL(/\/c\/antroji\/#\/pardavimai$/);
  });

  await step('staying signed in: the site opens the default company, which the person chooses; members are in the list', async () => {
    await page.goto(base + '/');
    await page.waitForURL(/\/c\/pirmoji\//);   // the first one until another is chosen
    await page.getByLabel('Įmonė', {exact: true}).locator('option', {hasText: 'Tvarkyti'}).waitFor({state: 'attached'});
    await page.getByLabel('Įmonė', {exact: true}).selectOption({label: 'Tvarkyti įmones…'});
    await page.getByRole('heading', {name: 'Jūsų įmonės'}).waitFor();
    assert.equal(await page.locator('.company-card').count(), 2);
    await page.locator('.company-card', {hasText: 'UAB Pirmoji'}).getByText('Numatytoji', {exact: true}).waitFor();
    await page.screenshot({path: path.join(shots, '43-imoniu-sarasas.png')});
    await page.locator('.company-card', {hasText: 'MB Antroji'}).getByRole('button', {name: 'Padaryti numatytąja'}).click();
    await page.locator('.company-card', {hasText: 'MB Antroji'}).getByText('Numatytoji', {exact: true}).waitFor();
    await page.goto(base + '/');
    await page.waitForURL(/\/c\/antroji\//);
    await page.goto(base + '/#imones');
    await page.getByRole('heading', {name: 'Jūsų įmonės'}).waitFor();
    await page.locator('.company-card', {hasText: 'UAB Pirmoji'}).getByRole('button', {name: 'Nariai ir nustatymai'}).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByText('tai jūs').waitFor();
    await dlg.getByLabel('El. paštas').fill('buhaltere@test.lt');
    await dlg.getByRole('button', {name: 'Pakviesti'}).click();
    await dlg.getByText('Pakviesti, dar neprisijungę').waitFor();
    assert.match(mails.at(-1).subject, /kvietimas į įmonę „UAB Pirmoji“/);
    await page.screenshot({path: path.join(shots, '44-nariai.png')});
    await dlg.getByRole('button', {name: 'Uždaryti'}).click();
  });

  await step('the invited person signs in with her own code and sees only that company, as an accountant', async () => {
    const other = await (await browser.newContext({locale: 'lt-LT'})).newPage();
    await other.goto(base + '/');
    await other.getByLabel('El. paštas').fill('buhaltere@test.lt');
    await other.getByRole('button', {name: 'Gauti kodą'}).click();
    await other.getByRole('heading', {name: 'Įveskite kodą'}).waitFor();
    await other.getByLabel('6 skaitmenų kodas').fill(codeFor('buhaltere@test.lt'));
    await other.waitForURL(/\/c\/pirmoji\//);   // straight into her only company
    await other.getByRole('heading', {name: 'Apžvalga'}).waitFor();
    await other.goto(base + '/#imones');
    await other.getByRole('heading', {name: 'Jūsų įmonės'}).waitFor();
    assert.equal(await other.locator('.company-card').count(), 1);
    await other.locator('.company-card').getByText('Buhalteris').waitFor();
    assert.equal(await other.locator('.company-card').getByRole('button', {name: 'Nariai ir nustatymai'}).count(), 0);
    await other.goto(`${base}/c/antroji/`);
    await other.waitForURL(/\/#imones$/);   // not her company: back to her list
  });

  await step('sign-out from inside a company leads to the sign-in page; the company no longer opens', async () => {
    await page.goto(`${base}/c/pirmoji/`);
    await page.getByRole('button', {name: 'Atsijungti'}).click();
    await page.getByRole('button', {name: 'Gauti kodą'}).waitFor();
    await page.goto(`${base}/c/pirmoji/#/pardavimai`);
    await page.waitForURL(/\/\?next=/);
    await page.getByRole('button', {name: 'Gauti kodą'}).waitFor();
    // Signing in again returns to the page that was asked for.
    await new Promise((r) => setTimeout(r, 100));
    await acc.pool.query(`UPDATE login_codes SET created_at = created_at - interval '2 minutes' WHERE email='arturas@test.lt'`);
    await page.getByLabel('El. paštas').fill('arturas@test.lt');
    await page.getByRole('button', {name: 'Gauti kodą'}).click();
    await page.getByRole('heading', {name: 'Įveskite kodą'}).waitFor();
    await page.getByLabel('6 skaitmenų kodas').fill(codeFor('arturas@test.lt'));
    await page.waitForURL(/\/c\/pirmoji\/#\/pardavimai$/);
    await page.getByRole('heading', {name: 'Pardavimai'}).waitFor();
  });

  await step('the demo company: from the top bar when signed in; from the sign-in page without signing in', async () => {
    const sw = page.getByLabel('Įmonė', {exact: true});
    await sw.locator('option', {hasText: 'Demonstracinė įmonė'}).waitFor({state: 'attached'});
    // Apart from the person's own companies: below the line, next to "Tvarkyti įmones…".
    assert.deepEqual(await sw.locator('option').allTextContents(), ['MB Antroji', 'UAB Pirmoji', '──────────', 'Demonstracinė įmonė', 'Tvarkyti įmones…']);
    await sw.selectOption({label: 'Demonstracinė įmonė'});
    await page.waitForURL(/\/c\/demo\/#\/pardavimai$/);
    await page.getByText('Demonstracija · bendri duomenys').waitFor();
    await page.getByRole('button', {name: 'Atsijungti'}).waitFor();   // still her own session
    await page.screenshot({path: path.join(shots, '45-demonstracija.png')});
    const guest = await (await browser.newContext({locale: 'lt-LT'})).newPage();
    guest.on('pageerror', (e) => errors.push(`guest: ${e.message}`));
    await guest.goto(base + '/');
    await guest.getByRole('link', {name: 'Atidaryti demonstracinę įmonę'}).click();
    await guest.waitForURL(/\/c\/demo\//);
    await guest.getByRole('heading', {name: 'Apžvalga'}).waitFor();
    await guest.getByRole('button', {name: 'Prisijungti'}).waitFor();
    assert.equal(await guest.getByLabel('Įmonė', {exact: true}).count(), 0, 'no list of companies for a visitor');
    await guest.screenshot({path: path.join(shots, '46-demonstracija-neprisijungus.png')});
    await guest.goto(base + '/');
    await guest.getByRole('link', {name: 'Atidaryti demonstracinę įmonę'}).waitFor();
    await guest.screenshot({path: path.join(shots, '47-prisijungimas-su-demo.png')});
  });

  await step('an AI assistant is connected: the address in the portal, sign-in on the way, the person approves and can end it', async () => {
    const crypto = await import('node:crypto');
    const reg = await (await fetch(`${base}/oauth/register`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback']})})).json();
    const verifier = crypto.randomBytes(40).toString('base64url');
    const q = new URLSearchParams({response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', state: 'abc', code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url')});
    // Someone who is not signed in is led through the sign-in and back to the same request.
    const ctx = await browser.newContext({locale: 'lt-LT'});
    const p2 = await ctx.newPage();
    p2.on('pageerror', (e) => errors.push(`oauth: ${e.message}`));
    let landed = '';
    await ctx.route('https://claude.ai/**', (route) => { landed = route.request().url(); return route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body: '<h1>Sugrizta</h1>'}); });
    await p2.goto(`${base}/oauth/authorize?${q}`);
    await p2.getByLabel('El. paštas').fill('arturas@test.lt');
    await acc.pool.query(`UPDATE login_codes SET created_at = created_at - interval '2 minutes' WHERE email='arturas@test.lt'`);
    await p2.getByRole('button', {name: 'Gauti kodą'}).click();
    await p2.getByRole('heading', {name: 'Įveskite kodą'}).waitFor();
    await p2.getByLabel('6 skaitmenų kodas').fill(codeFor('arturas@test.lt'));
    await p2.getByRole('heading', {name: 'Leisti „Claude“ dirbti su jūsų įmonėmis?'}).waitFor();
    await p2.getByText('claude.ai', {exact: true}).waitFor();
    await p2.screenshot({path: path.join(shots, '48-ai-jungties-patvirtinimas.png')});
    await p2.getByRole('button', {name: 'Leisti'}).click();
    await p2.getByRole('heading', {name: 'Sugrizta'}).waitFor();
    const back = new URL(landed);
    assert.equal(back.searchParams.get('state'), 'abc');
    const tok = await (await fetch(`${base}/oauth/token`, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({grant_type: 'authorization_code', code: back.searchParams.get('code'), redirect_uri: 'https://claude.ai/api/mcp/auth_callback', client_id: reg.client_id, code_verifier: verifier})})).json();
    const call = () => fetch(`${base}/mcp`, {method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${tok.access_token}`}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'list_companies', arguments: {}}})});
    const list = JSON.parse((await (await call()).json()).result.content[0].text);
    assert.deepEqual(list.companies.map((c) => c.name).sort(), ['MB Antroji', 'UAB Pirmoji']);
    // In the portal: the address to copy and the connection, which the person ends.
    await p2.goto(base + '/#imones');
    await p2.getByRole('button', {name: 'AI jungtis'}).click();
    assert.equal(await p2.getByLabel('Jungties adresas').inputValue(), `${base}/mcp`);
    await p2.getByRole('cell', {name: 'Claude', exact: true}).waitFor();
    await p2.screenshot({path: path.join(shots, '49-ai-jungtis.png')});
    await p2.getByRole('button', {name: 'Atjungti'}).click();
    await p2.getByText('Dar niekas neprijungta.').waitFor();
    assert.equal((await call()).status, 401);
    await ctx.close();
  });

  assert.deepEqual(errors, [], `browser errors:\n${errors.join('\n')}`);
  console.log(results.join('\n'));
  console.log(`Accounts browser test passed. Screenshots: ${shots}`);
} catch (e) {
  console.log(results.join('\n'));
  for (const c of browser.contexts()) await c.pages().at(-1)?.screenshot({path: path.join(shots, `zz-failure-${browser.contexts().indexOf(c)}.png`)}).catch(() => {});
  console.error('FAILED:', e.message, '\nerrors:', errors.join('\n'));
  process.exitCode = 1;
} finally { await browser.close(); server.close(); await acc.close(); await dropDbs(); await fs.rm(storageDir, {recursive: true, force: true}); }
