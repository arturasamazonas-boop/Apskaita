// The connector's bookkeeping tools: an accountant's work done through the connector alone, without opening the
// program – accounts on a draft, approval, bank reconciliation, journal entries, trial balance, and taking each back.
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


let owner, token, co, coPool, PAY;
const IBAN = 'LT514010051006022111', C = 'bandymas';
const put = async (url, body) => { const r = await fetch(url, {method: 'PUT', body}); const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; } return {status: r.status, body: json}; };
const journal = async () => (await owner.get(`${co.url}api/journal?limit=200`)).body.items;
const balance = async (from = '2025-01-01', to = '2025-01-31') => Object.fromEntries((await tool(token, 'trial_balance', {company: C, from, to})).accounts.map((r) => [r.code, r]));
const txByAmount = async (amount, status = '') => (await tool(token, 'list_bank_transactions', {company: C, status})).transactions.find((t) => Number(t.amount) === amount);

before(async () => {
  const admin = createPool(TEST_DB); await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'); await migrate(admin); await admin.end();
  await dropCompanyDbs();
  storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apskaita-mcpl-'));
  clock = Date.parse('2026-12-01T08:00:00Z');
  const config = {...loadConfig({NODE_ENV: 'test', DATABASE_URL: TEST_DB, STORAGE_DIR: storageDir, STORAGE_BACKEND: 'postgres', ACCOUNTS: 'true', TENANTS: ''}), fxUrl: '', accountsKeepCodes: true};
  acc = await createAccounts(config, {log: quiet, env: {}, now, mailer: async () => {}});
  server = http.createServer(acc.handle); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  // A small company that is not a VAT payer, with one bank account kept on ledger account 2711.
  owner = browser(); await owner.signIn('savininkas@test.lt');
  co = (await owner.post('/api/account/companies', {name: 'UAB Bandymas'})).body;
  assert.equal((await owner.put(`${co.url}api/settings/company`, {name: co.name, company_code: '306988664', vat_code: '', vat_registered: false, onboarding_done: true})).status, 200);
  assert.equal((await owner.post(`${co.url}api/bank/accounts`, {iban: IBAN, name: 'Luminor', ledger_account: '2711'})).status, 200);
  token = (await connect(owner)).tokens.access_token;
  const dbName = (await acc.pool.query('SELECT db_name FROM companies WHERE id=$1', [co.id])).rows[0].db_name;
  const u = new URL(TEST_DB); u.pathname = `/${dbName}`; coPool = createPool(u.toString());
});
after(async () => { await coPool?.end(); server?.close(); await acc?.close(); await dropCompanyDbs(); await fs.rm(storageDir, {recursive: true, force: true}); });

