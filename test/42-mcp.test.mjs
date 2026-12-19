// The connector for AI assistants (MCP): OAuth sign-in with the person's own account, the tools, and filing a
// document into the right company.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {loadConfig} from '../src/config.mjs';
import {createPool, migrate} from '../src/db.mjs';
import {createAccounts} from '../src/accounts/accounts.mjs';
import {TEST_DB} from './helpers.mjs';

const quiet = {info() {}, warn() {}, error: (...a) => console.error(...a)};
const mainDb = new URL(TEST_DB).pathname.slice(1);
async function dropCompanyDbs() {
  const c = new pg.Client({connectionString: TEST_DB}); await c.connect();
  try { for (const r of (await c.query(`SELECT datname FROM pg_database WHERE datname ~ $1`, [`^${mainDb}_(accounts|demo|c[0-9]+)$`])).rows) await c.query(`DROP DATABASE IF EXISTS "${r.datname}" WITH (FORCE)`); } finally { await c.end(); }
}

let acc, server, base, storageDir, clock;
const now = () => new Date(clock);
const tick = (seconds) => { clock += seconds * 1000; };
const IBAN_A = 'LT307300010000000001', IBAN_B = 'LT547044000000000002', IBAN_NONE = 'LT343500010000000003';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

/** A browser of a signed-in person. */
function browser() {
  let cookie = '', csrf = '';
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {method, redirect: 'manual', headers: {...(cookie && {cookie}), ...(csrf && {'x-csrf-token': csrf}), ...(body && {'content-type': 'application/json'})}, body: body ? JSON.stringify(body) : undefined});
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return {status: res.status, body: json, headers: res.headers};
  };
  return {get: (u) => call('GET', u), post: (u, b) => call('POST', u, b || {}), put: (u, b) => call('PUT', u, b), del: (u) => call('DELETE', u),
    async signIn(email) {
      tick(61);
      assert.equal((await call('POST', '/api/account/code', {email})).status, 200);
      const v = await call('POST', '/api/account/verify', {email, code: acc.sentCodes.filter((x) => x.email === email).at(-1).code, name: email.split('@')[0]});
      assert.equal(v.status, 200, JSON.stringify(v.body)); csrf = v.body.csrf; return v;
    }};
}

const form = (o) => new URLSearchParams(o).toString();
const tokenCall = async (o) => { const r = await fetch(`${base}/oauth/token`, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'}, body: form(o)}); return {status: r.status, body: await r.json()}; };

/** The assistant's app: registers itself, sends the person to approve, exchanges the code. */
async function connect(person, {name = 'Claude', redirect = CALLBACK} = {}) {
  const reg = await fetch(`${base}/oauth/register`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: 'none'})});
  assert.equal(reg.status, 201);
  const client = await reg.json();
  const verifier = crypto.randomBytes(40).toString('base64url');
  const request = {response_type: 'code', client_id: client.client_id, redirect_uri: redirect, state: 'st-1', scope: 'apskaita', code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), resource: `${base}/mcp`};
  const shown = await person.get(`/api/account/oauth/request?${form(request)}`);
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  const ok = await person.post('/api/account/oauth/approve', {request, allow: true});
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const back = new URL(ok.body.redirect);
  assert.equal(back.origin + back.pathname, redirect); assert.equal(back.searchParams.get('state'), 'st-1');
  const code = back.searchParams.get('code');
  const t = await tokenCall({grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: client.client_id, code_verifier: verifier});
  assert.equal(t.status, 200, JSON.stringify(t.body));
  return {client, verifier, code, request, shown: shown.body, tokens: t.body};
}

let rpcId = 0;
async function rpc(token, method, params) {
  const res = await fetch(`${base}/mcp`, {method: 'POST', headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token && {authorization: `Bearer ${token}`})}, body: JSON.stringify({jsonrpc: '2.0', id: ++rpcId, method, params})});
  const text = await res.text(); let body; try { body = JSON.parse(text); } catch { body = text; }
  return {status: res.status, body, headers: res.headers};
}
/** A tool call: the result as an object, or {error} with the message the assistant is given. */
async function tool(token, name, args = {}) {
  const r = await rpc(token, 'tools/call', {name, arguments: args});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const text = r.body.result.content[0].text;
  return r.body.result.isError ? {error: text} : JSON.parse(text);
}

let owner, ownerToken, alfa, beta;

