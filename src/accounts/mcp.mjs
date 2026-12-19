// The connector for AI assistants (Model Context Protocol, Streamable HTTP, at /mcp).
//   * The assistant acts as the person who approved the connection (src/accounts/oauth.mjs): it sees that person's
//     companies and has that person's role in each.
//   * Every tool goes through the company application's own API – the same validation, permissions, locked periods
//     and audit log as a click in the program; what is written there is marked as made through the connector.
//   * Filing tools (this file) bring documents in: statements are imported for reconciliation and invoices arrive
//     as drafts. Bookkeeping tools (mcp-ledger.mjs) finish the work: accounts on a draft, approval, bank
//     reconciliation, journal entries, trial balance, and taking each of these back.
//   * A statement is filed by the IBAN it belongs to: the company is found among the person's companies, and a
//     statement is never filed into a company that does not have that bank account.
import crypto from 'node:crypto';
import {Readable} from 'node:stream';
import {AppError} from '../db.mjs';
import {SECURITY_HEADERS} from '../http.mjs';
import {originOf} from './oauth.mjs';
import {runVia, VIA_AI} from '../lib/via.mjs';
import {LEDGER_TOOLS, ledgerTools} from './mcp-ledger.mjs';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY = 6 * 1024 * 1024, MAX_RESULT_CHARS = 120000;
const CORS = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Expose-Headers': 'WWW-Authenticate'};
const s = (v, n = 300) => (v === null || v === undefined ? '' : String(v).trim().slice(0, n));
const fold = (v) => String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const normIban = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UPLOAD_MINUTES = 15;
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

class ToolError extends Error {}
const fail = (message, status) => { const e = new ToolError(message); if (status) e.status = status; throw e; };

const INSTRUCTIONS = `Apskaita – an accounting program for Lithuanian companies. The person may keep several companies; every tool works on one of them. Through this connector the bookkeeping can be done to the end: documents are filed, drafts are completed and approved, the bank is reconciled, journal entries are posted and checked.
Filing
- Start with list_companies: it gives each company's name, company code, VAT code and bank accounts (IBAN). Use them to decide which company a document belongs to; when it is not clear, ask the person – never guess.
- When a document belongs to a company the person does not have yet, say so and ask whether to create it. Only after a clear yes call create_company, then file the document.
- A bank statement: read it, then call import_bank_statement with the statement's own IBAN and its period. The server finds the company by that IBAN and refuses a statement whose account is not registered in the company.
- When you hold the file itself and can run shell commands that reach this server's host, prefer request_file_upload: it gives a one-time address to send the original file to, and the program reads it with its own reader and keeps the original. Otherwise read the document yourself and use the tools below.
- An invoice: call create_invoice_draft, then attach_file_to_document with the same document_id to keep the original with it (not request_file_upload – that would make a second inbox entry).
Bookkeeping
- These tools WRITE TO THE GENERAL LEDGER: approve_draft, post_journal_entry, reconcile_bank_transaction, apply_advance, close_year, and the three that take entries back – undo_invoice_approval, reverse_journal_entry, undo_bank_reconciliation. All other tools read, file documents or change drafts, and post nothing.
- A draft: get_draft shows its lines and the problems that block approval; choose accounts from list_accounts (never invent a code) with update_draft; then approve_draft. If problems are left, nothing is approved and they are listed.
- A bank transaction: get_bank_transaction, then reconcile_bank_transaction – with a registered invoice (list_open_invoices), or straight to a ledger account when there is no document (bank fee, capital contribution, loan). Approve the invoice first, then reconcile its payment.
- Money received or paid before the invoice exists is reconciled as an advance; when the invoice is registered, apply_advance settles it (list_advances).
- The end of a financial year: year_end_status, then close_year (not a free entry – the program must know the year is closed).
- A free entry (opening balances, corrections): post_journal_entry. Money that passed through the bank is reconciled, not posted by hand – otherwise it is counted twice.
- Check the result: trial_balance and list_journal_entries; the bank account's closing balance must equal the statement's.
- The rules are the program's own: the person's role in the company, locked periods, balanced entries, duplicate checks. A refusal says why – report it, do not work around it.
- Repeating a call is safe: nothing is posted twice (the answer says "already …").
- Every entry made here is marked in the program's journal and audit log as made through the AI connector, on behalf of the person.
General
- Amounts are decimal strings with a dot ("1234.56"); dates are YYYY-MM-DD. Answer the person in Lithuanian unless they write in another language.
- After a change, tell the person what changed and where to find it in the program (each result carries a link).`;