test('the tools: ten filing tools as before, then the bookkeeping tools; those that write to the ledger say so', async () => {
  const list = (await rpc(token, 'tools/list')).body.result.tools;
  assert.deepEqual(list.map((t) => t.name), ['list_companies', 'create_company', 'company_overview', 'import_bank_statement', 'request_file_upload', 'add_bank_account', 'list_bank_transactions', 'create_invoice_draft', 'list_inbox', 'search',
    'list_accounts', 'get_draft', 'update_draft', 'delete_draft', 'approve_draft', 'undo_invoice_approval', 'post_journal_entry', 'reverse_journal_entry', 'list_open_invoices', 'get_bank_transaction', 'reconcile_bank_transaction', 'undo_bank_reconciliation',
    'attach_file_to_document', 'list_advances', 'apply_advance', 'year_end_status', 'close_year', 'list_journal_entries', 'trial_balance']);
  const writes = list.filter((t) => t.description.includes('WRITES TO THE LEDGER')).map((t) => t.name);
  assert.deepEqual(writes, ['approve_draft', 'undo_invoice_approval', 'post_journal_entry', 'reverse_journal_entry', 'reconcile_bank_transaction', 'undo_bank_reconciliation', 'apply_advance', 'close_year']);
  for (const t of list) { assert.equal(t.inputSchema.type, 'object'); assert.ok(t.description.length > 40, t.name); assert.equal(typeof t.annotations.readOnlyHint, 'boolean'); if (writes.includes(t.name)) assert.equal(t.annotations.readOnlyHint, false); }
  const init = await rpc(token, 'initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'test', version: '1'}});
  assert.match(init.body.result.instructions, /WRITE TO THE GENERAL LEDGER: approve_draft, post_journal_entry, reconcile_bank_transaction, apply_advance, close_year/);
  assert.doesNotMatch(init.body.result.instructions, /Nothing is posted to the ledger by this connector/);
});

test('list_accounts gives the company\'s own chart of accounts', async () => {
  const all = await tool(token, 'list_accounts', {company: C});
  const by = Object.fromEntries(all.accounts.map((a) => [a.code, a]));
  assert.equal(by['6312'].type, 'expense'); assert.equal(by['6314'].system_role, 'bank_fees'); assert.equal(by['3011'].type, 'equity'); assert.equal(by['2711'].type, 'asset');
  assert.equal(by['271'], undefined, 'a heading account cannot be posted to and is not offered');
  assert.deepEqual((await tool(token, 'list_accounts', {company: C, search: 'banko mokes'})).accounts.map((a) => a.code), ['6314']);
  assert.ok((await tool(token, 'list_accounts', {company: C, type: 'equity'})).accounts.every((a) => a.type === 'equity'));
  assert.ok((await tool(token, 'list_accounts', {company: C, include_inactive: true})).accounts.some((a) => a.code === '271' && a.postable === false));
});

let docId, invoiceId, invoiceEntry;
test('a draft without an account is not approved; with account 6312 it is, once, and enters the ledger marked as made by the connector', async () => {
  const d = await tool(token, 'create_invoice_draft', {company: C, register: 'purchase', counterparty: {name: 'UAB Tiekimas', company_code: '300000001'}, number: 'TK-1', issue_date: '2025-01-10',
    lines: [{description: 'Projektas QX-17 (1 etapas)', unit_price: '60.00'}, {description: 'Projektas QX-17 (2 etapas)', unit_price: '40.00'}]});
  assert.equal(d.error, undefined, d.error);
  docId = d.document_id;
  PAY = (await tool(token, 'list_accounts', {company: C})).accounts.find((a) => a.system_role === 'payable').code;
  const shown = await tool(token, 'get_draft', {company: C, document_id: docId});
  assert.equal(shown.draft.register, 'purchase'); assert.equal(shown.draft.lines.length, 2); assert.equal(shown.draft.totals.gross, '100.00'); assert.equal(shown.original_attached, false);
  assert.deepEqual(shown.draft.lines.map((l) => [l.line, l.description, l.account]), [[1, 'Projektas QX-17 (1 etapas)', ''], [2, 'Projektas QX-17 (2 etapas)', '']]);
  assert.equal(shown.ready_to_approve, false); assert.ok(shown.problems.some((p) => p.blocks_approval && /sąskait/i.test(p.message)), JSON.stringify(shown.problems));
  // Not approved while a problem is left: the problems come back and the ledger stays empty.
  const no = await tool(token, 'approve_draft', {company: C, document_id: docId});
  assert.equal(no.approved, false); assert.ok(no.problems.length >= 1); assert.equal((await journal()).length, 0);
  // An account that is not in the chart is refused at once.
  assert.match((await tool(token, 'update_draft', {company: C, document_id: docId, set_account_for_all_lines: '9999'})).error, /9999.*list_accounts/);
  assert.match((await tool(token, 'update_draft', {company: C, document_id: docId, line_changes: [{line: 7, account: '6312'}]})).error, /Eilutės 7/);
  // The supplier's code, the number and the date are corrected; one line gets another account, then all get 6312.
  const up = await tool(token, 'update_draft', {company: C, document_id: docId, counterparty: {company_code: '300000002'}, number: 'TK-001', issue_date: '2025-01-15', line_changes: [{line: 2, account: '6314', description: 'Projektas QX-17 (2 etapas, pristatymas)'}]});
  assert.equal(up.error, undefined, up.error);
  assert.deepEqual(up.changed, ['numeris', 'data', 'kontrahentas', '2 eilutė']);
  assert.equal(up.draft.counterparty.company_code, '300000002'); assert.equal(up.draft.number, 'TK-001'); assert.equal(up.draft.issue_date, '2025-01-15');
  assert.deepEqual(up.draft.lines.map((l) => [l.description, l.account]), [['Projektas QX-17 (1 etapas)', ''], ['Projektas QX-17 (2 etapas, pristatymas)', '6314']]);
  assert.equal(up.ready_to_approve, false, 'the first line still has no account');
  const ready = await tool(token, 'update_draft', {company: C, document_id: docId, set_account_for_all_lines: '6312'});
  assert.equal(ready.ready_to_approve, true, JSON.stringify(ready.problems)); assert.deepEqual(ready.draft.lines.map((l) => l.account), ['6312', '6312']);
  assert.ok(ready.draft.would_post.some((e) => e.account === '6312'), 'the entry approval would post is shown');
  assert.deepEqual((await tool(token, 'update_draft', {company: C, document_id: docId, set_account_for_all_lines: '6312'})).changed, [], 'the same change again changes nothing');
  assert.equal((await journal()).length, 0, 'editing a draft posts nothing');
  // Approved: the invoice is in the purchase register and its entry in the ledger.
  const ok = await tool(token, 'approve_draft', {company: C, document_id: docId});
  assert.equal(ok.approved, true, JSON.stringify(ok)); assert.equal(ok.number, 'TK-001'); assert.equal(ok.totals.gross, '100.00'); assert.match(ok.url, /\/c\/bandymas\/#\/pirkimai\/s\/\d+$/); assert.match(ok.changed, /TK-001/);
  invoiceId = ok.invoice_id; invoiceEntry = ok.journal_entry_id;
  assert.deepEqual(ok.posted.filter((l) => l.account === '6312').map((l) => Number(l.debit)).reduce((x, y) => x + y, 0), 100);
  const again = await tool(token, 'approve_draft', {company: C, document_id: docId});
  assert.equal(again.already_approved, true); assert.equal(again.invoice_id, invoiceId);
  const j = await journal();
  assert.equal(j.length, 1, 'approved twice – posted once'); assert.equal(j[0].via, 'ai_connector');
  assert.match((await tool(token, 'update_draft', {company: C, document_id: docId, number: 'X'})).error, /jau užregistruotas/);
  // In the company's own audit log the approval is the connector's, on behalf of the person.
  const log = (await coPool.query(`SELECT a.actor, u.email FROM audit_log a JOIN users u ON u.id=a.user_id WHERE a.action='proposal.approve' OR a.action LIKE 'invoice.%' ORDER BY a.id`)).rows;
  assert.ok(log.length >= 1 && log.every((r) => r.actor === 'ai_connector' && r.email === 'savininkas@test.lt'), JSON.stringify(log));
});

test('the gap between statements is measured from the statement\'s period, not from its first row', async () => {
  const dec = await tool(token, 'import_bank_statement', {iban: IBAN, period_from: '2024-12-01', period_to: '2024-12-31', opening_balance: '0.00', closing_balance: '50.00', transactions: [{date: '2024-12-20', amount: '50.00', counterparty: 'Steigėjas', purpose: 'Pradinis įnašas'}]});
  assert.equal(dec.error, undefined, dec.error); assert.equal(dec.balance_check, 'ok');
  // January: the first payment is on the 31st, but the statement starts on the 1st – no gap.
  const jan = await tool(token, 'import_bank_statement', {iban: IBAN, period_from: '2025-01-01', period_to: '2025-01-31', opening_balance: '50.00', closing_balance: '449.50', transactions: [
    {date: '2025-01-31', amount: '-100.00', counterparty: 'UAB Tiekimas', purpose: 'Apmokėjimas pagal sąskaitą TK-001'}, {date: '2025-01-31', amount: '-0.50', counterparty: 'Luminor', purpose: 'Mokėjimo pavedimo mokestis'},
    {date: '2025-01-31', amount: '500.00', counterparty: 'Jonas Jonaitis', purpose: 'Įstatinio kapitalo įnašas'}]});
  assert.equal(jan.error, undefined, jan.error); assert.equal(jan.new_transactions, 3); assert.equal(jan.balance_check, 'ok');
  assert.deepEqual(jan.issues.filter((m) => /Tarpas/.test(m)), [], JSON.stringify(jan.issues));
  const st = (await coPool.query(`SELECT to_char(period_from,'YYYY-MM-DD') AS f, to_char(period_to,'YYYY-MM-DD') AS t FROM bank_statements ORDER BY id`)).rows;
  assert.deepEqual(st, [{f: '2024-12-01', t: '2024-12-31'}, {f: '2025-01-01', t: '2025-01-31'}]);
  // A real gap is still reported: February is missing.
  const mar = await tool(token, 'import_bank_statement', {iban: IBAN, period_from: '2025-03-01', period_to: '2025-03-31', opening_balance: '449.50', closing_balance: '450.50', transactions: [{date: '2025-03-05', amount: '1.00', counterparty: 'Bankas', purpose: 'Palūkanos'}]});
  assert.ok(mar.issues.some((m) => /Tarpas tarp išrašų: ankstesnis baigėsi 2025-01-31, šis prasideda 2025-03-01/.test(m)), JSON.stringify(mar.issues));
  // A period narrower than the rows does not cut a row out.
  const odd = await tool(token, 'import_bank_statement', {iban: IBAN, period_from: '2025-04-10', period_to: '2025-04-12', transactions: [{date: '2025-04-02', amount: '2.00'}, {date: '2025-04-20', amount: '3.00'}], opening_balance: '450.50', closing_balance: '455.50'});
  assert.equal(odd.new_transactions, 2);
  assert.deepEqual((await coPool.query(`SELECT to_char(period_from,'YYYY-MM-DD') AS f, to_char(period_to,'YYYY-MM-DD') AS t FROM bank_statements ORDER BY id DESC LIMIT 1`)).rows[0], {f: '2025-04-02', t: '2025-04-20'});
});

let payTx, feeTx, capTx, capEntry;
test('the payment is reconciled with the invoice, the bank fee goes to 6314, the contribution to 3011 – each posted once', async () => {
  payTx = (await txByAmount(-100)).id; feeTx = (await txByAmount(-0.5)).id; capTx = (await txByAmount(500)).id;
  const open = await tool(token, 'list_open_invoices', {company: C, register: 'purchase'});
  assert.deepEqual(open.invoices.map((i) => [i.invoice_id, i.number, i.unpaid]), [[invoiceId, 'TK-001', '100.00']]);
  const seen = await tool(token, 'get_bank_transaction', {company: C, transaction_id: payTx});
  assert.equal(seen.amount, '-100.00'); assert.equal(seen.direction, 'paid out'); assert.equal(seen.bank_ledger_account, '2711'); assert.notEqual(seen.status, 'approved');
  // What cannot be: more than the invoice's unpaid amount, parts that do not add up, an unknown account, no note.
  assert.match((await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: capTx, allocations: [{type: 'invoice', invoice_id: invoiceId}]})).error, /netinka šiai daliai|kryptį/);
  assert.match((await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: payTx, allocations: [{type: 'invoice', invoice_id: invoiceId, amount: '60.00'}, {type: 'bank_fee', amount: '10.00'}]})).error, /nelygi operacijos sumai/);
  assert.match((await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: capTx, allocations: [{type: 'account', account: '3011'}]})).error, /note/);
  const bad = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: capTx, allocations: [{type: 'account', account: '9999', note: 'Įnašas'}]});
  assert.ok(bad.error || bad.reconciled === false, JSON.stringify(bad));
  const before = (await journal()).length;
  // A preview posts nothing.
  const pre = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: payTx, allocations: [{type: 'invoice', invoice_id: invoiceId}], preview_only: true});
  assert.equal(pre.preview, true); assert.equal(pre.reconciled, false); assert.equal((await journal()).length, before);
  assert.deepEqual(pre.would_post.map((e) => [e.account, Number(e.debit), Number(e.credit)]).sort(), [['2711', 0, 100], [PAY, 100, 0]].sort());
  // (a) the payment with the approved invoice
  const pay = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: payTx, allocations: [{type: 'invoice', invoice_id: invoiceId}]});
  assert.equal(pay.reconciled, true, JSON.stringify(pay)); assert.match(pay.url, /#\/bankas\/tx\/\d+$/); assert.match(pay.changed, /TK-001 100\.00/);
  assert.deepEqual((await tool(token, 'list_open_invoices', {company: C})).invoices, [], 'the invoice is paid');
  const twice = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: payTx, allocations: [{type: 'invoice', invoice_id: invoiceId}]});
  assert.equal(twice.already_reconciled, true); assert.deepEqual(twice.journal_entry_ids, [pay.journal_entry_id]);
  // (b) straight to an account, without a document: the bank fee to 6314 …
  const fee = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: feeTx, allocations: [{type: 'bank_fee', account: '6314'}]});
  assert.equal(fee.reconciled, true, JSON.stringify(fee));
  assert.deepEqual(fee.posted.map((e) => [e.account, Number(e.debit), Number(e.credit)]).sort(), [['2711', 0, 0.5], ['6314', 0.5, 0]].sort());
  // … and the 500 € received as a capital contribution: D 2711, K 3011.
  const cap = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: capTx, allocations: [{type: 'account', account: '3011', note: 'Įstatinio kapitalo įnašas'}]});
  assert.equal(cap.reconciled, true, JSON.stringify(cap)); capEntry = cap.journal_entry_id;
  assert.deepEqual(cap.posted.map((e) => [e.account, Number(e.debit), Number(e.credit)]).sort(), [['2711', 500, 0], ['3011', 0, 500]].sort());
  const j = await journal();
  assert.equal(j.length, before + 3, 'three reconciliations – three entries'); assert.ok(j.every((e) => e.via === 'ai_connector'));
  assert.deepEqual((await tool(token, 'get_bank_transaction', {company: C, transaction_id: capTx})).reconciled_as, [{type: 'account', amount: '500.00', account: '3011', note: 'Įstatinio kapitalo įnašas'}]);
});