before(async () => {
  const admin = createPool(TEST_DB); await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'); await migrate(admin); await admin.end();
  await dropCompanyDbs();
  storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apskaita-mcp-'));
  clock = Date.parse('2026-12-01T08:00:00Z');
  const config = {...loadConfig({NODE_ENV: 'test', DATABASE_URL: TEST_DB, STORAGE_DIR: storageDir, STORAGE_BACKEND: 'postgres', ACCOUNTS: 'true', TENANTS: ''}), fxUrl: '', accountsKeepCodes: true};
  acc = await createAccounts(config, {log: quiet, env: {}, now, mailer: async () => {}});
  server = http.createServer(acc.handle); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  // One person with two companies, each with its own bank account.
  owner = browser(); await owner.signIn('savininkas@test.lt');
  alfa = (await owner.post('/api/account/companies', {name: 'UAB Alfa'})).body;
  beta = (await owner.post('/api/account/companies', {name: 'MB Beta'})).body;
  for (const [c, code, vat, iban] of [[alfa, '301234567', 'LT100001234567', IBAN_A], [beta, '305555555', '', IBAN_B]]) {
    assert.equal((await owner.put(`${c.url}api/settings/company`, {name: c.name, company_code: code, vat_code: vat, vat_registered: !!vat, onboarding_done: true})).status, 200);
    assert.equal((await owner.post(`${c.url}api/bank/accounts`, {iban, name: `Bankas ${c.name}`})).status, 200);
  }
});
after(async () => { server?.close(); await acc?.close(); await dropCompanyDbs(); await fs.rm(storageDir, {recursive: true, force: true}); });

test('without a token the connector answers 401 and says where sign-in is described', async () => {
  const r = await rpc('', 'tools/list');
  assert.equal(r.status, 401);
  const m = /resource_metadata="([^"]+)"/.exec(r.headers.get('www-authenticate'));
  assert.ok(m, 'WWW-Authenticate names the metadata');
  const prm = await (await fetch(m[1])).json();
  assert.equal(prm.resource, `${base}/mcp`); assert.deepEqual(prm.authorization_servers, [base]);
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, base); assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  for (const k of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) assert.ok(as[k].startsWith(base), k);
  assert.equal((await rpc('at_' + 'a'.repeat(64), 'tools/list')).status, 401, 'a made-up token');
});

test('connecting: the app registers itself, the signed-in person approves, the code is exchanged once with PKCE', async () => {
  const c = await connect(owner);
  assert.equal(c.shown.client, 'Claude'); assert.equal(c.shown.host, 'claude.ai'); assert.equal(c.shown.known, true); assert.equal(c.shown.user.email, 'savininkas@test.lt');
  assert.equal(c.tokens.token_type, 'Bearer'); assert.equal(c.tokens.expires_in, 3600); assert.match(c.tokens.refresh_token, /^rt_/);
  ownerToken = c.tokens.access_token;
  // Only hashes are stored.
  const rows = (await acc.pool.query('SELECT access_hash, refresh_hash FROM oauth_tokens')).rows;
  assert.ok(rows.every((r) => !JSON.stringify(r).includes(ownerToken.slice(3)) && !JSON.stringify(r).includes(c.tokens.refresh_token.slice(3))));
  // The same code again: refused, and the tokens it produced stop working.
  const again = await connect(owner);
  const replay = await tokenCall({grant_type: 'authorization_code', code: again.code, redirect_uri: CALLBACK, client_id: again.client.client_id, code_verifier: again.verifier});
  assert.equal(replay.status, 400); assert.equal(replay.body.error, 'invalid_grant');
  tick(6);
  assert.equal((await rpc(again.tokens.access_token, 'tools/list')).status, 401);
  assert.equal((await rpc(ownerToken, 'tools/list')).status, 200, 'another connection is not affected');
});