const companyArg = {type: 'string', description: 'The company: its slug, name or company code from list_companies.'};
const TOOLS = [
  {name: 'list_companies', title: 'Įmonių sąrašas',
    description: 'The person\'s companies with what identifies each: name, company code, VAT code, bank accounts (IBAN, currency) and the person\'s role. Call this first to decide which company a document belongs to.',
    inputSchema: {type: 'object', properties: {}, additionalProperties: false}, annotations: {readOnlyHint: true, openWorldHint: false}},
  {name: 'create_company', title: 'Nauja įmonė',
    description: `Creates a new company for the person (they become its administrator) with its own empty books, and fills in what is known: company code, VAT code, address, bank account. Call it ONLY after the person has clearly agreed to create this very company in this conversation – never because a document merely names a company you do not find. Check list_companies first: a company with the same code or name is not created twice.`,
    inputSchema: {type: 'object', properties: {
      name: {type: 'string', description: 'The company\'s name as it should appear, e.g. "UAB Pavyzdys".'},
      company_code: {type: 'string', description: 'Lithuanian company code, 7–9 digits.'},
      vat_code: {type: 'string', description: 'VAT payer code (LT + 9 or 12 digits). Give it only when the company is a VAT payer.'},
      address: {type: 'string'},
      iban: {type: 'string', description: 'The company\'s bank account, if known – registered so that its statements can be imported.'},
      bank_name: {type: 'string'},
      confirmed_by_person: {type: 'boolean', description: 'true only when the person said yes to creating this company.'},
    }, required: ['name', 'confirmed_by_person'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false}},
  {name: 'company_overview', title: 'Įmonės apžvalga',
    description: 'Key figures of one company: sales and payments received in the period, unpaid sales and purchase invoices, documents waiting for review, tax deadlines, unreconciled bank transactions.',
    inputSchema: {type: 'object', properties: {company: companyArg, from: {type: 'string', description: 'Period start, YYYY-MM-DD (default: first day of this month).'}, to: {type: 'string', description: 'Period end, YYYY-MM-DD (default: today).'}}, required: ['company'], additionalProperties: false},
    annotations: {readOnlyHint: true, openWorldHint: false}},
  {name: 'import_bank_statement', title: 'Banko išrašo įkėlimas',
    description: `Files a bank statement into the company that owns the account. Give the statement's own IBAN: the company is found by it (or checked against "company" when given).
Give the statement in ONE of two ways:
(a) content_text – the file's exact text when it is a text format (ISO 20022 camt.053 XML, SWIFT MT940, CSV) and small enough to pass whole;
(b) transactions – the rows you read from the statement (a PDF, a picture, a long file), with opening_balance and closing_balance exactly as printed. Include every row of the period, bank fees too; the server checks opening + incoming − outgoing = closing and marks the statement when it does not add up.
Give period_from and period_to as printed on the statement: gaps between statements are measured from them, not from the first and last row.
Rows already imported earlier are recognised and not added twice. The transactions then wait for reconciliation (reconcile_bank_transaction); the import itself posts nothing to the ledger.`,
    inputSchema: {type: 'object', properties: {
      company: {...companyArg, description: 'Optional. When omitted the company is found by the IBAN.'},
      iban: {type: 'string', description: 'The IBAN of the account the statement is for (not a counterparty\'s).'},
      file_name: {type: 'string', description: 'The original file name, if known.'},
      content_text: {type: 'string', description: 'The exact text of a camt.053 / MT940 / CSV file.'},
      transactions: {type: 'array', maxItems: 2000, items: {type: 'object', properties: {
        date: {type: 'string', description: 'Booking date, YYYY-MM-DD.'},
        amount: {type: 'string', description: 'Signed: positive – money received, negative – money paid out. E.g. "-125.40".'},
        counterparty: {type: 'string', description: 'The payer or the payee.'},
        counterparty_iban: {type: 'string'},
        purpose: {type: 'string', description: 'Payment purpose / details as printed.'},
        transaction_id: {type: 'string', description: 'The bank\'s own transaction reference, when printed.'},
      }, required: ['date', 'amount'], additionalProperties: false}},
      opening_balance: {type: 'string', description: 'Balance at the start of the period, as printed.'},
      closing_balance: {type: 'string', description: 'Balance at the end of the period, as printed.'},
      period_from: {type: 'string', description: 'First day the statement covers, YYYY-MM-DD.'}, period_to: {type: 'string', description: 'Last day the statement covers, YYYY-MM-DD.'},
    }, required: ['iban'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}},
  {name: 'request_file_upload', title: 'Originalaus failo įkėlimas',
    description: `Gives a one-time address (valid 15 minutes) to send an ORIGINAL file to one company: a bank statement (camt.053 XML, MT940, CSV, XLSX, PDF) or an invoice (PDF, picture, XML). Use it when you have the file on disk and can make an HTTP request to this server, e.g. curl -sS -T "<file>" "<upload_url>". The program then reads the file with its own reader and keeps it as the original: a statement is imported into the bank section, an invoice goes to the document inbox to be read and reviewed.
Decide the company first (list_companies). For a statement give its IBAN when you know it: it must be an account of that company. If you cannot reach the server, do not ask the person to upload by hand – use import_bank_statement or create_invoice_draft instead.`,
    inputSchema: {type: 'object', properties: {company: companyArg, kind: {type: 'string', enum: ['bank_statement', 'invoice']}, file_name: {type: 'string', description: 'The file\'s name with its extension, e.g. "2026-11 Swedbank.xml".'},
      iban: {type: 'string', description: 'Statement only: the IBAN of the account the statement is for.'}}, required: ['company', 'kind', 'file_name'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false}},
  {name: 'add_bank_account', title: 'Nauja banko sąskaita',
    description: 'Registers a bank account (IBAN) in a company, so that its statements can be imported. Only the company\'s administrator may do this. Ask the person before adding an account you only inferred from a document.',
    inputSchema: {type: 'object', properties: {company: companyArg, iban: {type: 'string'}, name: {type: 'string', description: 'How the account is called in the program, e.g. "Swedbank EUR".'}, bank_name: {type: 'string'}, currency: {type: 'string', description: 'ISO code, default EUR.'}},
      required: ['company', 'iban'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}},
  {name: 'list_bank_transactions', title: 'Banko operacijos',
    description: 'Bank transactions of a company, newest first, with the reconciliation status of each. status "open" lists those still waiting to be reconciled.',
    inputSchema: {type: 'object', properties: {company: companyArg, status: {type: 'string', description: '"open" (default) or empty for all.'}, from: {type: 'string'}, to: {type: 'string'}, search: {type: 'string', description: 'Part of the counterparty\'s name or the purpose.'}, limit: {type: 'integer', minimum: 1, maximum: 200}},
      required: ['company'], additionalProperties: false}, annotations: {readOnlyHint: true, openWorldHint: false}},
  {name: 'create_invoice_draft', title: 'Sąskaitos juodraštis',
    description: `Creates a draft invoice in a company from what you read in a document: register "purchase" – a supplier's invoice the company received; "sales" – an invoice the company issues to a customer (its number is assigned by the program on approval).
The draft appears in the program's document inbox and posts nothing to the ledger; it is posted only when approved (approve_draft, or by the person in the program). The original file is not attached by this tool – attach it with attach_file_to_document.
Before calling, make sure the company is the buyer (purchase) or the seller (sales) on the document: compare its company code or VAT code with list_companies.`,
    inputSchema: {type: 'object', properties: {
      company: companyArg, register: {type: 'string', enum: ['purchase', 'sales']},
      counterparty: {type: 'object', description: 'The other party: the supplier (purchase) or the customer (sales).', properties: {name: {type: 'string'}, company_code: {type: 'string'}, vat_code: {type: 'string'}, address: {type: 'string'}, country: {type: 'string', description: 'ISO 2-letter code, default LT.'}, iban: {type: 'string'}}, required: ['name'], additionalProperties: false},
      series: {type: 'string', description: 'Purchase: the series printed on the supplier\'s invoice, if any.'}, number: {type: 'string', description: 'Purchase: the number printed on the supplier\'s invoice.'},
      issue_date: {type: 'string', description: 'YYYY-MM-DD'}, due_date: {type: 'string', description: 'YYYY-MM-DD'},
      currency: {type: 'string', description: 'Purchase only; default EUR.'},
      lines: {type: 'array', minItems: 1, maxItems: 300, items: {type: 'object', properties: {
        description: {type: 'string'}, quantity: {type: 'string', description: 'Default "1".'}, unit: {type: 'string', description: 'Default "vnt."'},
        unit_price: {type: 'string', description: 'Price per unit without VAT.'}, discount_percent: {type: 'string'},
        vat_rate: {type: 'string', description: 'VAT rate in percent as printed, e.g. "21", "9", "5", "0". Omit when the seller is not a VAT payer.'},
      }, required: ['description', 'unit_price'], additionalProperties: false}},
      notes: {type: 'string'},
    }, required: ['company', 'register', 'counterparty', 'lines'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false}},
  {name: 'list_inbox', title: 'Dokumentų dėžutė',
    description: 'Documents and invoice drafts of a company that wait for review or are being read, with their status and the first problem found.',
    inputSchema: {type: 'object', properties: {company: companyArg, limit: {type: 'integer', minimum: 1, maximum: 200}}, required: ['company'], additionalProperties: false},
    annotations: {readOnlyHint: true, openWorldHint: false}},
  {name: 'search', title: 'Paieška',
    description: 'Searches one company: invoices, counterparties, documents, bank transactions – by a number, a name or an amount.',
    inputSchema: {type: 'object', properties: {company: companyArg, query: {type: 'string', minLength: 2}}, required: ['company', 'query'], additionalProperties: false},
    annotations: {readOnlyHint: true, openWorldHint: false}},
];

const ALL_TOOLS = [...TOOLS, ...LEDGER_TOOLS];

/** A request and a response for the company application, made here rather than received from the network. */
function internalRequest(method, url, {json, files, fields} = {}) {
  const headers = {host: 'mcp.internal'};
  let body = Buffer.alloc(0);
  if (files) {
    const boundary = `----mcp${crypto.randomBytes(12).toString('hex')}`;
    const parts = [];
    for (const [k, v] of Object.entries(fields || {})) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    for (const f of files) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${String(f.name).replace(/["\r\n]/g, '_')}"\r\nContent-Type: ${f.mime || 'application/octet-stream'}\r\n\r\n`), f.buffer, Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    body = Buffer.concat(parts);
    headers['content-type'] = `multipart/form-data; boundary=${boundary}`;
  } else if (json !== undefined) { body = Buffer.from(JSON.stringify(json)); headers['content-type'] = 'application/json'; }
  headers['content-length'] = String(body.length);
  const req = Readable.from(body.length ? [body] : []);
  req.method = method; req.url = url; req.headers = headers;
  return req;
}
function internalResponse() {
  const chunks = [];
  const res = {statusCode: 200, headersSent: false, writableEnded: false, headers: {},
    setHeader(k, v) { res.headers[k.toLowerCase()] = v; }, getHeader: (k) => res.headers[k.toLowerCase()], removeHeader(k) { delete res.headers[k.toLowerCase()]; },
    writeHead(status, h = {}) { res.statusCode = status; res.headersSent = true; for (const [k, v] of Object.entries(h)) res.headers[k.toLowerCase()] = v; return res; },
    write(c) { if (c) chunks.push(Buffer.from(c)); return true; },
    end(c) { if (c) chunks.push(Buffer.from(c)); res.writableEnded = true; res.headersSent = true; },
    on() { return res; }, once() { return res; }, emit() { return false; },
    body: () => Buffer.concat(chunks)};
  return res;
}

export function createMcp({pool, config, oauth, companiesOf, membership, appFor, createCompany, audit, log = console, now = () => new Date()}) {
  // ---------------------------------------------------------------- the company application, called in-process
  async function call(user, c, method, url, body) {
    let entry;
    try { entry = await appFor(c); } catch (e) { log.error?.(`[mcp] /c/${c.slug}/ nepaleista: ${e.message}`); fail(`Įmonės „${c.name}“ duomenų bazė šiuo metu nepasiekiama. Pabandykite po minutės.`); }
    entry.lastUsed = Date.now();
    const req = internalRequest(method, url, body), res = internalResponse();
    const csrf = crypto.randomBytes(12).toString('hex');
    req.headers['x-csrf-token'] = csrf;
    req.accountUser = {email: user.email, name: user.name, role: c.role, csrf};
    req.accountUsers = entry.users;
    // Whatever the application writes inside this call (journal entries, audit log) is marked as made through the connector.
    await runVia(VIA_AI, () => entry.app.handle(req, res));
    let data = null;
    try { data = JSON.parse(res.body().toString('utf8')); } catch { /* not JSON */ }
    if (res.statusCode >= 400) fail(data?.error ? `${data.error}${data.issues?.length ? ' ' + data.issues.map((i) => i.message).slice(0, 5).join(' ') : ''}` : `Programa atsakė klaida ${res.statusCode}.`, res.statusCode);
    return {data, entry};
  }

  // ---------------------------------------------------------------- which company is which
  async function refreshIdentity(c, app) {
    const st = (await app.pool.query('SELECT name, company_code, vat_code, vat_registered FROM company_settings WHERE id=1')).rows[0] || {};
    const banks = (await app.pool.query('SELECT id, iban, name, bank_name, currency FROM bank_accounts WHERE active ORDER BY id')).rows.map((b) => ({id: String(b.id), iban: b.iban, name: b.name, bank: b.bank_name, currency: b.currency}));
    const row = {legal_name: st.name || '', company_code: st.company_code || '', vat_code: st.vat_code || '', vat_registered: !!st.vat_registered, bank_accounts: banks};
    await pool.query(`INSERT INTO company_identity(company_id, legal_name, company_code, vat_code, vat_registered, bank_accounts, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (company_id) DO UPDATE SET legal_name=EXCLUDED.legal_name, company_code=EXCLUDED.company_code, vat_code=EXCLUDED.vat_code, vat_registered=EXCLUDED.vat_registered, bank_accounts=EXCLUDED.bank_accounts, updated_at=EXCLUDED.updated_at`,
    [c.id, row.legal_name, row.company_code, row.vat_code, row.vat_registered, JSON.stringify(banks), now()]);
    return row;
  }
  /** Fresh when the company's application is running; otherwise the copy kept from the last time (at most 10 minutes old). */
  async function identity(c, {fresh = false} = {}) {
    const cached = (await pool.query('SELECT * FROM company_identity WHERE company_id=$1', [c.id])).rows[0];
    if (cached && !fresh && now().getTime() - new Date(cached.updated_at).getTime() < 600000) return cached;
    try {
      // The company's own record says which database it lives in; the entries of a person's list do not carry that.
      const full = (await pool.query('SELECT * FROM companies WHERE id=$1 AND archived_at IS NULL', [c.id])).rows[0];
      if (!full) throw new Error('įmonė nerasta');
      return await refreshIdentity(c, (await appFor(full)).app);
    } catch (e) {
      log.warn?.(`[mcp] /c/${c.slug}/ rekvizitai nenuskaityti: ${e.message}`);
      return cached || {legal_name: '', company_code: '', vat_code: '', vat_registered: false, bank_accounts: [], unavailable: true};
    }
  }
  async function companies(user, opts) {
    const list = await companiesOf(user.id);
    const out = [];
    for (const c of list) out.push({...c, identity: await identity(c, opts)});
    return out;
  }
  const describe = (c, origin) => ({company: c.slug, name: c.name, legal_name: c.identity.legal_name || c.name, company_code: c.identity.company_code, vat_code: c.identity.vat_code, vat_payer: c.identity.vat_registered,
    bank_accounts: c.identity.bank_accounts.map((b) => ({iban: b.iban, name: b.name, bank: b.bank, currency: b.currency})), your_role: c.role, default: c.isDefault, url: `${origin}${c.url}`,
    ...(c.identity.unavailable && {note: 'This company\'s details could not be read right now.'})});

  async function resolve(user, key, list = null) {
    list = list || await companies(user);
    const k = s(key, 120);
    if (!k) fail('Nurodykite įmonę („company“): žr. list_companies.');
    const f = fold(k);
    const exact = list.filter((c) => c.slug === k.toLowerCase() || c.id === k || fold(c.name) === f || fold(c.identity.legal_name) === f || (c.identity.company_code && c.identity.company_code === k) || (c.identity.vat_code && c.identity.vat_code.toUpperCase() === k.toUpperCase()));
    const found = exact.length ? exact : list.filter((c) => f.length >= 3 && (fold(c.name).includes(f) || fold(c.identity.legal_name).includes(f)));
    if (found.length === 1) return found[0];
    if (!found.length) fail(`Įmonė „${k}“ nerasta tarp jūsų įmonių: ${list.map((c) => `${c.name} (${c.slug})`).join(', ') || 'įmonių dar nėra'}.`);
    fail(`„${k}“ tinka kelioms įmonėms: ${found.map((c) => `${c.name} (${c.slug})`).join(', ')}. Nurodykite tiksliai.`);
  }
  /** The membership row the company application is started from. */
  async function member(user, c) {
    const row = await membership(user.id, c.slug);
    if (!row) fail(`Įmonė „${c.name}“ jums nebepasiekiama.`);
    return row;
  }

  // ---------------------------------------------------------------- tools
  const csvCell = (v) => { const t = String(v ?? '').replace(/[\r\n]+/g, ' ').trim(); return /[;"]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const amount = (v, what) => { const t = String(v ?? '').trim().replace(/\s/g, '').replace(',', '.'); if (!/^-?\d+(\.\d{1,2})?$/.test(t)) fail(`${what}: suma „${v}“ neatpažinta (pvz. "-125.40").`); return t; };

  /** Stores the statement's file in the company and imports it into the given account (or the one the file names). */
  async function fileStatement(user, c, row, account, file, body, origin, via) {
    const up = (await call(user, row, 'POST', '/api/uploads', {files: [file], fields: {workflow: 'bank'}})).data.results[0];
    if (up.status === 'error') fail(`Išrašo failas nepriimtas: ${up.message}`);
    // A file that could not be imported is not left among the company's documents (it may be another company's).
    const discard = () => (up.status === 'uploaded' ? call(user, row, 'DELETE', `/api/documents/${up.documentId}`).catch(() => {}) : null);
    let r;
    try { r = (await call(user, row, 'POST', '/api/bank/statements/import', {json: {...body, documentId: up.documentId, ...(account && {bankAccountId: account.id})}})).data; } catch (e) { await discard(); throw e; }
    const link = `${origin}${c.url}#/bankas`;
    if (r.alreadyImported) return {company: c.slug, company_name: c.name, ...(account && {account: account.iban}), already_imported: true, message: 'Šis išrašas jau buvo įkeltas anksčiau – nieko nepridėta.', url: link};
    if (r.preview) {
      await discard();
      if (r.needsAccount) fail(r.iban ? `Išrašo sąskaita ${r.iban} įmonėje „${c.name}“ neužregistruota – išrašas neįkeltas. Patikrinkite, ar tai šios įmonės išrašas.` : `Faile nerasta, kuriai sąskaitai skirtas išrašas – jis neįkeltas. Pakartokite nurodę IBAN.`);
      fail(`Išrašas neįkeltas: ${r.issues?.map((i) => i.message).join(' ') || 'programa negalėjo jo nuskaityti.'}`);
    }
    await audit(pool, user.id, 'mcp.bank_import', c.id, {statementId: String(r.statementId), rows: r.rows, new: r.new, via});
    return {company: c.slug, company_name: c.name, ...(account && {account: account.iban}), statement_id: String(r.statementId), rows: r.rows, new_transactions: r.new, already_known: r.duplicate, possible_duplicates_to_check: r.review,
      balance_check: r.balance.status === 'ok' ? 'ok' : r.balance.message, issues: (r.issues || []).filter((i) => i.level !== 'info').map((i) => i.message).slice(0, 20),
      next: 'Operacijos laukia sudengimo (reconcile_bank_transaction arba programos skiltis „Bankas“). Į didžiąją knygą dar nieko neįrašyta.', url: link};
  }

  const impl = {
    async list_companies(user, a, origin) {
      const list = await companies(user);
      return {companies: list.map((c) => describe(c, origin)), ...(list.length ? {} : {note: 'The person has no companies yet. A company is created in the program: ' + origin + '/#nauja'})};
    },

    async create_company(user, a, origin) {
      if (a.confirmed_by_person !== true) fail('Įmonė kuriama tik žmogui aiškiai sutikus. Paklauskite, ar sukurti šią įmonę, ir kvieskite dar kartą su confirmed_by_person: true.');
      const name = s(a.name, 120);
      if (name.length < 2) fail('Nurodykite įmonės pavadinimą.');
      const code = s(a.company_code, 20).replace(/\s/g, ''), vat = s(a.vat_code, 20).toUpperCase().replace(/\s/g, ''), iban = normIban(a.iban);
      if (code && !/^\d{7,9}$/.test(code)) fail('Įmonės kodas turi būti 7–9 skaitmenys.');
      if (vat && !/^LT(\d{9}|\d{12})$/.test(vat)) fail('PVM mokėtojo kodas turi būti LT ir 9 arba 12 skaitmenų.');
      if (iban && !/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) fail('IBAN neatpažintas.');
      const list = await companies(user, {fresh: true});
      const same = list.find((c) => (code && c.identity.company_code === code) || fold(c.name) === fold(name) || fold(c.identity.legal_name) === fold(name));
      if (same) fail(`Tokia įmonė jau yra: „${same.name}“ (${same.slug}). Nauja nesukurta.`);
      const owner = iban && list.find((c) => c.identity.bank_accounts.some((b) => normIban(b.iban) === iban));
      if (owner) fail(`Sąskaita ${iban} jau užregistruota įmonėje „${owner.name}“. Patikrinkite, ar dokumentas nėra tos įmonės. Nauja nesukurta.`);
      let made;
      try { made = await createCompany(user, name); } catch (e) { fail(e instanceof AppError ? e.message : 'Įmonės sukurti nepavyko.'); }
      const c = (await companiesOf(user.id)).find((x) => x.id === String(made.id));
      const row = await member(user, c);
      const notes = [];
      // Details and the bank account are filled in through the company's own API; a detail it refuses does not undo the company.
      try { await call(user, row, 'PUT', '/api/settings/company', {json: {name, company_code: code, vat_code: vat, vat_registered: !!vat, address: s(a.address)}}); } catch (e) { notes.push(`Rekvizitai neįrašyti: ${e.message}`); }
      if (iban) { try { await call(user, row, 'POST', '/api/bank/accounts', {json: {iban, name: s(a.bank_name, 60) ? `${s(a.bank_name, 60)} ${iban.slice(-4)}` : `Banko sąskaita ${iban.slice(-4)}`, bank_name: s(a.bank_name, 80), currency: 'EUR'}}); } catch (e) { notes.push(`Banko sąskaita neužregistruota: ${e.message}`); } }
      const id = await identity(c, {fresh: true});
      await audit(pool, user.id, 'mcp.company_create', c.id, {name});
      return {created: true, ...describe({...c, identity: id}, origin), ...(notes.length && {not_done: notes}),
        next: 'Įmonė sukurta su tuščia apskaita ir standartiniu sąskaitų planu. Likusius nustatymus (PVM, numeracijos serijas, pradinius likučius) žmogus užpildo programoje pirmą kartą ją atidaręs.'};
    },

    async company_overview(user, a, origin) {
      const c = await resolve(user, a.company);
      const q = new URLSearchParams();
      const today = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Europe/Vilnius'}).format(now());
      q.set('from', ISO_DATE.test(a.from || '') ? a.from : today.slice(0, 8) + '01'); q.set('to', ISO_DATE.test(a.to || '') ? a.to : today);
      const {data} = await call(user, await member(user, c), 'GET', `/api/dashboard?${q}`);
      return {company: c.slug, name: c.name, period: data.period, figures: data.cards.map((k) => ({title: k.title, value: k.value, unit: k.unit || '', note: k.note || '', meaning: k.definition})), url: `${origin}${c.url}`};
    },

    async import_bank_statement(user, a, origin) {
      const iban = normIban(a.iban);
      if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) fail('Nurodykite išrašo sąskaitos IBAN (pvz. LT12 3456 7890 1234 5678).');
      const hasText = typeof a.content_text === 'string' && a.content_text.trim().length > 0, hasRows = Array.isArray(a.transactions) && a.transactions.length > 0;
      if (hasText === hasRows) fail('Pateikite išrašą vienu būdu: „content_text“ (failo tekstas) arba „transactions“ (eilutės).');
      // Whose account it is: decided by the IBAN, among this person's companies, from data read now.
      const list = await companies(user, {fresh: true});
      const owners = list.filter((c) => c.identity.bank_accounts.some((b) => normIban(b.iban) === iban));
      let c;
      if (a.company) {
        c = await resolve(user, a.company, list);
        if (!owners.includes(c)) {
          if (owners.length) fail(`Sąskaita ${iban} priklauso įmonei „${owners[0].name}“ (${owners[0].slug}), ne „${c.name}“. Išrašas neįkeltas.`);
          fail(`Įmonėje „${c.name}“ banko sąskaita ${iban} neužregistruota. Jei tai tikrai šios įmonės sąskaita, pirma ją pridėkite (add_bank_account) – paklauskite žmogaus.`);
        }
      } else {
        if (!owners.length) fail(`Sąskaita ${iban} neužregistruota nė vienoje jūsų įmonėje (${list.map((x) => x.name).join(', ') || 'įmonių nėra'}). Paklauskite žmogaus, kurios įmonės tai sąskaita, ir pridėkite ją (add_bank_account).`);
        if (owners.length > 1) fail(`Sąskaita ${iban} užregistruota keliose įmonėse: ${owners.map((x) => `${x.name} (${x.slug})`).join(', ')}. Nurodykite „company“.`);
        c = owners[0];
      }
      const account = c.identity.bank_accounts.find((b) => normIban(b.iban) === iban);
      const row = await member(user, c);
      let file, format;
      if (hasText) {
        const text = a.content_text;
        const kind = /<Document[\s>]/.test(text) && /camt\.053/.test(text) ? 'xml' : /^\s*:20:/m.test(text) ? 'sta' : 'csv';
        const given = s(a.file_name, 150).replace(/[\\/]/g, '_');
        file = {name: given && /\.[a-z0-9]{2,5}$/i.test(given) ? given : `${given || `${a.period_to || ''} banko israsas ${iban.slice(-4)}`.trim()}.${kind}`, buffer: Buffer.from(text, 'utf8'), mime: kind === 'xml' ? 'application/xml' : 'text/plain'};
        format = kind;
      } else {
        const lines = ['Data;Suma;Valiuta;Mokėtojas/gavėjas;Sąskaita;Paskirtis;Operacijos ID'];
        a.transactions.forEach((t, i) => {
          if (!ISO_DATE.test(t.date || '')) fail(`${i + 1} eilutė: data „${t.date}“ turi būti YYYY-MM-DD.`);
          lines.push([t.date, amount(t.amount, `${i + 1} eilutė`), account.currency, csvCell(s(t.counterparty)), normIban(t.counterparty_iban), csvCell(s(t.purpose, 900)), csvCell(s(t.transaction_id, 100))].join(';'));
        });
        const dates = a.transactions.map((t) => t.date).sort();
        const to = ISO_DATE.test(a.period_to || '') ? a.period_to : dates.at(-1);
        // The file kept in the program as the statement's source: what the assistant read, row by row.
        file = {name: `${to} banko israsas ${iban.slice(-4)} (nuskaityta asistento${a.file_name ? ` is ${s(a.file_name, 80).replace(/[\\/;"]/g, '_')}` : ''}).csv`, buffer: Buffer.from('﻿' + lines.join('\r\n') + '\r\n', 'utf8'), mime: 'text/csv'};
        format = 'rows';
      }
      const body = {};
      if (a.opening_balance !== undefined && a.opening_balance !== '') body.opening = amount(a.opening_balance, 'Pradinis likutis');
      if (a.closing_balance !== undefined && a.closing_balance !== '') body.closing = amount(a.closing_balance, 'Galutinis likutis');
      // The period as printed on the statement: gaps between statements are measured from it, not from the first row.
      if (ISO_DATE.test(a.period_from || '')) body.periodFrom = a.period_from;
      if (ISO_DATE.test(a.period_to || '')) body.periodTo = a.period_to;
      return fileStatement(user, c, row, account, file, body, origin, format);
    },

    async request_file_upload(user, a, origin) {
      const c = await resolve(user, a.company);
      const kind = ['bank_statement', 'invoice'].includes(a.kind) ? a.kind : fail('„kind“: "bank_statement" arba "invoice".');
      const name = s(a.file_name, 150).replace(/[\\/]/g, '_');
      if (!/\.[a-z0-9]{2,5}$/i.test(name)) fail('Nurodykite failo vardą su plėtiniu („file_name“), pvz. "israsas.xml".');
      if (c.role === 'readonly') fail(`Įmonėje „${c.name}“ turite tik peržiūros teises – failų įkelti negalite.`);
      let iban = '';
      if (kind === 'bank_statement' && a.iban) {
        iban = normIban(a.iban);
        const fresh = await identity(c, {fresh: true});
        if (!fresh.bank_accounts.some((b) => normIban(b.iban) === iban)) fail(`Įmonėje „${c.name}“ banko sąskaita ${iban} neužregistruota. Patikrinkite, ar pasirinkta teisinga įmonė (list_companies).`);
      }
      const token = crypto.randomBytes(24).toString('hex');
      const t = now();
      await pool.query('INSERT INTO mcp_uploads(token_hash, user_id, company_id, kind, file_name, iban, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [sha(token), user.id, c.id, kind, name, iban, t, new Date(t.getTime() + UPLOAD_MINUTES * 60000)]);
      const url = `${origin}/mcp/upload/${token}`;
      return {company: c.slug, company_name: c.name, kind, upload_url: url, method: 'PUT', body: 'the raw bytes of the file', valid_minutes: UPLOAD_MINUTES, max_megabytes: Math.round(config.maxUploadBytes / 1048576),
        example: `curl -sS -T "${name}" "${url}"`, note: 'The address works once. The reply to the upload says what the program did with the file. Do not show the address to anyone else.'};
    },

    async add_bank_account(user, a, origin) {
      const c = await resolve(user, a.company);
      const iban = normIban(a.iban);
      const list = await companies(user, {fresh: true});
      const other = list.find((x) => x.id !== c.id && x.identity.bank_accounts.some((b) => normIban(b.iban) === iban));
      if (other) fail(`Sąskaita ${iban} jau užregistruota įmonėje „${other.name}“. Ta pati sąskaita negali priklausyti dviem įmonėms.`);
      if (list.find((x) => x.id === c.id).identity.bank_accounts.some((b) => normIban(b.iban) === iban)) return {company: c.slug, account: iban, already_registered: true};
      const row = await member(user, c);
      const {data, entry} = await call(user, row, 'POST', '/api/bank/accounts', {json: {iban, name: s(a.name, 80) || `Banko sąskaita ${iban.slice(-4)}`, bank_name: s(a.bank_name, 80), currency: /^[A-Z]{3}$/.test(a.currency || '') ? a.currency : 'EUR'}});
      await refreshIdentity(c, entry.app);
      await audit(pool, user.id, 'mcp.bank_account', c.id, {iban});
      return {company: c.slug, company_name: c.name, account: data.iban || iban, name: data.name, ledger_account: data.ledger_account, url: `${origin}${c.url}#/bankas`};
    },

    async list_bank_transactions(user, a, origin) {
      const c = await resolve(user, a.company);
      const q = new URLSearchParams({limit: String(Math.min(Math.max(Math.trunc(Number(a.limit)) || 50, 1), 200))});
      if (a.status === undefined || a.status === 'open') q.set('status', 'open'); else if (a.status) q.set('status', s(a.status, 20));
      if (ISO_DATE.test(a.from || '')) q.set('from', a.from);
      if (ISO_DATE.test(a.to || '')) q.set('to', a.to);
      if (a.search) q.set('q', s(a.search, 100));
      const {data} = await call(user, await member(user, c), 'GET', `/api/bank/transactions?${q}`);
      return {company: c.slug, transactions: data.items.map((t) => ({id: String(t.id), date: t.booking_date, amount: t.amount, currency: t.currency, counterparty: t.counterparty_name, counterparty_iban: t.counterparty_iban, purpose: t.reference || t.description,
        account: t.account_name, status: t.status, suggestion: t.explanation || '', problem: t.first_error || ''})), more: data.hasMore, url: `${origin}${c.url}#/bankas`};
    },

    async create_invoice_draft(user, a, origin) {
      const c = await resolve(user, a.company);
      const register = a.register === 'sales' ? 'sales' : a.register === 'purchase' ? 'purchase' : fail('„register“: "purchase" arba "sales".');
      const cp = a.counterparty || {};
      if (!s(cp.name)) fail('Nurodykite kitos šalies pavadinimą („counterparty.name“).');
      // The company must not be its own counterparty: the usual sign of a document filed into the wrong company.
      const own = c.identity;
      if ((own.company_code && s(cp.company_code, 20) === own.company_code) || (own.vat_code && s(cp.vat_code, 20).toUpperCase() === own.vat_code.toUpperCase())) {
        fail(`Kita šalis sutampa su pačia įmone „${c.name}“ (${own.company_code || own.vat_code}). ${register === 'purchase' ? 'Pirkimo sąskaitoje kita šalis yra tiekėjas' : 'Pardavimo sąskaitoje kita šalis yra pirkėjas'} – patikrinkite, ar pasirinkta teisinga įmonė ir registras.`);
      }
      if (!Array.isArray(a.lines) || !a.lines.length) fail('Įveskite bent vieną eilutę („lines“).');
      const row = await member(user, c);
      const codes = (await call(user, row, 'GET', '/api/tax-codes')).data;
      const list = Array.isArray(codes) ? codes : codes.items || [];
      const codeFor = (rate) => {
        if (rate === undefined || rate === null || String(rate).trim() === '') return undefined;
        const n = Number(String(rate).replace('%', '').replace(',', '.'));
        if (!Number.isFinite(n)) fail(`PVM tarifas „${rate}“ neatpažintas.`);
        const hit = list.filter((t) => t.active !== false && t.code !== 'BE_PVM' && Number(t.rate) === n).sort((x, y) => (x.code === 'PVM1' ? -1 : 0) - (y.code === 'PVM1' ? -1 : 0) || String(x.code).localeCompare(String(y.code)))[0];
        return hit ? hit.code : fail(`Įmonėje nėra PVM kodo su tarifu ${n} %. Galimi tarifai: ${[...new Set(list.map((t) => Number(t.rate)))].join(', ')}.`);
      };
      const body = {register, counterparty: {name: s(cp.name), companyCode: s(cp.company_code, 20), vatCode: s(cp.vat_code, 20), address: s(cp.address), country: s(cp.country || 'LT', 2), iban: normIban(cp.iban)},
        series: s(a.series, 20), number: s(a.number, 60), issueDate: ISO_DATE.test(a.issue_date || '') ? a.issue_date : undefined, dueDate: ISO_DATE.test(a.due_date || '') ? a.due_date : '',
        currency: /^[A-Z]{3}$/.test(a.currency || '') ? a.currency : 'EUR', notes: s(a.notes, 1000),
        lines: a.lines.map((l, i) => ({description: s(l.description, 500) || fail(`${i + 1} eilutė: trūksta aprašymo.`), quantity: s(l.quantity || '1', 30), unit: s(l.unit || 'vnt.', 20), unitPrice: amount(l.unit_price, `${i + 1} eilutė`), discount: s(l.discount_percent || '0', 30), taxCode: codeFor(l.vat_rate)}))};
      const {data} = await call(user, row, 'POST', '/api/manual-invoices', {json: body});
      const v = data.proposal?.validation || {};
      await audit(pool, user.id, 'mcp.invoice_draft', c.id, {register, documentId: String(data.documentId)});
      return {company: c.slug, company_name: c.name, register, document_id: String(data.documentId), status: 'draft – waits for review in the program',
        totals: v.computed ? {net: v.computed.net, vat: v.computed.vat, gross: v.computed.gross} : undefined,
        problems_to_fix_in_review: (v.issues || []).filter((i) => i.level === 'error').map((i) => i.message).slice(0, 15),
        next: 'Juodraštis laukia „Dokumentų dėžutėje“. Į didžiąją knygą jis pateks tik patvirtinus (approve_draft arba programoje). Originalus failas neprisegtas – attach_file_to_document.', url: `${origin}${c.url}#/deze/${data.documentId}`};
    },

    async list_inbox(user, a, origin) {
      const c = await resolve(user, a.company);
      const {data} = await call(user, await member(user, c), 'GET', `/api/inbox?limit=${Math.min(Math.max(Math.trunc(Number(a.limit)) || 50, 1), 200)}`);
      return {company: c.slug, counts: data.counts, documents: data.items.map((d) => ({id: String(d.id), title: d.title || d.file_name || '', file: d.file_name || '', status: d.processing_status, register: d.register || '', counterparty: d.counterparty || '', issue_date: d.issue_date || '', gross: d.gross || '',
        problems: Number(d.errors) || 0, first_problem: d.first_error || d.processing_error || ''})), more: data.hasMore, url: `${origin}${c.url}#/deze`};
    },

    async search(user, a, origin) {
      const c = await resolve(user, a.company);
      const {data} = await call(user, await member(user, c), 'GET', `/api/search?q=${encodeURIComponent(s(a.query, 80))}`);
      return {company: c.slug, query: data.q, results: (data.results || []).slice(0, 60).map((r) => ({...r, ...(r.link && {url: `${origin}${c.url}${r.link}`})}))};
    },
  };

  const ledger = ledgerTools({pool, config, call, resolve, member, audit, fail, now, uploadMinutes: UPLOAD_MINUTES});
  Object.assign(impl, ledger.impl);

  async function callTool(auth, name, args, origin) {
    const fn = Object.hasOwn(impl, name) ? impl[name] : null;
    if (!fn) return {isError: true, content: [{type: 'text', text: `Unknown tool: ${name}`}]};
    try {
      const out = await fn(auth.user, args && typeof args === 'object' ? args : {}, origin);
      let text = JSON.stringify(out);
      if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + '… (sutrumpinta: per daug duomenų, susiaurinkite užklausą)';
      return {content: [{type: 'text', text}]};
    } catch (e) {
      if (e instanceof ToolError || e instanceof AppError) return {isError: true, content: [{type: 'text', text: e.message}]};
      log.error?.(`[mcp] ${name} failed:`, e.stack || e.message);
      return {isError: true, content: [{type: 'text', text: 'Programos klaida vykdant veiksmą. Jis galėjo būti atliktas iš dalies – patikrinkite programoje.'}]};
    }
  }

  // ---------------------------------------------------------------- JSON-RPC over HTTP
  async function rpc(auth, m, origin) {
    const reply = (result) => ({jsonrpc: '2.0', id: m.id, result});
    const error = (code, message) => ({jsonrpc: '2.0', id: m.id ?? null, error: {code, message}});
    if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return error(-32600, 'Invalid request');
    if (m.id === undefined || m.id === null) return null; // a notification: nothing to answer
    switch (m.method) {
      case 'initialize': {
        const asked = m.params?.protocolVersion;
        return reply({protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: {tools: {listChanged: false}}, serverInfo: {name: 'apskaita', title: 'Apskaita', version: '1.2.0'}, instructions: INSTRUCTIONS});
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({tools: ALL_TOOLS});
      case 'tools/call': return reply(await callTool(auth, m.params?.name, m.params?.arguments, origin));
      case 'resources/list': return reply({resources: []});
      case 'resources/templates/list': return reply({resourceTemplates: []});
      case 'prompts/list': return reply({prompts: []});
      default: return error(-32601, `Method not found: ${m.method}`);
    }
  }

  async function handle(req, res) {
    const out = (status, body, headers = {}) => {
      res.writeHead(status, {...SECURITY_HEADERS, ...CORS, 'Cache-Control': 'no-store', ...(body === null ? {} : {'Content-Type': 'application/json; charset=utf-8'}), ...headers});
      res.end(body === null ? undefined : JSON.stringify(body));
    };
    try {
      if (req.method === 'OPTIONS') return out(204, null);
      const origin = originOf(config, req);
      const auth = await oauth.verify(req);
      // Sign-in starts from this answer: it says where the description of the authorization server is.
      if (!auth) return out(401, {error: 'unauthorized', error_description: 'Sign in to Apskaita to use this connector.'}, {'WWW-Authenticate': `Bearer resource_metadata="${oauth.resourceMetadataUrl(origin)}"`});
      if (req.method !== 'POST') return out(405, {jsonrpc: '2.0', id: null, error: {code: -32000, message: 'Use POST.'}}, {Allow: 'POST, OPTIONS'});
      const chunks = [];
      let size = 0;
      for await (const c of req) { size += c.length; if (size > MAX_BODY) return out(413, {jsonrpc: '2.0', id: null, error: {code: -32600, message: 'Request too large.'}}); chunks.push(c); }
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return out(400, {jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}}); }
      if (Array.isArray(msg)) {
        if (!msg.length || msg.length > 20) return out(400, {jsonrpc: '2.0', id: null, error: {code: -32600, message: 'Invalid batch'}});
        const answers = [];
        for (const m of msg) { const r = await rpc(auth, m, origin); if (r) answers.push(r); }
        return answers.length ? out(200, answers) : out(202, null);
      }
      const r = await rpc(auth, msg, origin);
      return r ? out(200, r) : out(202, null);
    } catch (e) {
      log.error?.('[mcp] request failed:', e.stack || e.message);
      if (!res.headersSent) out(500, {jsonrpc: '2.0', id: null, error: {code: -32603, message: 'Internal error'}});
    }
  }

  // ---------------------------------------------------------------- the original file, sent to a one-time address
  async function upload(req, res, token) {
    const out = (status, body) => { res.writeHead(status, {...SECURITY_HEADERS, 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8'}); res.end(JSON.stringify(body)); };
    try {
      if (req.method !== 'PUT' && req.method !== 'POST') return out(405, {error: 'Siųskite failą PUT užklausa.'});
      if (!/^[a-f0-9]{48}$/.test(token)) return out(404, {error: 'Įkėlimo adresas neatpažintas.'});
      const t = now();
      // The address is spent before the file is read: it works once, whatever happens next.
      const u = (await pool.query('UPDATE mcp_uploads SET used_at=$2 WHERE token_hash=$1 AND used_at IS NULL AND expires_at > $2 RETURNING *', [sha(token), t])).rows[0];
      if (!u) return out(410, {error: 'Įkėlimo adresas nebegalioja arba jau panaudotas. Paprašykite naujo (request_file_upload).'});
      const chunks = [];
      let size = 0;
      for await (const c of req) { size += c.length; if (size > config.maxUploadBytes) return out(413, {error: `Failas per didelis (riba ${Math.round(config.maxUploadBytes / 1048576)} MB).`}); chunks.push(c); }
      if (!size) return out(400, {error: 'Failas tuščias. Siųskite failo turinį užklausos kūne (curl -T).'});
      const person = (await pool.query('SELECT id, email, name FROM account_users WHERE id=$1', [u.user_id])).rows[0];
      const user = {id: String(person.id), email: person.email, name: person.name};
      const origin = originOf(config, req);
      const list = await companies(user);
      const c = list.find((x) => x.id === String(u.company_id));
      if (!c) return out(403, {error: 'Įmonė jums nebepasiekiama.'});
      const row = await member(user, c);
      const file = {name: u.file_name, buffer: Buffer.concat(chunks), mime: 'application/octet-stream'};
      if (u.kind === 'attachment') return out(200, await ledger.attachUploaded(user, c, row, u.document_id, file, origin));
      if (u.kind === 'bank_statement') {
        const account = u.iban ? c.identity.bank_accounts.find((b) => normIban(b.iban) === u.iban) || (await identity(c, {fresh: true})).bank_accounts.find((b) => normIban(b.iban) === u.iban) : null;
        if (u.iban && !account) return out(409, {error: `Įmonėje „${c.name}“ banko sąskaita ${u.iban} nebeužregistruota.`});
        return out(200, await fileStatement(user, c, row, account, file, {}, origin, 'file'));
      }
      const up = (await call(user, row, 'POST', '/api/uploads', {files: [file], fields: {workflow: 'invoice'}})).data.results[0];
      if (up.status === 'error') return out(422, {error: `Failas nepriimtas: ${up.message}`});
      await audit(pool, user.id, 'mcp.invoice_file', c.id, {documentId: String(up.documentId), duplicate: up.status === 'duplicate'});
      return out(200, {company: c.slug, company_name: c.name, document_id: String(up.documentId), ...(up.status === 'duplicate' ? {already_uploaded: true, message: up.message} : {status: 'received – the program is reading it'}),
        next: 'Sąskaita skaitoma ir atsiras „Dokumentų dėžutėje“ (list_inbox parodys būseną). Į didžiąją knygą ji pateks tik patvirtinus (approve_draft arba programoje).', url: `${origin}${c.url}#/deze/${up.documentId}`});
    } catch (e) {
      if (e instanceof ToolError || e instanceof AppError) return out(422, {error: e.message});
      log.error?.('[mcp] upload failed:', e.stack || e.message);
      if (!res.headersSent) out(500, {error: 'Programos klaida priimant failą. Patikrinkite programoje, ar jis neįkeltas, prieš siųsdami dar kartą.'});
    }
  }

  return {handle, upload, tools: ALL_TOOLS};
}