test('the trial balance and the journal show these entries; the bank account equals the statement', async () => {
  const b = await balance();
  assert.equal(Number(b['6312'].closing), 100); assert.equal(Number(b['6314'].closing), 0.5); assert.equal(Number(b['3011'].closing), -500); assert.equal(Number(b[PAY].closing), 0);
  // Only January's transactions are reconciled so far: −100 − 0.50 + 500.
  assert.equal(Number(b['2711'].debit), 500); assert.equal(Number(b['2711'].credit), 100.5); assert.equal(Number(b['2711'].closing), 399.5);
  const tb = await tool(token, 'trial_balance', {company: C, from: '2025-01-01', to: '2025-01-31'});
  assert.equal(tb.balanced, true); assert.match(tb.url, /#\/ataskaitos\/bandomasis$/);
  const list = await tool(token, 'list_journal_entries', {company: C, from: '2025-01-01', to: '2025-01-31'});
  assert.equal(list.entries.length, 4); assert.ok(list.entries.every((e) => e.via === 'ai_connector' && e.made_by === 'savininkas'));
  const only = await tool(token, 'list_journal_entries', {company: C, account: '3011'});
  assert.deepEqual(only.entries.map((e) => [e.entry_id, e.source]), [[capEntry, 'bank']]);
  assert.deepEqual(only.entries[0].lines.map((l) => [l.account, l.debit || `-${l.credit}`]).sort(), [['2711', '500.00'], ['3011', '-500.00']]);
});

test('a reconciliation is taken back by a reversal entry: the transaction is open again and can be reconciled anew', async () => {
  assert.match((await tool(token, 'undo_bank_reconciliation', {company: C, transaction_id: capTx, reason: 'ne'})).error, /bent 5/);
  assert.match((await tool(token, 'reverse_journal_entry', {company: C, entry_id: capEntry, reason: 'bandymas'})).error, /undo_bank_reconciliation/);
  const undo = await tool(token, 'undo_bank_reconciliation', {company: C, transaction_id: capTx, reason: 'Ne kapitalas, o paskola'});
  assert.equal(undo.undone, true, JSON.stringify(undo)); assert.deepEqual(undo.reversed_entries, [capEntry]);
  assert.equal((await tool(token, 'undo_bank_reconciliation', {company: C, transaction_id: capTx, reason: 'Ne kapitalas, o paskola'})).already_open, true);
  const b = await balance();
  assert.equal(Number(b['3011'].closing), 0); assert.equal(Number(b['3011'].debit), 500); assert.equal(Number(b['3011'].credit), 500, 'both the entry and its reversal stay in the ledger');
  const j = (await tool(token, 'list_journal_entries', {company: C, account: '3011'})).entries;
  assert.equal(j.length, 2); assert.equal(j.find((e) => e.entry_id === capEntry).reversed_by_entry, undo.reversal_entries[0]);
  const t = await tool(token, 'get_bank_transaction', {company: C, transaction_id: capTx});
  assert.notEqual(t.status, 'approved'); assert.equal(t.reconciled_as, undefined);
  // The audit log keeps what was removed.
  const log = (await coPool.query(`SELECT actor, details FROM audit_log WHERE action='recon.undo'`)).rows;
  assert.equal(log.length, 1); assert.equal(log[0].actor, 'ai_connector'); assert.equal(log[0].details.removed[0].accountCode, '3011');
  // Reconciled again, this time as it should be.
  const again = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: capTx, allocations: [{type: 'account', account: '3011', note: 'Įstatinio kapitalo įnašas'}]});
  assert.equal(again.reconciled, true, JSON.stringify(again)); assert.notEqual(again.journal_entry_id, capEntry);
  assert.equal(Number((await balance())['3011'].closing), -500);
});