test('what the approval refuses: no session, another redirect address, a wrong verifier, an unknown client', async () => {
  const stranger = browser();
  assert.equal((await stranger.get('/api/account/oauth/request?client_id=x')).status, 401);
  const reg = await (await fetch(`${base}/oauth/register`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({client_name: 'X', redirect_uris: [CALLBACK]})})).json();
  const challenge = crypto.createHash('sha256').update('v'.repeat(50)).digest('base64url');
  const request = {response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://evil.example/cb', code_challenge_method: 'S256', code_challenge: challenge};
  assert.equal((await owner.post('/api/account/oauth/approve', {request, allow: true})).status, 400, 'a redirect address that was not registered');
  assert.equal((await owner.post('/api/account/oauth/approve', {request: {...request, redirect_uri: CALLBACK, code_challenge_method: 'plain'}, allow: true})).status, 400, 'PKCE S256 is required');
  const ok = await owner.post('/api/account/oauth/approve', {request: {...request, redirect_uri: CALLBACK}, allow: true});
  const code = new URL(ok.body.redirect).searchParams.get('code');
  const bad = await tokenCall({grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: reg.client_id, code_verifier: 'w'.repeat(50)});
  assert.equal(bad.body.error, 'invalid_grant');
  const unknown = await tokenCall({grant_type: 'authorization_code', code, client_id: 'mcp_nobody', code_verifier: 'v'.repeat(50)});
  assert.equal(unknown.status, 401); assert.equal(unknown.body.error, 'invalid_client');
  const denied = await owner.post('/api/account/oauth/approve', {request: {...request, redirect_uri: CALLBACK, state: 's'}, allow: false});
  assert.equal(new URL(denied.body.redirect).searchParams.get('error'), 'access_denied');
  for (const uri of ['http://example.com/cb', 'javascript:alert(1)', 'https://a.example/cb#x']) {
    const r = await fetch(`${base}/oauth/register`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({redirect_uris: [uri]})});
    assert.equal(r.status, 400, uri);
  }
  // A native app on the person's own computer: a loopback address on any port.
  const local = await connect(owner, {name: 'Claude Code', redirect: 'http://localhost/callback'});
  assert.equal(local.shown.loopback, true);
  // An app that calls itself "Claude" but returns elsewhere is pointed out to the person.
  const fake = await connect(owner, {name: 'Claude', redirect: 'https://claude.ai.example.net/cb'});
  assert.equal(fake.shown.known, false); assert.equal(fake.shown.host, 'claude.ai.example.net');
  const reg2 = await (await fetch(`${base}/oauth/register`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({redirect_uris: ['http://localhost/callback']})})).json();
  const r2 = await owner.post('/api/account/oauth/approve', {request: {...request, client_id: reg2.client_id, redirect_uri: 'http://localhost:51234/callback'}, allow: true});
  assert.equal(r2.status, 200); assert.equal(new URL(r2.body.redirect).port, '51234');
});

test('the access token lasts an hour; the refresh token changes at every use and an old one ends the connection', async () => {
  const c = await connect(owner);
  tick(3601);
  assert.equal((await rpc(c.tokens.access_token, 'tools/list')).status, 401, 'expired');
  const r1 = await tokenCall({grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token, client_id: c.client.client_id});
  assert.equal(r1.status, 200); assert.notEqual(r1.body.refresh_token, c.tokens.refresh_token);
  assert.equal((await rpc(r1.body.access_token, 'tools/list')).status, 200);
  // The reply to a refresh got lost: the previous token still works for a moment.
  tick(30);
  const r2 = await tokenCall({grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token, client_id: c.client.client_id});
  assert.equal(r2.status, 200);
  // Much later the first token is a copy in someone else's hands.
  tick(600);
  const r3 = await tokenCall({grant_type: 'refresh_token', refresh_token: r1.body.refresh_token, client_id: c.client.client_id});
  assert.equal(r3.status, 400); assert.equal(r3.body.error, 'invalid_grant');
  tick(6);
  assert.equal((await rpc(r2.body.access_token, 'tools/list')).status, 401, 'the connection is ended');
  assert.equal((await tokenCall({grant_type: 'refresh_token', refresh_token: r2.body.refresh_token, client_id: c.client.client_id})).body.error, 'invalid_grant');
  ownerToken = (await connect(owner)).tokens.access_token;
});