test('a free journal entry: unbalanced or unknown accounts are refused; the same request posts once; a reversal takes it back', async () => {
  const lines = [{account: '2711', debit: '1000.00'}, {account: '3011', credit: '1000.00'}];
  const n = (await journal()).length;
  assert.match((await tool(token, 'post_journal_entry', {company: C, date: '2024-12-31', description: 'Pradiniai likučiai', lines: [{account: '2711', debit: '1000.00'}, {account: '3011', credit: '900.00'}]})).error, /nesubalansuotas.*skirtumas 100\.00/);
  assert.match((await tool(token, 'post_journal_entry', {company: C, date: '2024-12-31', description: 'Pradiniai likučiai', lines: [{account: '2711', debit: '10.00', credit: '10.00'}, {account: '3011'}]})).error, /arba debetą, arba kreditą/);
  assert.ok((await tool(token, 'post_journal_entry', {company: C, date: '2024-12-31', description: 'Pradiniai likučiai', lines: [{account: '9999', debit: '5.00'}, {account: '3011', credit: '5.00'}]})).error, 'an account that is not in the chart');
  assert.match((await tool(token, 'post_journal_entry', {company: C, date: '31.12.2024', description: 'x', lines})).error, /YYYY-MM-DD/);
  assert.equal((await journal()).length, n, 'nothing was posted by the refused calls');
  const made = await tool(token, 'post_journal_entry', {company: C, date: '2024-12-31', description: 'Pradiniai likučiai', kind: 'opening', lines, request_id: 'pradiniai-2024'});
  assert.equal(made.posted, true, JSON.stringify(made)); assert.equal(made.total, '1000.00'); assert.match(made.changed, /D 2711 1000\.00, K 3011 1000\.00/);
  const same = await tool(token, 'post_journal_entry', {company: C, date: '2024-12-31', description: 'Pradiniai likučiai', kind: 'opening', lines, request_id: 'pradiniai-2024'});
  assert.equal(same.already_posted, true); assert.equal(same.entry_id, made.entry_id);
  assert.equal((await journal()).length, n + 1);
  const row = (await journal()).find((e) => String(e.id) === made.entry_id);
  assert.equal(row.source_type, 'opening'); assert.equal(row.via, 'ai_connector');
  // Opening balances are before the period: the trial balance shows them as the opening balance, not as turnover.
  const b = await balance();
  assert.equal(Number(b['2711'].opening), 1000); assert.equal(Number(b['3011'].opening), -1000);
  // Without a request_id the entry's own content is the key.
  const adj = {company: C, date: '2025-01-20', description: 'Koregavimas', kind: 'adjustment', lines: [{account: '6312', debit: '7.00', counterparty: {name: 'UAB Naujas partneris', company_code: '300000009'}}, {account: PAY, credit: '7.00', counterparty: {name: 'UAB Naujas partneris', company_code: '300000009'}}]};
  const a1 = await tool(token, 'post_journal_entry', adj);
  assert.equal(a1.posted, true, JSON.stringify(a1)); assert.deepEqual(a1.counterparties_created, [{name: 'UAB Naujas partneris', company_code: '300000009'}]);
  assert.equal((await tool(token, 'post_journal_entry', adj)).already_posted, true);
  assert.equal((await coPool.query(`SELECT count(*)::int AS n FROM counterparties WHERE company_code='300000009'`)).rows[0].n, 1);
  // Reversal (storno): a mirror entry; twice does nothing.
  const rev = await tool(token, 'reverse_journal_entry', {company: C, entry_id: a1.entry_id, reason: 'Įvesta per klaidą'});
  assert.equal(rev.reversed, true, JSON.stringify(rev)); assert.equal(rev.date, '2025-01-20');
  const rev2 = await tool(token, 'reverse_journal_entry', {company: C, entry_id: a1.entry_id, reason: 'Įvesta per klaidą'});
  assert.equal(rev2.already_reversed, true); assert.equal(rev2.reversal_entry_id, rev.reversal_entry_id);
  assert.match((await tool(token, 'post_journal_entry', adj)).message, /atšauktas.*request_id/s);
  assert.match((await tool(token, 'reverse_journal_entry', {company: C, entry_id: invoiceEntry, reason: 'bandymas'})).error, /undo_invoice_approval/);
  assert.equal(Number((await balance())['6312'].closing), 100);
});

test('the original is attached to the existing draft or document – no second inbox entry', async () => {
  const {default: PDFDocument} = await import('pdfkit');
  const pdf = (text) => new Promise((resolve) => { const d = new PDFDocument(); const parts = []; d.on('data', (c) => parts.push(c)); d.on('end', () => resolve(Buffer.concat(parts))); d.text(text); d.end(); });
  const d = await tool(token, 'create_invoice_draft', {company: C, register: 'purchase', counterparty: {name: 'UAB Tiekimas', company_code: '300000002'}, number: 'TK-002', issue_date: '2025-01-20', lines: [{description: 'Paslaugos', unit_price: '30.00'}]});
  const docs = async () => (await owner.get(`${co.url}api/documents?limit=200`)).body.items.length;
  const n = await docs();
  const file = await pdf('Saskaita TK-002');
  const att = await tool(token, 'attach_file_to_document', {company: C, document_id: d.document_id, file_name: '2025-01-20 TK-002.pdf', content_base64: file.toString('base64')});
  assert.equal(att.attached, true, JSON.stringify(att)); assert.equal(att.version, 1); assert.match(att.url, /#\/dokumentai\/\d+$/);
  assert.equal(await docs(), n, 'no new document');
  const shown = await tool(token, 'get_draft', {company: C, document_id: d.document_id});
  assert.equal(shown.original_attached, true); assert.equal(shown.files[0].name, '2025-01-20 TK-002.pdf'); assert.equal(shown.draft.number, 'TK-002', 'the draft is not re-read from the file');
  assert.equal((await tool(token, 'attach_file_to_document', {company: C, document_id: d.document_id, file_name: 'kitas vardas.pdf', content_base64: file.toString('base64')})).already_attached, true);
  // A registered document that has no original yet receives it through a one-time address.
  const big = await tool(token, 'attach_file_to_document', {company: C, document_id: docId, file_name: 'TK-001.pdf'});
  assert.ok(big.upload_url.startsWith(`${base}/mcp/upload/`), JSON.stringify(big));
  const sent = await put(big.upload_url, await pdf('Saskaita TK-001'));
  assert.equal(sent.status, 200, JSON.stringify(sent.body)); assert.equal(sent.body.attached, true); assert.equal(sent.body.document_id, docId);
  assert.equal((await put(big.upload_url, file)).status, 410, 'the address works once');
  assert.equal(await docs(), n);
  // Its original is evidence now: it is not replaced.
  assert.match((await tool(token, 'attach_file_to_document', {company: C, document_id: docId, file_name: 'TK-001 kitas.pdf', content_base64: (await pdf('Kitas')).toString('base64')})).error, /originalas nekeičiamas/);
  assert.match((await tool(token, 'attach_file_to_document', {company: C, document_id: docId, file_name: 'be-pletinio', content_base64: 'AAAA'})).error, /plėtiniu/);
  assert.match((await tool(token, 'attach_file_to_document', {company: C, document_id: '999999', file_name: 'a.pdf', content_base64: 'AAAA'})).error, /nerastas/);
  assert.ok((await tool(token, 'attach_file_to_document', {company: C, document_id: d.document_id, file_name: 'programa.exe', content_base64: Buffer.from('MZ\x90\x00 not a document').toString('base64')})).error, 'the program\'s own file checks apply');
  // A draft that should not be there is removed; the ledger is not touched.
  const j = (await journal()).length;
  const del = await tool(token, 'delete_draft', {company: C, document_id: d.document_id});
  assert.equal(del.deleted, true, JSON.stringify(del));
  assert.equal((await tool(token, 'delete_draft', {company: C, document_id: d.document_id})).already_deleted, true);
  assert.equal((await tool(token, 'list_inbox', {company: C})).documents.some((x) => x.id === d.document_id), false);
  assert.match((await tool(token, 'delete_draft', {company: C, document_id: docId})).error, /undo_invoice_approval/);
  assert.equal((await journal()).length, j);
});

test('a registered invoice is taken back: first its payment, then the invoice returns to the inbox as a draft', async () => {
  assert.match((await tool(token, 'undo_invoice_approval', {company: C, invoice_id: invoiceId, reason: 'Ne ta sąskaita'})).error, /apmokėjim|mokėjimas/i);
  assert.equal((await tool(token, 'undo_bank_reconciliation', {company: C, transaction_id: payTx, reason: 'Sąskaita registruota klaidingai'})).undone, true);
  assert.deepEqual((await tool(token, 'list_open_invoices', {company: C})).invoices.map((i) => i.unpaid), ['100.00'], 'unpaid again');
  const undo = await tool(token, 'undo_invoice_approval', {company: C, document_id: docId, reason: 'Ne ta sąskaita'});
  assert.equal(undo.undone, true, JSON.stringify(undo)); assert.equal(undo.document_id, docId); assert.match(undo.url, /#\/deze\/\d+$/);
  assert.equal((await tool(token, 'undo_invoice_approval', {company: C, invoice_id: invoiceId, reason: 'Ne ta sąskaita'})).already_undone, true);
  assert.equal((await tool(token, 'undo_invoice_approval', {company: C, document_id: docId, reason: 'Ne ta sąskaita'})).already_undone, true);
  const b = await balance();
  assert.equal(b['6312'] ? Number(b['6312'].closing) : 0, 0); assert.equal(b[PAY] ? Number(b[PAY].closing) : 0, 0);
  const log = (await coPool.query(`SELECT actor, details->>'number' AS number FROM audit_log WHERE action='invoice.delete'`)).rows;
  assert.deepEqual(log, [{actor: 'ai_connector', number: 'TK-001'}]);
  // The draft is back with what was entered, and is approved again.
  const back = await tool(token, 'get_draft', {company: C, document_id: docId});
  assert.equal(back.draft.number, 'TK-001'); assert.deepEqual(back.draft.lines.map((l) => l.account), ['6312', '6312']); assert.equal(back.original_attached, true);
  const ok = await tool(token, 'approve_draft', {company: C, document_id: docId});
  assert.equal(ok.approved, true, JSON.stringify(ok)); assert.notEqual(ok.invoice_id, invoiceId);
  assert.equal((await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: payTx, allocations: [{type: 'invoice', invoice_id: ok.invoice_id, amount: '100.00'}]})).reconciled, true);
});