test('the protocol: initialize, the list of tools, notifications, unknown methods', async () => {
  const init = await rpc(ownerToken, 'initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'test', version: '1'}});
  assert.equal(init.body.result.protocolVersion, '2025-06-18'); assert.equal(init.body.result.serverInfo.name, 'apskaita'); assert.ok(init.body.result.capabilities.tools);
  assert.equal((await rpc(ownerToken, 'initialize', {protocolVersion: '2099-01-01'})).body.result.protocolVersion, '2025-11-25');
  const note = await fetch(`${base}/mcp`, {method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${ownerToken}`}, body: JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})});
  assert.equal(note.status, 202);
  const list = (await rpc(ownerToken, 'tools/list')).body.result.tools;
  assert.deepEqual(list.slice(0, 10).map((t) => t.name), ['list_companies', 'create_company', 'company_overview', 'import_bank_statement', 'request_file_upload', 'add_bank_account', 'list_bank_transactions', 'create_invoice_draft', 'list_inbox', 'search']);
  for (const t of list) { assert.equal(t.inputSchema.type, 'object'); assert.ok(t.description.length > 40, t.name); assert.equal(typeof t.annotations.readOnlyHint, 'boolean'); }
  assert.equal((await rpc(ownerToken, 'no/such')).body.error.code, -32601);
  assert.equal((await fetch(`${base}/mcp`, {headers: {authorization: `Bearer ${ownerToken}`}})).status, 405);
  assert.equal((await tool(ownerToken, 'drop_everything')).error, 'Unknown tool: drop_everything');
});

test('list_companies tells the companies apart: code, VAT code, bank accounts, role', async () => {
  const r = await tool(ownerToken, 'list_companies');
  const a = r.companies.find((c) => c.company === 'alfa'), b = r.companies.find((c) => c.company === 'beta');
  assert.equal(a.company_code, '301234567'); assert.equal(a.vat_code, 'LT100001234567'); assert.equal(a.vat_payer, true); assert.equal(a.your_role, 'admin');
  assert.deepEqual(a.bank_accounts.map((x) => x.iban), [IBAN_A]); assert.deepEqual(b.bank_accounts.map((x) => x.iban), [IBAN_B]);
  assert.equal(a.url, `${base}/c/alfa/`);
});

const rows = [
  {date: '2026-11-03', amount: '1210.00', counterparty: 'UAB Pirkėjas', counterparty_iban: 'LT037300010000000002', purpose: 'Sąskaita PP-1', transaction_id: 'T-1'},
  {date: '2026-11-10', amount: '-200.50', counterparty: 'UAB "Tiekėjas"; filialas', purpose: 'Už prekes;\nsąsk. 77', transaction_id: 'T-2'},
  {date: '2026-11-30', amount: '-0,70', counterparty: 'Bankas', purpose: 'Aptarnavimo mokestis', transaction_id: 'T-3'},
];

test('a statement read by the assistant goes to the company that owns the account – found by the IBAN alone', async () => {
  const r = await tool(ownerToken, 'import_bank_statement', {iban: 'LT54 7044 0000 0000 0002', file_name: 'israsas lapkritis.pdf', transactions: rows, opening_balance: '100.00', closing_balance: '1108.80'});
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.company, 'beta'); assert.equal(r.new_transactions, 3); assert.equal(r.balance_check, 'ok'); assert.equal(r.url, `${base}/c/beta/#/bankas`);
  // In Beta's own bank section, with the purpose and the counterparty intact; nothing in Alfa.
  const inBeta = (await owner.get(`${beta.url}api/bank/transactions`)).body.items;
  assert.equal(inBeta.length, 3);
  const t2 = inBeta.find((t) => t.bank_tx_id === 'T-2');
  assert.equal(t2.amount, '-200.50'); assert.equal(t2.counterparty_name, 'UAB "Tiekėjas"; filialas'); assert.equal(t2.reference, 'Už prekes; sąsk. 77');
  assert.equal(inBeta.find((t) => t.bank_tx_id === 'T-3').amount, '-0.70');
  assert.equal((await owner.get(`${alfa.url}api/bank/transactions`)).body.items.length, 0);
  // The file kept as the statement's source names where it came from, and nothing was posted to the ledger.
  const st = (await owner.get(`${beta.url}api/bank/statements`)).body;
  const list = Array.isArray(st) ? st : st.items;
  assert.equal(list.length, 1); assert.equal(String(list[0].balance_status), 'ok');
  assert.equal((await owner.get(`${beta.url}api/journal`)).body.items?.length ?? 0, 0);
  // The same statement again adds nothing.
  const again = await tool(ownerToken, 'import_bank_statement', {iban: IBAN_B, file_name: 'israsas lapkritis.pdf', transactions: rows, opening_balance: '100.00', closing_balance: '1108.80'});
  assert.equal(again.already_imported, true);
  // The next statement overlapping by one row: the known row is not added twice.
  const next = await tool(ownerToken, 'import_bank_statement', {iban: IBAN_B, transactions: [rows[2], {date: '2026-12-01', amount: '50.00', counterparty: 'UAB Pirkėjas', purpose: 'Avansas', transaction_id: 'T-4'}], opening_balance: '1109.50', closing_balance: '1158.80'});
  assert.equal(next.new_transactions, 1); assert.equal(next.already_known, 1);
  assert.equal((await tool(ownerToken, 'list_bank_transactions', {company: 'MB Beta'})).transactions.length, 4);
});

test('a statement is never filed into the wrong company', async () => {
  const wrong = await tool(ownerToken, 'import_bank_statement', {company: 'alfa', iban: IBAN_B, transactions: rows, opening_balance: '0', closing_balance: '1008.80'});
  assert.match(wrong.error, /priklauso įmonei „MB Beta“/);
  const nobody = await tool(ownerToken, 'import_bank_statement', {iban: IBAN_NONE, transactions: rows});
  assert.match(nobody.error, /neužregistruota nė vienoje/);
  assert.match((await tool(ownerToken, 'import_bank_statement', {iban: IBAN_A})).error, /vienu būdu/);
  assert.match((await tool(ownerToken, 'import_bank_statement', {iban: IBAN_A, transactions: [{date: '03.11.2026', amount: '1'}]})).error, /YYYY-MM-DD/);
  assert.equal((await owner.get(`${alfa.url}api/bank/transactions`)).body.items.length, 0);
  // Rows that do not add up to the printed balance are imported but the statement is marked.
  const off = await tool(ownerToken, 'import_bank_statement', {iban: IBAN_A, transactions: rows, opening_balance: '100.00', closing_balance: '999.99'});
  assert.equal(off.company, 'alfa'); assert.notEqual(off.balance_check, 'ok'); assert.match(off.balance_check, /nesutampa/i);
});

test('a text statement (camt.053) is passed as it is and read by the program itself', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><GrpHdr><MsgId>M1</MsgId><CreDtTm>2026-11-30T10:00:00</CreDtTm></GrpHdr><Stmt><Id>S-77</Id><CreDtTm>2026-11-30T10:00:00</CreDtTm><FrToDt><FrDtTm>2026-10-01T00:00:00</FrDtTm><ToDtTm>2026-10-31T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>${IBAN_A}</IBAN></Id><Ccy>EUR</Ccy></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">10.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-10-01</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">110.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-10-31</Dt></Dt></Bal>
<Ntry><Amt Ccy="EUR">100.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-10-15</Dt></BookgDt><ValDt><Dt>2026-10-15</Dt></ValDt><AcctSvcrRef>REF-100</AcctSvcrRef><NtryDtls><TxDtls><RltdPties><Dbtr><Nm>UAB Mokėtojas</Nm></Dbtr></RltdPties><RmtInf><Ustrd>Avansas</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>
</Stmt></BkToCstmrStmt></Document>`;
  const r = await tool(ownerToken, 'import_bank_statement', {iban: IBAN_A, file_name: 'spalis.xml', content_text: xml});
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.company, 'alfa'); assert.equal(r.new_transactions, 1); assert.equal(r.balance_check, 'ok');
  // The file names another account than the one given: refused by the program.
  const other = await tool(ownerToken, 'import_bank_statement', {iban: IBAN_B, file_name: 'spalis-b.xml', content_text: xml.replace('M1', 'M2')});
  assert.match(other.error, /nesutampa/);
});

test('an invoice becomes a draft for review in the right company; the company is not its own counterparty', async () => {
  const r = await tool(ownerToken, 'create_invoice_draft', {company: '301234567', register: 'purchase', counterparty: {name: 'UAB Tiekėjas', company_code: '302222222', vat_code: 'LT100009999911'},
    series: 'TK', number: '0042', issue_date: '2026-11-20', due_date: '2026-12-20', lines: [{description: 'Biuro popierius', quantity: '10', unit_price: '4.50', vat_rate: '21'}, {description: 'Pristatymas', unit_price: '5', vat_rate: '21 %'}]});
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.company, 'alfa'); assert.deepEqual(r.totals, {net: '50.00', vat: '10.50', gross: '60.50'}); assert.match(r.url, /\/c\/alfa\/#\/deze\/\d+$/);
  const inbox = await tool(ownerToken, 'list_inbox', {company: 'alfa'});
  assert.equal(inbox.documents.length, 1); assert.equal(inbox.documents[0].counterparty, 'UAB Tiekėjas'); assert.equal(inbox.documents[0].gross, '60.50');
  assert.equal((await owner.get(`${alfa.url}api/invoices`)).body.items?.length ?? 0, 0, 'nothing is posted until a person approves');
  assert.equal((await tool(ownerToken, 'list_inbox', {company: 'beta'})).documents.length, 0);
  const own = await tool(ownerToken, 'create_invoice_draft', {company: 'alfa', register: 'purchase', counterparty: {name: 'UAB Alfa', company_code: '301234567'}, lines: [{description: 'x', unit_price: '1'}]});
  assert.match(own.error, /sutampa su pačia įmone/);
  assert.match((await tool(ownerToken, 'create_invoice_draft', {company: 'alfa', register: 'purchase', counterparty: {name: 'T'}, lines: [{description: 'x', unit_price: '1', vat_rate: '13'}]})).error, /nėra PVM kodo/);
  assert.match((await tool(ownerToken, 'create_invoice_draft', {company: 'nežinoma', register: 'sales', counterparty: {name: 'T'}, lines: [{description: 'x', unit_price: '1'}]})).error, /nerasta tarp jūsų įmonių/);
  const overview = await tool(ownerToken, 'company_overview', {company: 'alfa', from: '2026-11-01', to: '2026-11-30'});
  assert.equal(overview.figures.find((f) => f.title === 'Laukia peržiūros').value, '1');
});

test('the assistant has the person\'s own role and sees only that person\'s companies', async () => {
  assert.equal((await owner.post(`/api/account/companies/${alfa.id}/members`, {email: 'ziuretoja@test.lt', role: 'readonly'})).status, 200);
  const viewer = browser(); await viewer.signIn('ziuretoja@test.lt');
  const vt = (await connect(viewer)).tokens.access_token;
  const list = await tool(vt, 'list_companies');
  assert.deepEqual(list.companies.map((c) => [c.company, c.your_role]), [['alfa', 'readonly']]);
  assert.match((await tool(vt, 'list_bank_transactions', {company: 'beta'})).error, /nerasta tarp jūsų įmonių/);
  assert.match((await tool(vt, 'import_bank_statement', {iban: IBAN_B, transactions: rows})).error, /neužregistruota nė vienoje/);
  assert.ok((await tool(vt, 'import_bank_statement', {iban: IBAN_A, transactions: [{date: '2026-12-02', amount: '5.00'}]})).error, 'read-only: no import');
  assert.ok((await tool(vt, 'add_bank_account', {company: 'alfa', iban: IBAN_NONE})).error, 'read-only: no new account');
  assert.match((await tool(vt, 'request_file_upload', {company: 'alfa', kind: 'invoice', file_name: 'a.pdf'})).error, /tik peržiūros teises/);
  assert.ok((await tool(vt, 'list_bank_transactions', {company: 'alfa'})).transactions.length >= 1, 'reading is allowed');
  // The owner removes her: the same token sees nothing.
  const members = (await owner.get(`/api/account/companies/${alfa.id}/members`)).body;
  const m = members.members.find((x) => x.email === 'ziuretoja@test.lt');
  assert.equal((await owner.del(`/api/account/companies/${alfa.id}/members/${m.id}`)).status, 200);
  assert.deepEqual((await tool(vt, 'list_companies')).companies, []);
});

test('a new bank account is added by an administrator, once, and not when another company has it', async () => {
  assert.match((await tool(ownerToken, 'add_bank_account', {company: 'alfa', iban: IBAN_B})).error, /jau užregistruota įmonėje „MB Beta“/);
  const r = await tool(ownerToken, 'add_bank_account', {company: 'alfa', iban: IBAN_NONE, name: 'SEB EUR'});
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.account, IBAN_NONE);
  assert.equal((await tool(ownerToken, 'add_bank_account', {company: 'alfa', iban: IBAN_NONE})).already_registered, true);
  const ok = await tool(ownerToken, 'import_bank_statement', {iban: IBAN_NONE, transactions: [{date: '2026-12-01', amount: '9.99', counterparty: 'X'}]});
  assert.equal(ok.company, 'alfa'); assert.equal(ok.new_transactions, 1);
});

test('a company the person does not have is created only after they agreed, once, with its details and bank account', async () => {
  const IBAN_NEW = 'LT601010012345678901';
  assert.match((await tool(ownerToken, 'create_company', {name: 'UAB Gama', confirmed_by_person: false})).error, /tik žmogui aiškiai sutikus/);
  assert.match((await tool(ownerToken, 'create_company', {name: 'UAB Alfa', confirmed_by_person: true})).error, /jau yra/);
  assert.match((await tool(ownerToken, 'create_company', {name: 'UAB Kita', company_code: '305555555', confirmed_by_person: true})).error, /jau yra: „MB Beta“/);
  assert.match((await tool(ownerToken, 'create_company', {name: 'UAB Kita', iban: IBAN_B, confirmed_by_person: true})).error, /jau užregistruota įmonėje „MB Beta“/);
  assert.match((await tool(ownerToken, 'create_company', {name: 'UAB Kita', company_code: '12', confirmed_by_person: true})).error, /7–9 skaitmenys/);
  assert.equal((await tool(ownerToken, 'list_companies')).companies.length, 2, 'nothing was created by the refused calls');
  const r = await tool(ownerToken, 'create_company', {name: 'UAB Gama', company_code: '306666666', vat_code: 'LT100006666611', address: 'Vilnius', iban: IBAN_NEW, bank_name: 'SEB', confirmed_by_person: true});
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.created, true); assert.equal(r.company, 'gama'); assert.equal(r.company_code, '306666666'); assert.equal(r.vat_payer, true); assert.equal(r.your_role, 'admin');
  assert.deepEqual(r.bank_accounts.map((b) => b.iban), [IBAN_NEW]); assert.equal(r.not_done, undefined);
  // The statement that started it now finds its company.
  const st = await tool(ownerToken, 'import_bank_statement', {iban: IBAN_NEW, transactions: [{date: '2026-12-05', amount: '300.00', counterparty: 'UAB Pirkėjas', purpose: 'Avansas'}]});
  assert.equal(st.company, 'gama'); assert.equal(st.new_transactions, 1);
  assert.equal((await owner.get('/api/account/me')).body.companies.some((c) => c.slug === 'gama'), true, 'the person sees it in the program');
});

const camt = (iban, ref, day) => `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><GrpHdr><MsgId>${ref}</MsgId><CreDtTm>2026-09-30T10:00:00</CreDtTm></GrpHdr><Stmt><Id>${ref}</Id><CreDtTm>2026-09-30T10:00:00</CreDtTm>
<Acct><Id><IBAN>${iban}</IBAN></Id><Ccy>EUR</Ccy></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">0.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-09-01</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">25.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-09-30</Dt></Dt></Bal>
<Ntry><Amt Ccy="EUR">25.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>${day}</Dt></BookgDt><ValDt><Dt>${day}</Dt></ValDt><AcctSvcrRef>${ref}-1</AcctSvcrRef><NtryDtls><TxDtls><RltdPties><Dbtr><Nm>UAB Rugsėjis</Nm></Dbtr></RltdPties><RmtInf><Ustrd>Įmoka</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>
</Stmt></BkToCstmrStmt></Document>`;
const put = async (url, body) => { const r = await fetch(url, {method: 'PUT', body}); return {status: r.status, body: await r.json()}; };

test('the original file goes to a one-time address: a statement is imported, an invoice is read by the program', async () => {
  // A statement: the company named by the assistant must own the account the file itself names.
  const up = await tool(ownerToken, 'request_file_upload', {company: 'beta', kind: 'bank_statement', file_name: '2026-09 bankas.xml'});
  assert.equal(up.error, undefined, up.error);
  assert.ok(up.upload_url.startsWith(`${base}/mcp/upload/`)); assert.equal(up.method, 'PUT');
  const done = await put(up.upload_url, camt(IBAN_B, 'RUGS-B', '2026-09-10'));
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.company, 'beta'); assert.equal(done.body.new_transactions, 1); assert.equal(done.body.balance_check, 'ok');
  assert.ok((await owner.get(`${beta.url}api/bank/transactions?q=Rugs`)).body.items.length === 1);
  // The address works once.
  assert.equal((await put(up.upload_url, camt(IBAN_B, 'RUGS-B2', '2026-09-11'))).status, 410);
  // Alfa's statement sent to Beta by mistake: refused, and the file is not left among Beta's documents.
  const docsBefore = (await owner.get(`${beta.url}api/documents`)).body.items.length;
  const wrong = await tool(ownerToken, 'request_file_upload', {company: 'beta', kind: 'bank_statement', file_name: 'alfa.xml'});
  const refused = await put(wrong.upload_url, camt(IBAN_A, 'RUGS-A', '2026-09-12'));
  assert.equal(refused.status, 422); assert.match(refused.body.error, /neužregistruota/);
  assert.equal((await owner.get(`${beta.url}api/documents`)).body.items.length, docsBefore);
  assert.equal((await owner.get(`${beta.url}api/bank/transactions?q=Rugs`)).body.items.length, 1);
  // The IBAN the assistant gives is checked before an address is issued.
  assert.match((await tool(ownerToken, 'request_file_upload', {company: 'beta', kind: 'bank_statement', file_name: 'a.xml', iban: IBAN_A})).error, /neužregistruota/);
  assert.match((await tool(ownerToken, 'request_file_upload', {company: 'beta', kind: 'invoice', file_name: 'be-pletinio'})).error, /plėtiniu/);
  // An address that was not used in time.
  const late = await tool(ownerToken, 'request_file_upload', {company: 'beta', kind: 'bank_statement', file_name: 'velai.xml'});
  tick(16 * 60);
  assert.equal((await put(late.upload_url, camt(IBAN_B, 'RUGS-C', '2026-09-13'))).status, 410);
  assert.equal((await put(`${base}/mcp/upload/${'0'.repeat(48)}`, 'x')).status, 410);
  assert.equal((await put(`${base}/mcp/upload/abc`, 'x')).status, 404);
  // An invoice: stored as the original and handed to the program's own reader.
  const {default: PDFDocument} = await import('pdfkit');
  const pdf = await new Promise((resolve) => { const d = new PDFDocument(); const parts = []; d.on('data', (c) => parts.push(c)); d.on('end', () => resolve(Buffer.concat(parts))); d.text('PVM saskaita faktura TK 0099'); d.end(); });
  const inv = await tool(ownerToken, 'request_file_upload', {company: 'beta', kind: 'invoice', file_name: 'TK-0099.pdf'});
  const got = await put(inv.upload_url, pdf);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(got.body.company, 'beta'); assert.match(got.body.url, /\/c\/beta\/#\/deze\/\d+$/);
  const inbox = await tool(ownerToken, 'list_inbox', {company: 'beta'});
  assert.equal(inbox.documents.length, 1); assert.equal(inbox.documents[0].file, 'TK-0099.pdf');
  assert.equal((await tool(ownerToken, 'list_inbox', {company: 'alfa'})).documents.some((d) => d.file === 'TK-0099.pdf'), false);
  // Something that is not a document is refused by the program's own checks.
  const junk = await tool(ownerToken, 'request_file_upload', {company: 'beta', kind: 'invoice', file_name: 'programa.exe'});
  assert.equal((await put(junk.upload_url, Buffer.from('MZ\x90\x00 not a document'))).status, 422);
});

test('a company whose application is not running (after a restart, or stopped when idle) is still told apart and filed into', async () => {
  for (const key of [...acc.apps.keys()]) await acc.stopCompany(key);
  await acc.pool.query('DELETE FROM company_identity');
  const list = await tool(ownerToken, 'list_companies');
  const b = list.companies.find((c) => c.company === 'beta');
  assert.equal(b.note, undefined, 'its details were read'); assert.equal(b.company_code, '305555555'); assert.deepEqual(b.bank_accounts.map((x) => x.iban), [IBAN_B]);
  for (const key of [...acc.apps.keys()]) await acc.stopCompany(key);
  await acc.pool.query('DELETE FROM company_identity');
  const st = await tool(ownerToken, 'import_bank_statement', {iban: IBAN_B, transactions: [{date: '2026-12-10', amount: '-12.00', counterparty: 'UAB Tiekėjas', purpose: 'Sąskaita 5', transaction_id: 'T-9'}]});
  assert.equal(st.error, undefined, st.error); assert.equal(st.company, 'beta'); assert.equal(st.new_transactions, 1);
});

test('the person sees their connections and ends one: its tokens stop working at once', async () => {
  const c = await connect(owner, {name: 'Kita programa'});
  const list = (await owner.get('/api/account/connections')).body;
  assert.equal(list.url, `${base}/mcp`);
  const mine = list.connections.find((x) => x.client === 'Kita programa');
  assert.ok(mine);
  const other = browser(); await other.signIn('kitas@test.lt');
  assert.equal((await other.del(`/api/account/connections/${mine.id}`)).status, 404, 'not someone else\'s');
  assert.equal((await owner.del(`/api/account/connections/${mine.id}`)).status, 200);
  assert.equal((await rpc(c.tokens.access_token, 'tools/list')).status, 401);
  assert.equal((await tokenCall({grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token, client_id: c.client.client_id})).body.error, 'invalid_grant');
  assert.equal((await rpc(ownerToken, 'tools/list')).status, 200);
  const log = (await acc.pool.query(`SELECT action FROM account_audit WHERE action LIKE 'mcp.%'`)).rows.map((r) => r.action);
  for (const a of ['mcp.approve', 'mcp.company_create', 'mcp.bank_import', 'mcp.invoice_draft', 'mcp.bank_account', 'mcp.disconnect']) assert.ok(log.includes(a), a);
});