test('the program\'s own rules hold: a locked period, and the role the person has in the company', async () => {
  // Locked through January: nothing is posted, reconciled or taken back there.
  assert.equal((await owner.post(`${co.url}api/settings/lock-period`, {lockedThrough: '2025-01-31'})).status, 200);
  const n = (await journal()).length;
  assert.match((await tool(token, 'post_journal_entry', {company: C, date: '2025-01-25', description: 'Vėluojantis įrašas', lines: [{account: '6312', debit: '1.00'}, {account: PAY, credit: '1.00'}]})).error, /užrakint|locked/i);
  assert.match((await tool(token, 'undo_bank_reconciliation', {company: C, transaction_id: feeTx, reason: 'Bandymas užrakintame laikotarpyje'})).error, /užrakint/);
  const d = await tool(token, 'create_invoice_draft', {company: C, register: 'purchase', counterparty: {name: 'UAB Tiekimas', company_code: '300000002'}, number: 'TK-003', issue_date: '2025-01-28', lines: [{description: 'Paslaugos', unit_price: '10.00'}]});
  await tool(token, 'update_draft', {company: C, document_id: d.document_id, set_account_for_all_lines: '6312'});
  const no = await tool(token, 'approve_draft', {company: C, document_id: d.document_id});
  assert.equal(no.approved, false); assert.ok(no.problems.some((p) => /užrakint/.test(p.message)), JSON.stringify(no.problems));
  assert.equal((await journal()).length, n);
  // After the lock the same tools work.
  const marTx = (await txByAmount(1)).id;
  assert.equal((await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: marTx, allocations: [{type: 'account', account: '5802', note: 'Banko palūkanos'}]})).reconciled, true);
  // A person with read-only rights reads through the connector and writes nothing.
  assert.equal((await owner.post(`/api/account/companies/${co.id}/members`, {email: 'ziuretoja@test.lt', role: 'readonly'})).status, 200);
  const viewer = browser(); await viewer.signIn('ziuretoja@test.lt');
  const vt = (await connect(viewer)).tokens.access_token;
  assert.ok((await tool(vt, 'trial_balance', {company: C})).accounts.length > 0); assert.ok((await tool(vt, 'list_accounts', {company: C})).count > 50);
  assert.equal((await tool(vt, 'get_draft', {company: C, document_id: d.document_id})).draft.number, 'TK-003');
  const m = (await journal()).length;
  for (const [name, args] of [['update_draft', {document_id: d.document_id, number: 'X-1'}], ['approve_draft', {document_id: docId}], ['delete_draft', {document_id: d.document_id}],
    ['post_journal_entry', {date: '2025-03-10', description: 'Bandymas', lines: [{account: '6312', debit: '1.00'}, {account: PAY, credit: '1.00'}]}],
    ['reconcile_bank_transaction', {transaction_id: (await txByAmount(2)).id, allocations: [{type: 'account', account: '5802', note: 'Kita'}]}], ['undo_bank_reconciliation', {transaction_id: marTx, reason: 'Bandymas be teisių'}],
    ['reverse_journal_entry', {entry_id: String((await journal())[0].id), reason: 'Bandymas'}], ['attach_file_to_document', {document_id: d.document_id, file_name: 'a.pdf'}]]) {
    const r = await tool(vt, name, {company: C, ...args});
    assert.ok(r.error, `${name} must be refused for a read-only person: ${JSON.stringify(r)}`);
  }
  assert.equal((await journal()).length, m); assert.equal((await tool(token, 'get_draft', {company: C, document_id: d.document_id})).draft.number, 'TK-003');
  // An accountant may do the bookkeeping.
  assert.equal((await owner.post(`/api/account/companies/${co.id}/members`, {email: 'buhaltere@test.lt', role: 'accountant'})).status, 200);
  const book = browser(); await book.signIn('buhaltere@test.lt');
  const bt = (await connect(book)).tokens.access_token;
  const e = await tool(bt, 'post_journal_entry', {company: C, date: '2025-03-10', description: 'Buhalterės įrašas', lines: [{account: '6312', debit: '1.00'}, {account: PAY, credit: '1.00'}]});
  assert.equal(e.posted, true, JSON.stringify(e));
  assert.equal((await tool(token, 'list_journal_entries', {company: C, from: '2025-03-10', to: '2025-03-10'})).entries[0].made_by, 'buhaltere');
});

test('what a person does in the program itself is not marked as the connector\'s', async () => {
  const r = await owner.post(`${co.url}api/journal`, {date: '2025-03-12', description: 'Žmogaus įrašas', lines: [{account: '6312', debit: '2.00'}, {account: PAY, credit: '2.00'}]});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = (await journal()).find((e) => String(e.id) === String(r.body.id));
  assert.equal(row.via, null);
  assert.equal((await coPool.query(`SELECT actor FROM audit_log WHERE action='journal.manual' ORDER BY id DESC LIMIT 1`)).rows[0].actor, 'user');
  // A person takes a reconciliation back in the program: the same route the connector uses.
  const undone = await owner.post(`${co.url}api/bank/transactions/${feeTx}/undo`, {reason: 'Tikrinu mygtuką'});
  assert.equal(undone.status, 409, 'January is locked for a person too');
});

test('several invoices with one payment, one invoice with several payments, and a sales invoice issued, paid and annulled', async () => {
  const st = await tool(token, 'import_bank_statement', {iban: IBAN, period_from: '2025-05-01', period_to: '2025-05-31', opening_balance: '455.50', closing_balance: '445.50', transactions: [
    {date: '2025-05-05', amount: '-50.00', counterparty: 'UAB Tiekimas', purpose: 'Už sąskaitas'}, {date: '2025-05-06', amount: '-25.00', counterparty: 'UAB Dalimis', purpose: 'Dalinis mokėjimas'},
    {date: '2025-05-20', amount: '-15.00', counterparty: 'UAB Dalimis', purpose: 'Likutis'}, {date: '2025-05-25', amount: '80.00', counterparty: 'UAB Pirkėjas', purpose: 'Už paslaugas'}]});
  assert.equal(st.error, undefined, st.error); assert.equal(st.balance_check, 'ok');
  const purchase = async (supplier, code, number, price) => {
    const d = await tool(token, 'create_invoice_draft', {company: C, register: 'purchase', counterparty: {name: supplier, company_code: code}, number, issue_date: '2025-05-02', lines: [{description: 'Projektas QX-18', unit_price: price}]});
    await tool(token, 'update_draft', {company: C, document_id: d.document_id, set_account_for_all_lines: '6312'});
    const ok = await tool(token, 'approve_draft', {company: C, document_id: d.document_id});
    assert.equal(ok.approved, true, JSON.stringify(ok));
    return ok.invoice_id;
  };
  const a = await purchase('UAB Tiekimas', '300000002', 'TK-010', '30.00'), b = await purchase('UAB Tiekimas', '300000002', 'TK-011', '20.00'), parts = await purchase('UAB Dalimis', '300000004', 'DL-1', '40.00');
  // One payment for two invoices: the second part gets the rest.
  const both = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: (await txByAmount(-50)).id, allocations: [{type: 'invoice', invoice_id: a, amount: '30.00'}, {type: 'invoice', invoice_id: b}]});
  assert.equal(both.reconciled, true, JSON.stringify(both)); assert.match(both.changed, /TK-010 30\.00, sąskaita TK-011 20\.00/);
  // One invoice paid in two parts.
  const p1 = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: (await txByAmount(-25)).id, allocations: [{type: 'invoice', invoice_id: parts}]});
  assert.equal(p1.reconciled, true, JSON.stringify(p1));
  assert.deepEqual((await tool(token, 'list_open_invoices', {company: C, search: 'DL-1'})).invoices.map((i) => i.unpaid), ['15.00']);
  const p2 = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: (await txByAmount(-15)).id, allocations: [{type: 'invoice', invoice_id: parts}]});
  assert.equal(p2.reconciled, true, JSON.stringify(p2));
  assert.deepEqual((await tool(token, 'list_open_invoices', {company: C, register: 'purchase'})).invoices, []);
  // A sales invoice: the program gives it its number on approval; the payment received settles it.
  const s = await tool(token, 'create_invoice_draft', {company: C, register: 'sales', counterparty: {name: 'UAB Pirkėjas', company_code: '300000005'}, issue_date: '2025-05-10', lines: [{description: 'Konsultacijos', unit_price: '80.00'}]});
  assert.equal(s.error, undefined, s.error);
  let draft = await tool(token, 'get_draft', {company: C, document_id: s.document_id});
  if (!draft.ready_to_approve) draft = await tool(token, 'update_draft', {company: C, document_id: s.document_id, set_account_for_all_lines: (await tool(token, 'list_accounts', {company: C, type: 'revenue'})).accounts[0].code});
  assert.equal(draft.ready_to_approve, true, JSON.stringify(draft.problems));
  const sale = await tool(token, 'approve_draft', {company: C, document_id: s.document_id});
  assert.equal(sale.approved, true, JSON.stringify(sale)); assert.equal(sale.register, 'sales'); assert.match(sale.number, /\d/); assert.match(sale.url, /#\/pardavimai\/s\/\d+$/);
  const inTx = (await txByAmount(80)).id;
  assert.match((await tool(token, 'get_bank_transaction', {company: C, transaction_id: inTx})).suggestion.explanation, /./);
  assert.equal((await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: inTx, allocations: [{type: 'invoice', invoice_id: sale.invoice_id}]})).reconciled, true);
  // Annulled only after its payment is taken back; the number stays.
  assert.ok((await tool(token, 'undo_invoice_approval', {company: C, invoice_id: sale.invoice_id, reason: 'Išrašyta per klaidą'})).error);
  assert.equal((await tool(token, 'undo_bank_reconciliation', {company: C, transaction_id: inTx, reason: 'Sąskaita anuliuojama'})).undone, true);
  const ann = await tool(token, 'undo_invoice_approval', {company: C, invoice_id: sale.invoice_id, reason: 'Išrašyta per klaidą'});
  assert.equal(ann.undone, true, JSON.stringify(ann)); assert.match(ann.changed, /anuliuota/);
  assert.equal((await tool(token, 'undo_invoice_approval', {company: C, invoice_id: sale.invoice_id, reason: 'Išrašyta per klaidą'})).already_undone, true);
  // The money received then is an advance until an invoice exists.
  const adv = await tool(token, 'reconcile_bank_transaction', {company: C, transaction_id: inTx, allocations: [{type: 'advance', counterparty: {name: 'UAB Pirkėjas', company_code: '300000005'}}]});
  assert.equal(adv.reconciled, true, JSON.stringify(adv));
  const tb = await tool(token, 'trial_balance', {company: C, from: '2025-01-01', to: '2025-12-31'});
  assert.equal(tb.balanced, true);
  // Everything reconciled from the statements is on the bank's ledger account, cent for cent.
  const open = (await tool(token, 'list_bank_transactions', {company: C})).transactions.reduce((x, t) => x + Number(t.amount), 0);
  const bank = (await tool(token, 'trial_balance', {company: C, from: '2024-12-01', to: '2025-12-31'})).accounts.find((r) => r.code === '2711');
  assert.equal(Math.round((Number(bank.closing) + open) * 100), Math.round((445.5 + 1000) * 100), 'ledger + still open = statement closing (+ the opening entry posted by hand)');
});

test('an advance received is applied to the invoice issued later – once', async () => {
  // The 80 € received in May was registered as an advance from UAB Pirkėjas (previous test).
  const list = await tool(token, 'list_advances', {company: C});
  assert.deepEqual(list.advances.map((x) => [x.counterparty, x.direction, x.amount, x.left]), [['UAB Pirkėjas', 'received by the company', '80.00', '80.00']]);
  const advId = list.advances[0].advance_id;
  const s = await tool(token, 'create_invoice_draft', {company: C, register: 'sales', counterparty: {name: 'UAB Pirkėjas', company_code: '300000005'}, issue_date: '2025-06-02', lines: [{description: 'Konsultacijos', unit_price: '50.00'}]});
  let d = await tool(token, 'get_draft', {company: C, document_id: s.document_id});
  if (!d.ready_to_approve) d = await tool(token, 'update_draft', {company: C, document_id: s.document_id, set_account_for_all_lines: (await tool(token, 'list_accounts', {company: C, type: 'revenue'})).accounts[0].code});
  const sale = await tool(token, 'approve_draft', {company: C, document_id: s.document_id});
  assert.equal(sale.approved, true, JSON.stringify(sale));
  assert.match((await tool(token, 'apply_advance', {company: C, advance_id: advId, invoice_id: sale.invoice_id, amount: '60.00'})).error, /neviršyti/);
  const n = (await journal()).length;
  const ap = await tool(token, 'apply_advance', {company: C, advance_id: advId, invoice_id: sale.invoice_id});
  assert.equal(ap.applied, true, JSON.stringify(ap)); assert.equal(ap.advance_left, '30.00'); assert.equal(ap.invoice_unpaid, '0.00'); assert.match(ap.url, /#\/bankas\/avansai$/);
  const again = await tool(token, 'apply_advance', {company: C, advance_id: advId, invoice_id: sale.invoice_id});
  assert.equal(again.already_applied, true);
  const j = await journal();
  assert.equal(j.length, n + 1, 'applied twice – posted once'); assert.equal(j[0].via, 'ai_connector');
  assert.deepEqual((await tool(token, 'list_advances', {company: C})).advances.map((x) => x.left), ['30.00']);
  assert.deepEqual((await tool(token, 'list_open_invoices', {company: C, register: 'sales'})).invoices, []);
  // A purchase invoice cannot take an advance that was received.
  const pur = await tool(token, 'create_invoice_draft', {company: C, register: 'purchase', counterparty: {name: 'UAB Tiekimas', company_code: '300000002'}, number: 'TK-020', issue_date: '2025-06-03', lines: [{description: 'Projektas QX-19', unit_price: '5.00'}]});
  await tool(token, 'update_draft', {company: C, document_id: pur.document_id, set_account_for_all_lines: '6312'});
  const bought = await tool(token, 'approve_draft', {company: C, document_id: pur.document_id});
  assert.match((await tool(token, 'apply_advance', {company: C, advance_id: advId, invoice_id: bought.invoice_id})).error, /kryptis/);
  const viewer = browser(); await viewer.signIn('ziuretoja@test.lt');
  const vt = (await connect(viewer)).tokens.access_token;
  assert.equal((await tool(vt, 'list_advances', {company: C})).advances.length, 1);
  assert.match((await tool(vt, 'apply_advance', {company: C, advance_id: advId, invoice_id: bought.invoice_id})).error, /peržiūros teises/);
});

test('the year is closed the program\'s own way: closing entry, result to retained earnings, each once, and taken back by a reversal', async () => {
  const before = await tool(token, 'year_end_status', {company: C, year: 2025});
  assert.equal(before.closed, false); assert.ok(before.income_and_expense_accounts_open >= 2); assert.equal(before.result_transferred, false);
  const result = before.result;
  assert.ok(before.open_accounts.some((x) => x.code === '6312'));
  assert.match((await tool(token, 'close_year', {company: C, year: 2025, step: 'transfer'})).error, /Pirmiausia uždarykite/);
  assert.match((await tool(token, 'close_year', {company: C, year: 1999, step: 'close'})).error, /metus/);
  const n = (await journal()).length;
  const closed = await tool(token, 'close_year', {company: C, year: 2025, step: 'close'});
  assert.equal(closed.done, true, JSON.stringify(closed)); assert.equal(closed.closed, true); assert.equal(closed.income_and_expense_accounts_open, 0); assert.match(closed.url, /#\/metu-uzdarymas$/);
  assert.equal(closed.left_in_current_result_account, result);
  assert.equal((await tool(token, 'close_year', {company: C, year: 2025, step: 'close'})).already_done, true);
  const moved = await tool(token, 'close_year', {company: C, year: 2025, step: 'transfer'});
  assert.equal(moved.done, true, JSON.stringify(moved)); assert.equal(moved.result_transferred, true); assert.equal(moved.left_in_current_result_account, '0.00');
  assert.equal((await tool(token, 'close_year', {company: C, year: 2025, step: 'transfer'})).already_done, true);
  const j = await journal();
  assert.equal(j.length, n + 2);
  assert.deepEqual(j.slice(0, 2).map((e) => [e.source_type, String(e.entry_date).slice(0, 10), e.via]), [['year_transfer', '2026-01-01', 'ai_connector'], ['year_close', '2025-12-31', 'ai_connector']]);
  // The program itself now holds the year closed: classes 5 and 6 are at zero at the year's end.
  const tb = await tool(token, 'trial_balance', {company: C, from: '2025-01-01', to: '2025-12-31'});
  assert.equal(tb.balanced, true);
  assert.ok(tb.accounts.filter((r) => /^[56]/.test(r.code)).every((r) => Number(r.closing) === 0));
  // A document registered late in the closed year is picked up by closing again.
  const late = await tool(token, 'post_journal_entry', {company: C, date: '2025-12-30', description: 'Vėlesnis sąnaudų įrašas', lines: [{account: '6312', debit: '10.00'}, {account: PAY, credit: '10.00'}]});
  assert.equal(late.posted, true, JSON.stringify(late));
  assert.equal((await tool(token, 'year_end_status', {company: C, year: 2025})).income_and_expense_accounts_open, 1);
  assert.equal((await tool(token, 'close_year', {company: C, year: 2025, step: 'close'})).done, true);
  const supp = await tool(token, 'close_year', {company: C, year: 2025, step: 'transfer'});
  assert.equal(supp.done, true); assert.match(supp.changed, /papildomas perkėlimas/);
  // Taken back with a reversal: the year is open again.
  const back = await tool(token, 'reverse_journal_entry', {company: C, entry_id: supp.journal_entry_id, reason: 'Ataskaitos dar nepatvirtintos'});
  assert.equal(back.reversed, true, JSON.stringify(back));
  const open = await tool(token, 'year_end_status', {company: C, year: 2025});
  assert.equal(open.result_transferred, false); assert.equal(open.left_in_current_result_account, '-10.00', 'what the reversed transfer had moved is back');
  // … and can be transferred again.
  assert.equal((await tool(token, 'close_year', {company: C, year: 2025, step: 'transfer'})).done, true);
});
