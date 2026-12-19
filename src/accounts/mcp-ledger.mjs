// The connector's bookkeeping tools: what an accountant does after a document is filed – choose accounts on a draft,
// approve it, reconcile the bank, post a journal entry, check the trial balance, take a step back.
//   * Every tool goes through the company application's own API (see call() in mcp.mjs): the same validation,
//     roles, locked periods and audit log as a click in the program. There is no second way into the ledger here.
//   * Whatever is written inside such a call is marked as made through the connector (src/lib/via.mjs).
//   * A repeated call does not post twice: approval, reconciliation and reversal are idempotent in the program
//     itself, and a journal entry carries a key made of request_id (or of its own content).
import crypto from 'node:crypto';

const s = (v, n = 300) => (v === null || v === undefined ? '' : String(v).trim().slice(0, n));
const fold = (v) => String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const day = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : '');
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const DOC_TYPES = ['vat_invoice', 'invoice', 'credit_note', 'debit_note'];
const LINE_TYPES = ['expense', 'inventory', 'service', 'asset', 'prepaid', 'revenue_goods', 'revenue_services', 'other'];
const VAT_TREATMENTS = ['deductible', 'non_deductible', 'review', 'output'];
const MAX_INLINE_FILE = 3 * 1024 * 1024;

const companyArg = {type: 'string', description: 'The company: its slug, name or company code from list_companies.'};
const requestId = {type: 'string', description: 'Optional. Any text of yours that identifies this one action (e.g. "energitech-2025-01-capital"). A call repeated with the same request_id does not post a second time.'};
const lineProps = {
  description: {type: 'string'}, quantity: {type: 'string'}, unit: {type: 'string'}, unit_price: {type: 'string', description: 'Price per unit without VAT.'}, discount_percent: {type: 'string'},
  vat_rate: {type: 'string', description: 'VAT rate in percent as printed ("21", "9", "0"); "" when the seller is not a VAT payer.'},
  tax_code: {type: 'string', description: 'The company\'s VAT code for the line (e.g. "PVM1", "BE_PVM"). Usually left out: it follows vat_rate.'},
  account: {type: 'string', description: 'Ledger account of the line – a code from list_accounts (e.g. "6312").'},
  vat_treatment: {type: 'string', enum: VAT_TREATMENTS, description: 'Purchase VAT: "deductible", "non_deductible" (VAT goes to cost), "review".'},
  line_type: {type: 'string', enum: LINE_TYPES},
};

export const LEDGER_TOOLS = [
  {name: 'list_accounts', title: 'Sąskaitų planas',
    description: 'The company\'s chart of accounts: code, name, type (asset, liability, equity, revenue, expense), and what the program uses the account for (system_role, e.g. payable, bank_fees). Choose accounts from this list – a code that is not here is refused. By default only accounts that can be posted to.',
    inputSchema: {type: 'object', properties: {company: companyArg, search: {type: 'string', description: 'Part of the code or of the name.'}, type: {type: 'string', enum: ['asset', 'liability', 'equity', 'revenue', 'expense']}, include_inactive: {type: 'boolean'}}, required: ['company'], additionalProperties: false},
    annotations: {readOnlyHint: true, openWorldHint: false}},

  {name: 'get_draft', title: 'Juodraštis',
    description: 'One document of the inbox with its draft: header, counterparty, every line (with its ledger account and VAT), computed totals, the ledger lines approval would post, and the problems that block approval. document_id comes from list_inbox or create_invoice_draft. Does not write anything.',
    inputSchema: {type: 'object', properties: {company: companyArg, document_id: {type: 'string'}}, required: ['company', 'document_id'], additionalProperties: false},
    annotations: {readOnlyHint: true, openWorldHint: false}},

  {name: 'update_draft', title: 'Juodraščio keitimas',
    description: `Changes a draft that is not approved yet: counterparty (name, company code, VAT code), date, number, lines, the ledger account and VAT of each line. Give only what changes. Does NOT post to the ledger – the draft stays a draft; the answer lists the problems still left.
Lines: "set_account_for_all_lines" puts one account on every line; "line_changes" changes chosen lines (line = its number in get_draft); "lines" replaces all lines.
A problem that asks for a confirmation rather than a correction (a possible duplicate, totals that differ from the document) is cleared with "confirm" – only when you have checked it against the source document.`,
    inputSchema: {type: 'object', properties: {
      company: companyArg, document_id: {type: 'string'},
      register: {type: 'string', enum: ['purchase', 'sales']}, doc_type: {type: 'string', enum: DOC_TYPES, description: '"vat_invoice" – PVM sąskaita faktūra; "invoice" – a seller who is not a VAT payer.'},
      counterparty: {type: 'object', properties: {name: {type: 'string'}, company_code: {type: 'string'}, vat_code: {type: 'string'}, address: {type: 'string'}, country: {type: 'string'}}, additionalProperties: false},
      series: {type: 'string'}, number: {type: 'string'}, issue_date: {type: 'string', description: 'YYYY-MM-DD'}, due_date: {type: 'string', description: 'YYYY-MM-DD or "" to clear.'}, currency: {type: 'string'}, notes: {type: 'string'},
      document_totals: {type: 'object', description: 'Totals as printed on the document; the program compares its own computation with them.', properties: {net: {type: 'string'}, vat: {type: 'string'}, gross: {type: 'string'}}, additionalProperties: false},
      set_account_for_all_lines: {type: 'string', description: 'A code from list_accounts.'},
      line_changes: {type: 'array', maxItems: 300, items: {type: 'object', properties: {line: {type: 'integer', minimum: 1, description: 'Line number as in get_draft.'}, remove: {type: 'boolean'}, ...lineProps}, required: ['line'], additionalProperties: false}},
      lines: {type: 'array', minItems: 1, maxItems: 300, description: 'Replaces all lines.', items: {type: 'object', properties: lineProps, required: ['description', 'unit_price'], additionalProperties: false}},
      confirm: {type: 'array', maxItems: 20, items: {type: 'string'}, description: 'Confirmation keys taken from the "confirm_with" of a problem in get_draft.'},
    }, required: ['company', 'document_id'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}},

  {name: 'delete_draft', title: 'Juodraščio pašalinimas',
    description: 'Removes a draft that should not be registered (a duplicate, a wrong document): it leaves the inbox; its files and history stay in the archive. Works only while nothing has been posted from it – an approved document is taken back with undo_invoice_approval. Does not touch the ledger.',
    inputSchema: {type: 'object', properties: {company: companyArg, document_id: {type: 'string'}}, required: ['company', 'document_id'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false}},

  {name: 'approve_draft', title: 'Juodraščio patvirtinimas',
    description: 'WRITES TO THE LEDGER. Approves a draft exactly as the "Patvirtinti" button does: the invoice enters the purchase or sales register and its journal entry is posted (a sales invoice gets its number). If any blocking problem is left, nothing is approved and the list of problems is returned – fix them with update_draft. Approving an already approved document does nothing and says so. Taken back with undo_invoice_approval.',
    inputSchema: {type: 'object', properties: {company: companyArg, document_id: {type: 'string'}}, required: ['company', 'document_id'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}},

  {name: 'undo_invoice_approval', title: 'Sąskaitos registravimo atšaukimas',
    description: `WRITES TO THE LEDGER. Takes a registered invoice back the way the program does it:
– a purchase invoice leaves the register and the ledger and returns to the inbox as a draft with everything that was entered (correct it and approve again, or delete_draft); what was removed is kept in the audit log;
– a sales invoice issued in the program is annulled: its amounts are reversed, the number stays and is shown as annulled.
Refused while the invoice is paid (first undo_bank_reconciliation), in a locked period, or after its VAT return was marked as filed.`,
    inputSchema: {type: 'object', properties: {company: companyArg, invoice_id: {type: 'string', description: 'From approve_draft or search.'}, document_id: {type: 'string', description: 'Alternative to invoice_id.'}, reason: {type: 'string', description: 'Why it is taken back (kept in the audit log).'}}, required: ['company', 'reason'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false}},

  {name: 'post_journal_entry', title: 'Didžiosios knygos įrašas',
    description: `WRITES TO THE LEDGER. Posts a free journal entry: a date, a description and debit / credit lines (account, amount, optionally a counterparty). For what has no document of its own: opening balances, year-end entries, corrections, a capital contribution that did not pass through the bank. The entry is refused when debits do not equal credits, an account is unknown, or the date is in a locked period.
Opening balances: the program has no separate screen for them – they are entered with this tool, kind "opening", dated the last day before the first period kept in the program (reports then show them as the opening balance and keep them out of the period's turnover).
Money that DID pass through the bank (a contribution received, a loan, a fee) is not posted here but with reconcile_bank_transaction – otherwise the bank account would be counted twice.
Taken back with reverse_journal_entry.`,
    inputSchema: {type: 'object', properties: {
      company: companyArg, date: {type: 'string', description: 'YYYY-MM-DD'}, description: {type: 'string', description: 'What the entry is, in Lithuanian.'},
      kind: {type: 'string', enum: ['manual', 'opening', 'adjustment'], description: '"manual" (default), "opening" – opening balances, "adjustment" – a correction.'},
      lines: {type: 'array', minItems: 2, maxItems: 100, items: {type: 'object', properties: {
        account: {type: 'string', description: 'A code from list_accounts.'}, debit: {type: 'string', description: 'Amount, or omit.'}, credit: {type: 'string', description: 'Amount, or omit.'},
        counterparty: {type: 'object', description: 'Optional: whose debt or claim the line is. Found by company code or exact name; created when the program does not have it.', properties: {name: {type: 'string'}, company_code: {type: 'string'}}, required: ['name'], additionalProperties: false},
        description: {type: 'string'},
      }, required: ['account'], additionalProperties: false}},
      request_id: requestId,
    }, required: ['company', 'date', 'description', 'lines'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}},

  {name: 'reverse_journal_entry', title: 'Įrašo atšaukimas (storno)',
    description: 'WRITES TO THE LEDGER. Reverses a journal entry made by hand or with post_journal_entry: a mirror entry (debit and credit swapped) is posted and both stay visible in the journal. The entry of an invoice is taken back with undo_invoice_approval and the entry of a bank transaction with undo_bank_reconciliation – this tool refuses them. Reversing the same entry twice does nothing.',
    inputSchema: {type: 'object', properties: {company: companyArg, entry_id: {type: 'string'}, date: {type: 'string', description: 'Date of the reversal, YYYY-MM-DD; default – the date of the entry itself.'}, reason: {type: 'string'}}, required: ['company', 'entry_id', 'reason'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false}},

  {name: 'list_open_invoices', title: 'Neapmokėtos sąskaitos',
    description: 'Registered purchase and sales invoices that are not fully paid, with the unpaid amount of each – the invoices a bank transaction can be reconciled with (invoice_id for reconcile_bank_transaction).',
    inputSchema: {type: 'object', properties: {company: companyArg, register: {type: 'string', enum: ['purchase', 'sales']}, search: {type: 'string', description: 'Part of the number or of the counterparty\'s name.'}}, required: ['company'], additionalProperties: false},
    annotations: {readOnlyHint: true, openWorldHint: false}},

  {name: 'get_bank_transaction', title: 'Banko operacija',
    description: 'One bank transaction (id from list_bank_transactions): amount, counterparty, purpose, status, the program\'s own suggestion with candidate invoices, and – when reconciled – how it was posted (allocations, journal entry).',
    inputSchema: {type: 'object', properties: {company: companyArg, transaction_id: {type: 'string'}}, required: ['company', 'transaction_id'], additionalProperties: false},
    annotations: {readOnlyHint: true, openWorldHint: false}},

  {name: 'reconcile_bank_transaction', title: 'Banko operacijos sudengimas',
    description: `WRITES TO THE LEDGER. Reconciles one bank transaction and posts its entry (the bank's ledger account against what the money was for). "allocations" say what the transaction is, part by part; together they must equal its amount:
– {type:"invoice", invoice_id} – payment of a registered invoice (see list_open_invoices). Several invoices paid at once: one allocation each. One invoice paid in parts: reconcile each transaction with the same invoice_id and its own amount;
– {type:"account", account, note} – posted straight to a ledger account without a document: a capital contribution, a loan received or repaid, tax paid. "note" says what it is;
– {type:"bank_fee"} – a bank or payment processor fee (account: the company's bank-fee account unless you give another expense account);
– {type:"advance", counterparty} – money paid or received before the invoice exists; {type:"own_transfer"} – a transfer between the company's own accounts.
All amounts are positive; leave "amount" out when the allocation is the whole transaction (or the rest of it).
With preview_only the entry is computed and returned, nothing is posted. If a problem blocks the reconciliation, nothing is posted and the problems are returned. Reconciling an already reconciled transaction does nothing and says so. Taken back with undo_bank_reconciliation.`,
    inputSchema: {type: 'object', properties: {
      company: companyArg, transaction_id: {type: 'string'},
      allocations: {type: 'array', minItems: 1, maxItems: 50, items: {type: 'object', properties: {
        type: {type: 'string', enum: ['invoice', 'account', 'bank_fee', 'advance', 'own_transfer']},
        invoice_id: {type: 'string'}, account: {type: 'string', description: 'A code from list_accounts.'}, amount: {type: 'string', description: 'Positive, e.g. "125.40".'},
        note: {type: 'string', description: 'Required for type "account": what the operation is.'},
        counterparty: {type: 'object', properties: {name: {type: 'string'}, company_code: {type: 'string'}}, required: ['name'], additionalProperties: false},
      }, required: ['type'], additionalProperties: false}},
      preview_only: {type: 'boolean'},
    }, required: ['company', 'transaction_id', 'allocations'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}},

  {name: 'undo_bank_reconciliation', title: 'Sudengimo atšaukimas',
    description: 'WRITES TO THE LEDGER. Takes the reconciliation of a bank transaction back: its journal entry is reversed (both stay in the journal), the transaction returns to the open ones and its invoices are unpaid again. Refused in a locked period and when an advance from this transaction was already applied to an invoice. Undoing a transaction that is not reconciled does nothing.',
    inputSchema: {type: 'object', properties: {company: companyArg, transaction_id: {type: 'string'}, reason: {type: 'string', description: 'Why (at least 5 characters; kept in the audit log).'}}, required: ['company', 'transaction_id', 'reason'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false}},

  {name: 'attach_file_to_document', title: 'Originalo prisegimas',
    description: `Attaches an original file (PDF, picture, XML) to a document or draft that is ALREADY in the program, so that no second inbox entry appears. Use it after create_invoice_draft, or for a registered document that has no original yet. The draft's data is not re-read or changed; nothing is posted to the ledger.
Two ways: give content_base64 when the file is small (up to 3 MB); otherwise leave it out and you get a one-time address (valid 15 minutes) to send the file to: curl -sS -T "<file>" "<upload_url>".
The same file attached twice is recognised and not added again. A registered document that already has an original keeps it.`,
    inputSchema: {type: 'object', properties: {company: companyArg, document_id: {type: 'string'}, file_name: {type: 'string', description: 'The file\'s name with its extension, e.g. "2025-01-15 saskaita ABC-123.pdf".'}, content_base64: {type: 'string', description: 'The file\'s bytes in base64 (small files only).'}},
      required: ['company', 'document_id', 'file_name'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}},

  {name: 'list_advances', title: 'Avansai',
    description: 'Advances and overpayments that were registered when a bank transaction was reconciled (type "advance") and are not yet fully applied to an invoice: whose they are, the amount left, the bank transaction they came from. advance_id is for apply_advance.',
    inputSchema: {type: 'object', properties: {company: companyArg}, required: ['company'], additionalProperties: false}, annotations: {readOnlyHint: true, openWorldHint: false}},

  {name: 'apply_advance', title: 'Avanso pritaikymas sąskaitai',
    description: 'WRITES TO THE LEDGER. Applies an advance (list_advances) to a registered invoice of the same counterparty side – money received in advance to a sales invoice, money paid in advance to a purchase invoice: the invoice is paid by that amount and the advance account is reduced (the entry is dated the later of the invoice date and the payment date). Leave "amount" out to apply as much as the advance and the invoice allow. Refused in a locked period. Applying when the invoice is already paid or the advance is used up does nothing and says so. An applied advance cannot be taken back through the connector – a wrong one is corrected with an adjustment entry.',
    inputSchema: {type: 'object', properties: {company: companyArg, advance_id: {type: 'string'}, invoice_id: {type: 'string', description: 'From list_open_invoices.'}, amount: {type: 'string', description: 'Positive; default – the most that fits.'}}, required: ['company', 'advance_id', 'invoice_id'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}},

  {name: 'year_end_status', title: 'Metų uždarymo būsena',
    description: 'Where the closing of a financial year stands: the result of the year (profit positive), the income and expense accounts that still have balances, whether the closing entry is posted and whether the result has been moved to retained earnings. Does not write anything.',
    inputSchema: {type: 'object', properties: {company: companyArg, year: {type: 'integer', description: 'The financial year, e.g. 2025.'}}, required: ['company', 'year'], additionalProperties: false}, annotations: {readOnlyHint: true, openWorldHint: false}},

  {name: 'close_year', title: 'Metų uždarymas',
    description: `WRITES TO THE LEDGER. Closes a financial year the way the program's "Metų uždarymas" page does – use this, not post_journal_entry, so that the program itself treats the year as closed (reports then separate closing entries from the year's turnover).
– step "close": one entry dated 31 December brings every income and expense account (classes 5 and 6) to zero and puts the result into the current-year result account;
– step "transfer": dated 1 January of the next year, moves that result to retained earnings. Do it after "close", when the owners have approved the financial statements.
Do it only when all documents and bank transactions of the year are registered – check year_end_status and trial_balance first. A step already done does nothing and says so. An entry posted later in the closed year is picked up by running "close" (and "transfer") again. Either step is taken back with reverse_journal_entry.`,
    inputSchema: {type: 'object', properties: {company: companyArg, year: {type: 'integer'}, step: {type: 'string', enum: ['close', 'transfer']}}, required: ['company', 'year', 'step'], additionalProperties: false},
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false}},

  {name: 'list_journal_entries', title: 'Žurnalo įrašai',
    description: 'Journal entries of the general ledger, newest first, each with its lines, its source (invoice, bank, manual…), who made it (via "ai_connector" – made through this connector) and whether it has been reversed. Filter by period and by account.',
    inputSchema: {type: 'object', properties: {company: companyArg, from: {type: 'string', description: 'YYYY-MM-DD'}, to: {type: 'string', description: 'YYYY-MM-DD'}, account: {type: 'string', description: 'Only entries that touch this account.'}, limit: {type: 'integer', minimum: 1, maximum: 200}, offset: {type: 'integer', minimum: 0}},
      required: ['company'], additionalProperties: false}, annotations: {readOnlyHint: true, openWorldHint: false}},

  {name: 'trial_balance', title: 'Bandomasis balansas',
    description: 'Trial balance for a period: for every account with entries – opening balance, debit and credit turnover, closing balance (debit positive, credit negative), and whether the ledger balances. Use it to check the result against the source (the bank account\'s closing balance must equal the statement\'s).',
    inputSchema: {type: 'object', properties: {company: companyArg, from: {type: 'string', description: 'YYYY-MM-DD (default: 1 January of this year).'}, to: {type: 'string', description: 'YYYY-MM-DD (default: today).'}}, required: ['company'], additionalProperties: false},
    annotations: {readOnlyHint: true, openWorldHint: false}},
];

export const LEDGER_WRITES = ['approve_draft', 'undo_invoice_approval', 'post_journal_entry', 'reverse_journal_entry', 'reconcile_bank_transaction', 'undo_bank_reconciliation', 'apply_advance', 'close_year'];

export function ledgerTools({pool, config, call, resolve, member, audit, fail, now = () => new Date(), uploadMinutes = 15}) {
  const amount = (v, what, {positive = false} = {}) => {
    const t = String(v ?? '').trim().replace(/\s/g, '').replace(',', '.');
    if (!/^-?\d+(\.\d{1,2})?$/.test(t) || (positive && Number(t) <= 0)) fail(`${what}: suma „${v}“ neatpažinta (pvz. "125.40").`);
    return t;
  };
  // Cents, so that sums are exact.
  const cents = (v) => { const [i, f = ''] = String(v).replace('-', '').split('.'); return (String(v).trim().startsWith('-') ? -1n : 1n) * (BigInt(i || '0') * 100n + BigInt((f + '00').slice(0, 2))); };
  const fromCents = (c) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, '0')}`;
  const id = (v, what) => { const t = s(v, 20); if (!/^\d{1,18}$/.test(t)) fail(`Nurodykite ${what}.`); return t; };
  const open = async (user, a) => { const c = await resolve(user, a.company); return {c, row: await member(user, c)}; };
  /** For tools that change something: a clear answer at once for a person who may only look (the program refuses them too). */
  const openToWrite = async (user, a) => { const r = await open(user, a); if (r.c.role === 'readonly') fail(`Įmonėje „${r.c.name}“ turite tik peržiūros teises – šio veiksmo atlikti negalite.`); return r; };
  const two = (v) => fromCents(cents(String(v ?? '0')));
  const api = async (user, row, method, url, json) => (await call(user, row, method, url, json === undefined ? undefined : {json})).data;
  /** The program's answer when it refuses is an error for the tool; here "not found" is sometimes an answer. */
  const tryApi = async (user, row, method, url, json) => { try { return await api(user, row, method, url, json); } catch (e) { if (e.status === 404) return null; throw e; } };

  // ---------------------------------------------------------------- drafts
  async function loadDoc(user, row, documentId) {
    const d = await tryApi(user, row, 'GET', `/api/documents/${documentId}`);
    if (!d) fail(`Dokumentas #${documentId} šioje įmonėje nerastas (žr. list_inbox).`);
    const openP = (d.proposals || []).find((p) => p.status === 'open');
    const p = openP ? await api(user, row, 'GET', `/api/proposals/${openP.id}`) : null;
    return {d, p};
  }
  const CONFIRMABLE = {vat_checksum: 'counterparty.vatCode', currency_default_foreign: 'currency', vat_mismatch: 'sourceTotals.vat', net_mismatch: 'sourceTotals.net', gross_mismatch: 'sourceTotals.gross'};
  function problems(v) {
    return (v?.issues || []).filter((i) => i.level !== 'info').map((i) => {
      const dup = /^duplicate_(open|near)$/.exec(i.code || ''), num = /#(\d+)/.exec(i.message || '');
      const key = dup && num ? `${dup[1] === 'open' ? 'dup' : 'near'}:${num[1]}` : CONFIRMABLE[i.code] || (i.code === 'line_net_mismatch' ? i.field : null);
      return {level: i.level, blocks_approval: i.level === 'error', field: i.field || '', message: i.message, ...(key && {confirm_with: key})};
    });
  }
  function describeDraft(c, d, p, origin) {
    const url = `${origin}${c.url}#/deze/${d.id}`;
    const files = (d.files || []).filter((f) => f.role === 'original').map((f) => ({name: f.original_name, version: f.version}));
    const base = {company: c.slug, document_id: String(d.id), title: d.title || '', status: d.processing_status, original_attached: files.length > 0, ...(files.length && {files}),
      ...(d.invoices?.length && {registered_as: d.invoices.map((i) => ({invoice_id: String(i.id), register: i.register, number: `${i.series || ''} ${i.number || ''}`.trim(), issue_date: day(i.issue_date), gross: i.gross_total, journal_entry_id: String(i.journal_entry_id)}))})};
    if (!p) return {...base, draft: null, note: d.archived ? 'Dokumentas pašalintas iš sąrašų.' : d.invoices?.length ? 'Dokumentas jau užregistruotas – juodraščio nebėra.' : 'Atviro juodraščio nėra (dokumentas dar skaitomas arba ne sąskaita).', url};
    const x = p.data, v = p.validation || {}, comp = v.computed || {};
    const list = problems(v);
    return {...base, draft: {
      kind: p.kind, register: x.register, doc_type: x.docType, series: x.series || '', number: x.number || '', issue_date: x.issueDate || '', due_date: x.dueDate || '', currency: x.currency || 'EUR',
      counterparty: {name: x.counterparty?.name || '', company_code: x.counterparty?.companyCode || '', vat_code: x.counterparty?.vatCode || '', address: x.counterparty?.address || '', country: x.counterparty?.country || '', known_in_program: !!x.counterparty?.id},
      notes: x.notes || '',
      lines: (x.lines || []).map((l, i) => ({line: i + 1, description: l.description, quantity: l.quantity, unit: l.unit, unit_price: l.unitPrice, discount_percent: l.discount, vat_rate: l.vatRate, tax_code: l.taxCode || '',
        account: l.accountCode || '', line_type: l.lineType || '', vat_treatment: l.vatTreatment || '', net: comp.lines?.[i]?.net, vat: comp.lines?.[i]?.vat})),
      totals: {net: comp.net, vat: comp.vat, gross: comp.gross}, document_totals: x.sourceTotals && (x.sourceTotals.net || x.sourceTotals.gross) ? {net: x.sourceTotals.net, vat: x.sourceTotals.vat, gross: x.sourceTotals.gross} : undefined,
      would_post: (comp.entries || []).map((e) => ({account: e.account, debit: e.debit, credit: e.credit, description: e.description || ''})),
    }, ready_to_approve: !list.some((i) => i.blocks_approval), problems: list, url};
  }

  const impl = {
    async list_accounts(user, a, origin) {
      const {c, row} = await open(user, a);
      const rows = await api(user, row, 'GET', '/api/accounts?all=1');
      const q = fold(a.search);
      const out = rows.filter((r) => (a.include_inactive || (r.active && r.postable)) && (!a.type || r.type === a.type) && (!q || r.code.startsWith(s(a.search, 8)) || fold(r.name).includes(q)))
        .map((r) => ({code: r.code, name: r.name, type: r.type, ...(r.system_role && {system_role: r.system_role}), ...(!r.postable && {postable: false}), ...(!r.active && {active: false})}));
      return {company: c.slug, accounts: out, count: out.length, url: `${origin}${c.url}#/saskaitos`};
    },

    async get_draft(user, a, origin) {
      const {c, row} = await open(user, a);
      const {d, p} = await loadDoc(user, row, id(a.document_id, 'document_id'));
      return describeDraft(c, d, p, origin);
    },

    async update_draft(user, a, origin) {
      const {c, row} = await openToWrite(user, a);
      const docId = id(a.document_id, 'document_id');
      const {d, p} = await loadDoc(user, row, docId);
      if (!p) fail(d.invoices?.length ? `Dokumentas #${docId} jau užregistruotas – juodraščio keisti nebegalima. Registravimą atšaukia undo_invoice_approval.` : `Dokumentas #${docId} neturi atviro juodraščio.`);
      const x = structuredClone(p.data), changed = [];
      const set = (key, value, label) => { if (value !== undefined && String(x[key] ?? '') !== String(value)) { x[key] = value; changed.push(label); } };
      if (a.register !== undefined) set('register', ['purchase', 'sales'].includes(a.register) ? a.register : fail('„register“: "purchase" arba "sales".'), 'registras');
      if (a.doc_type !== undefined) set('docType', DOC_TYPES.includes(a.doc_type) ? a.doc_type : fail(`„doc_type“: ${DOC_TYPES.join(', ')}.`), 'dokumento tipas');
      if (a.series !== undefined) set('series', s(a.series, 20), 'serija');
      if (a.number !== undefined) set('number', s(a.number, 60), 'numeris');
      if (a.issue_date !== undefined) set('issueDate', ISO_DATE.test(a.issue_date) ? a.issue_date : fail('„issue_date“ turi būti YYYY-MM-DD.'), 'data');
      if (a.due_date !== undefined) set('dueDate', a.due_date === '' || ISO_DATE.test(a.due_date) ? a.due_date : fail('„due_date“ turi būti YYYY-MM-DD arba tuščia.'), 'apmokėjimo terminas');
      if (a.currency !== undefined) set('currency', /^[A-Za-z]{3}$/.test(a.currency) ? a.currency.toUpperCase() : fail('„currency“ – trijų raidžių valiutos kodas.'), 'valiuta');
      if (a.notes !== undefined) set('notes', s(a.notes, 1000), 'pastabos');
      if (a.counterparty) {
        const cp = {...(x.counterparty || {})}, was = JSON.stringify(cp);
        const put = (k, v) => { if (v !== undefined) cp[k] = v; };
        put('name', a.counterparty.name === undefined ? undefined : s(a.counterparty.name)); put('companyCode', a.counterparty.company_code === undefined ? undefined : s(a.counterparty.company_code, 20).replace(/\s/g, ''));
        put('vatCode', a.counterparty.vat_code === undefined ? undefined : s(a.counterparty.vat_code, 20).toUpperCase().replace(/\s/g, '')); put('address', a.counterparty.address === undefined ? undefined : s(a.counterparty.address));
        put('country', a.counterparty.country === undefined ? undefined : s(a.counterparty.country, 2).toUpperCase());
        // Another name or code may be another counterparty: the program links the record again by the new details.
        if (cp.name !== x.counterparty?.name || cp.companyCode !== x.counterparty?.companyCode) cp.id = null;
        if (JSON.stringify(cp) !== was) { x.counterparty = cp; changed.push('kontrahentas'); }
      }
      if (a.document_totals) { x.sourceTotals = {...(x.sourceTotals || {vatByRate: []}), ...Object.fromEntries(['net', 'vat', 'gross'].filter((k) => a.document_totals[k] !== undefined).map((k) => [k, a.document_totals[k] === '' ? '' : amount(a.document_totals[k], `document_totals.${k}`)]))}; changed.push('dokumento sumos'); }
      const lineFrom = (l, old = {}) => {
        const o = {...old};
        if (l.description !== undefined) o.description = s(l.description, 500);
        if (l.quantity !== undefined) o.quantity = s(l.quantity, 30).replace(',', '.');
        if (l.unit !== undefined) o.unit = s(l.unit, 20);
        if (l.unit_price !== undefined) { const v = s(l.unit_price, 30).replace(/\s/g, '').replace(',', '.'); if (!/^-?\d+(\.\d{1,6})?$/.test(v)) fail(`Kaina „${l.unit_price}“ neatpažinta (pvz. "125.40").`); o.unitPrice = v; }
        if (l.discount_percent !== undefined) o.discount = s(l.discount_percent, 30).replace(',', '.');
        if (l.vat_rate !== undefined) { const r = s(l.vat_rate, 10).replace('%', '').replace(',', '.'); if (r !== '' && !Number.isFinite(Number(r))) fail(`PVM tarifas „${l.vat_rate}“ neatpažintas.`); if (String(o.vatRate ?? '') !== r) { o.vatRate = r; if (l.tax_code === undefined) o.taxCode = ''; } }
        if (l.tax_code !== undefined) o.taxCode = s(l.tax_code, 10);
        if (l.account !== undefined) o.accountCode = s(l.account, 8);
        if (l.vat_treatment !== undefined) o.vatTreatment = VAT_TREATMENTS.includes(l.vat_treatment) ? l.vat_treatment : fail(`„vat_treatment“: ${VAT_TREATMENTS.join(', ')}.`);
        if (l.line_type !== undefined) o.lineType = LINE_TYPES.includes(l.line_type) ? l.line_type : fail(`„line_type“: ${LINE_TYPES.join(', ')}.`);
        return o;
      };
      if (Array.isArray(a.lines)) {
        x.lines = a.lines.map((l, i) => lineFrom({quantity: '1', unit: 'vnt.', discount_percent: '0', vat_rate: '', ...l}, {description: '', sku: '', sourceNet: '', productId: null, lineId: `m${Date.now().toString(36)}${i}`}));
        changed.push(`visos eilutės (${x.lines.length})`);
      }
      const removed = new Set();
      for (const ch of a.line_changes || []) {
        const i = Math.trunc(Number(ch.line)) - 1;
        if (!x.lines?.[i]) fail(`Eilutės ${ch.line} juodraštyje nėra (eilučių: ${x.lines?.length || 0}).`);
        if (ch.remove) { removed.add(i); continue; }
        const before = JSON.stringify(x.lines[i]);
        x.lines[i] = lineFrom(ch, x.lines[i]);
        if (JSON.stringify(x.lines[i]) !== before) changed.push(`${ch.line} eilutė`);
      }
      if (removed.size) { x.lines = x.lines.filter((_, i) => !removed.has(i)); changed.push(`pašalinta eilučių: ${removed.size}`); if (!x.lines.length) fail('Juodraštyje turi likti bent viena eilutė. Nereikalingą juodraštį šalina delete_draft.'); }
      if (a.set_account_for_all_lines !== undefined) {
        const code = s(a.set_account_for_all_lines, 8);
        let n = 0;
        x.lines = (x.lines || []).map((l) => { if (l.accountCode === code) return l; n++; return {...l, accountCode: code}; });
        if (n) changed.push(`sąskaita ${code} – ${n} eil.`);
      }
      // Accounts are checked here against the chart, so that a wrong code is named at once and not only at approval.
      const codes = [...new Set((x.lines || []).map((l) => l.accountCode).filter(Boolean))];
      if (codes.length && (a.lines || a.line_changes || a.set_account_for_all_lines !== undefined)) {
        const chart = new Map((await api(user, row, 'GET', '/api/accounts?all=1')).map((r) => [r.code, r]));
        for (const code of codes) { const acc = chart.get(code); if (!acc || !acc.active || !acc.postable) fail(`Sąskaitos ${code} įmonės sąskaitų plane nėra arba į ją registruoti negalima. Pasirinkite iš list_accounts.`); }
      }
      for (const key of a.confirm || []) {
        const k = s(key, 80);
        if (/^(dup|near):\d+$/.test(k)) { x.acknowledgements = {...(x.acknowledgements || {}), [k]: true}; changed.push(`patvirtinta: ${k}`); } else if (/^[a-zA-Z0-9_.]{1,80}$/.test(k)) { x.confirmations = {...(x.confirmations || {}), [k]: true}; changed.push(`patvirtinta: ${k}`); } else fail(`Patvirtinimo raktas „${k}“ neatpažintas – imkite iš get_draft „confirm_with“.`);
      }
      if (!changed.length) return {...describeDraft(c, d, p, origin), changed: [], message: 'Nieko nepakeista – juodraštis jau toks.'};
      const saved = await api(user, row, 'PUT', `/api/proposals/${p.id}`, {contentHash: p.content_hash, data: x});
      await audit(pool, user.id, 'mcp.draft_update', c.id, {documentId: docId, changed});
      const after = await loadDoc(user, row, docId);
      return {...describeDraft(c, after.d, after.p || saved, origin), changed, ledger: 'Į didžiąją knygą nieko neįrašyta – tai tebėra juodraštis.'};
    },

    async delete_draft(user, a, origin) {
      const {c, row} = await openToWrite(user, a);
      const docId = id(a.document_id, 'document_id');
      const {d} = await loadDoc(user, row, docId);
      const url = `${origin}${c.url}#/dokumentai/${docId}`;
      if (d.invoices?.length) fail(`Dokumentas #${docId} jau užregistruotas (sąskaita #${d.invoices[0].id}) – tai nebe juodraštis. Registravimą atšaukia undo_invoice_approval.`);
      if (d.archived) return {company: c.slug, document_id: docId, already_deleted: true, message: 'Juodraštis jau buvo pašalintas anksčiau.', url};
      await api(user, row, 'DELETE', `/api/documents/${docId}`);
      await audit(pool, user.id, 'mcp.draft_delete', c.id, {documentId: docId});
      return {company: c.slug, document_id: docId, deleted: true, changed: `Juodraštis „${d.title || docId}“ pašalintas iš dokumentų dėžutės; failai ir istorija liko archyve.`, ledger: 'Didžioji knyga nepaliesta.', url};
    },

    async approve_draft(user, a, origin) {
      const {c, row} = await openToWrite(user, a);
      const docId = id(a.document_id, 'document_id');
      const {d, p} = await loadDoc(user, row, docId);
      const invoiceInfo = async (invoiceId) => {
        const inv = await api(user, row, 'GET', `/api/invoices/${invoiceId}`);
        return {invoice_id: String(inv.id), register: inv.register, number: `${inv.series || ''} ${inv.number || ''}`.trim(), issue_date: day(inv.issue_date), counterparty: inv.counterparty_snapshot?.name || '', totals: {net: inv.net_total, vat: inv.vat_total, gross: inv.gross_total},
          journal_entry_id: String(inv.journal_entry_id), posted: (inv.entry || []).map((l) => ({account: l.account_code, name: l.account_name, debit: l.debit, credit: l.credit})),
          url: `${origin}${c.url}#/${inv.register === 'sales' ? 'pardavimai' : 'pirkimai'}/s/${inv.id}`};
      };
      if (!p) {
        if (d.invoices?.length) return {company: c.slug, document_id: docId, approved: true, already_approved: true, message: 'Dokumentas jau buvo patvirtintas anksčiau – antrą kartą nieko neįrašyta.', ...(await invoiceInfo(d.invoices.at(-1).id))};
        fail(`Dokumentas #${docId} neturi atviro juodraščio (būsena: ${d.processing_status}).`);
      }
      const list = problems(p.validation);
      if (p.blocking || list.some((i) => i.blocks_approval)) {
        return {company: c.slug, document_id: docId, approved: false, message: 'Nepatvirtinta: liko neišspręstų klaidų. Į didžiąją knygą nieko neįrašyta.', problems: list.filter((i) => i.blocks_approval), url: `${origin}${c.url}#/deze/${docId}`};
      }
      const r = await api(user, row, 'POST', `/api/proposals/${p.id}/approve`, {contentHash: p.content_hash});
      await audit(pool, user.id, 'mcp.draft_approve', c.id, {documentId: docId, invoiceId: String(r.invoiceId)});
      const info = await invoiceInfo(r.invoiceId);
      return {company: c.slug, document_id: docId, approved: true, ...(r.alreadyApproved && {already_approved: true}), changed: `Sąskaita ${info.number} užregistruota ${info.register === 'sales' ? 'pardavimų' : 'pirkimų'} registre ir įrašyta į didžiąją knygą (įrašas #${info.journal_entry_id}).`,
        warnings: list.filter((i) => !i.blocks_approval).map((i) => i.message), ...info};
    },

    async undo_invoice_approval(user, a, origin) {
      const {c, row} = await openToWrite(user, a);
      const reason = s(a.reason, 300);
      if (reason.length < 3) fail('Nurodykite atšaukimo priežastį („reason“).');
      let invoiceId = a.invoice_id ? id(a.invoice_id, 'invoice_id') : null;
      if (!invoiceId) {
        const {d, p} = await loadDoc(user, row, id(a.document_id, 'invoice_id arba document_id'));
        if (!d.invoices?.length) return {company: c.slug, document_id: String(d.id), already_undone: true, message: p ? 'Dokumentas nėra užregistruotas – tai juodraštis.' : 'Dokumentas nėra užregistruotas.', url: `${origin}${c.url}#/deze/${d.id}`};
        invoiceId = String((d.invoices.find((i) => i.doc_type !== 'correction') || d.invoices[0]).id);
      }
      const inv = await tryApi(user, row, 'GET', `/api/invoices/${invoiceId}`);
      if (!inv) return {company: c.slug, invoice_id: invoiceId, already_undone: true, message: `Sąskaitos #${invoiceId} registre nebėra – jos registravimas jau atšauktas.`};
      const number = `${inv.series || ''} ${inv.number || ''}`.trim();
      if (inv.register === 'purchase') {
        const r = await api(user, row, 'DELETE', `/api/invoices/${invoiceId}`);
        await audit(pool, user.id, 'mcp.invoice_undo', c.id, {invoiceId, number, reason, how: 'delete'});
        return {company: c.slug, invoice_id: invoiceId, undone: true, changed: `Pirkimo sąskaita ${number} išimta iš registro ir didžiosios knygos (įrašas #${inv.journal_entry_id} pašalintas; kas pašalinta – audito žurnale).${r.reopened ? ' Dokumentas grįžo į dokumentų dėžutę kaip juodraštis.' : ''}`,
          ...(r.reopened && {document_id: String(r.reopened), next: 'Pataisykite juodraštį (update_draft) ir patvirtinkite iš naujo, arba pašalinkite (delete_draft).'}), url: `${origin}${c.url}#/${r.reopened ? `deze/${r.reopened}` : 'pirkimai'}`};
      }
      if (inv.change?.annulled) return {company: c.slug, invoice_id: invoiceId, already_undone: true, message: `Sąskaita ${number} jau anuliuota.`, url: `${origin}${c.url}#/pardavimai/s/${invoiceId}`};
      const r = await api(user, row, 'POST', `/api/invoices/${invoiceId}/annul`, {reason});
      await audit(pool, user.id, 'mcp.invoice_undo', c.id, {invoiceId, number, reason, how: 'annul'});
      return {company: c.slug, invoice_id: invoiceId, undone: true, changed: `Pardavimo sąskaita ${number} anuliuota: jos sumos didžiojoje knygoje atšauktos (koregavimas #${r.correctionId}), numeris išlieka.`, url: `${origin}${c.url}#/pardavimai/s/${invoiceId}`};
    },

    // ---------------------------------------------------------------- journal
    async post_journal_entry(user, a, origin) {
      const {c, row} = await openToWrite(user, a);
      if (!ISO_DATE.test(a.date || '')) fail('„date“ turi būti YYYY-MM-DD.');
      const description = s(a.description, 300);
      if (!description) fail('Nurodykite įrašo aprašymą („description“).');
      const kind = a.kind === undefined ? 'manual' : ['manual', 'opening', 'adjustment'].includes(a.kind) ? a.kind : fail('„kind“: "manual", "opening" arba "adjustment".');
      if (!Array.isArray(a.lines) || a.lines.length < 2) fail('Įrašui reikia bent dviejų eilučių (debeto ir kredito).');
      let debit = 0n, credit = 0n;
      const lines = a.lines.map((l, i) => {
        const d = l.debit === undefined || l.debit === '' ? '0' : amount(l.debit, `${i + 1} eilutės debetas`), k = l.credit === undefined || l.credit === '' ? '0' : amount(l.credit, `${i + 1} eilutės kreditas`);
        if (cents(d) < 0n || cents(k) < 0n) fail(`${i + 1} eilutė: suma negali būti neigiama – sukeiskite debetą ir kreditą.`);
        if ((cents(d) === 0n) === (cents(k) === 0n)) fail(`${i + 1} eilutė: nurodykite arba debetą, arba kreditą (vieną iš jų).`);
        if (!/^\d{1,8}$/.test(s(l.account, 8))) fail(`${i + 1} eilutė: nurodykite sąskaitos kodą iš list_accounts.`);
        debit += cents(d); credit += cents(k);
        return {account: s(l.account, 8), debit: d, credit: k, description: s(l.description, 200), cp: l.counterparty};
      });
      if (debit !== credit) fail(`Įrašas nesubalansuotas: debetas ${fromCents(debit)}, kreditas ${fromCents(credit)} (skirtumas ${fromCents(debit - credit)}). Nieko neįrašyta.`);
      const created = [];
      for (const l of lines) { if (l.cp) l.counterpartyId = await counterparty(user, row, l.cp, created); delete l.cp; }
      // The same request (or, without a request_id, the same entry) is posted once.
      const key = `mcp:${sha(JSON.stringify([c.id, user.id, s(a.request_id, 200) ? ['r', s(a.request_id, 200)] : ['c', a.date, description, kind, lines]])).slice(0, 40)}`;
      const r = await api(user, row, 'POST', '/api/journal', {date: a.date, description, kind, lines, idempotencyKey: key});
      const url = `${origin}${c.url}#/ataskaitos/zurnalas`;
      if (r.duplicate) {
        const e = await api(user, row, 'GET', `/api/journal/${r.id}`);
        const listed = (await api(user, row, 'GET', `/api/journal?from=${day(e.entry_date)}&to=${day(e.entry_date)}&limit=200`)).items.find((x) => String(x.id) === String(r.id));
        return {company: c.slug, posted: false, already_posted: true, entry_id: String(r.id), date: day(e.entry_date), description: e.description,
          message: `Toks įrašas jau užregistruotas anksčiau (#${r.id}) – antras nesukurtas.${listed?.reversed_by ? ` Tas įrašas atšauktas (#${listed.reversed_by}).` : ''} Jei tikrai reikia dar vieno tokio paties įrašo, kvieskite su nauju „request_id“.`, url};
      }
      await audit(pool, user.id, 'mcp.journal_post', c.id, {entryId: String(r.id), kind, date: a.date, amount: fromCents(debit)});
      return {company: c.slug, posted: true, entry_id: String(r.id), date: a.date, kind, total: fromCents(debit), changed: `Į didžiąją knygą įrašytas ${kind === 'opening' ? 'pradinių likučių ' : kind === 'adjustment' ? 'koregavimo ' : ''}įrašas #${r.id} (${fromCents(debit)} €): ${lines.map((l) => `${cents(l.debit) ? 'D' : 'K'} ${l.account} ${cents(l.debit) ? l.debit : l.credit}`).join(', ')}.`,
        ...(created.length && {counterparties_created: created}), url};
    },

    async reverse_journal_entry(user, a, origin) {
      const {c, row} = await openToWrite(user, a);
      const entryId = id(a.entry_id, 'entry_id');
      const reason = s(a.reason, 200);
      if (reason.length < 3) fail('Nurodykite atšaukimo priežastį („reason“).');
      const e = await tryApi(user, row, 'GET', `/api/journal/${entryId}`);
      if (!e) fail(`Įrašas #${entryId} nerastas (žr. list_journal_entries).`);
      if (['invoice', 'invoice_correction', 'purchase', 'sales'].includes(e.source_type) || e.source?.type === 'invoice') fail(`Įrašas #${entryId} yra sąskaitos įrašas – jį atšaukia undo_invoice_approval.`);
      if (e.source_type === 'bank') fail(`Įrašas #${entryId} yra banko operacijos sudengimas – jį atšaukia undo_bank_reconciliation (transaction_id ${e.source_id}).`);
      if (e.source_type === 'reversal') fail(`Įrašas #${entryId} pats yra atšaukimo įrašas. Jei atšaukta per klaidą – užregistruokite pradinį įrašą iš naujo (post_journal_entry su nauju request_id).`);
      const date = a.date === undefined ? day(e.entry_date) : ISO_DATE.test(a.date) ? a.date : fail('„date“ turi būti YYYY-MM-DD.');
      const r = await api(user, row, 'POST', `/api/journal/${entryId}/reverse`, {date, reason});
      const url = `${origin}${c.url}#/ataskaitos/zurnalas`;
      if (r.duplicate) return {company: c.slug, entry_id: entryId, reversed: true, already_reversed: true, reversal_entry_id: String(r.id), message: `Įrašas #${entryId} jau buvo atšauktas (#${r.id}) – antrą kartą nieko neįrašyta.`, url};
      await audit(pool, user.id, 'mcp.journal_reverse', c.id, {entryId, reversal: String(r.id), reason});
      return {company: c.slug, entry_id: entryId, reversed: true, reversal_entry_id: String(r.id), date, changed: `Įrašas #${entryId} („${e.description}“) atšauktas storno įrašu #${r.id} (${date}); abu matomi žurnale.`, url};
    },

    async list_journal_entries(user, a, origin) {
      const {c, row} = await open(user, a);
      const q = new URLSearchParams({limit: String(Math.min(Math.max(Math.trunc(Number(a.limit)) || 50, 1), 200)), offset: String(Math.max(Math.trunc(Number(a.offset)) || 0, 0))});
      if (ISO_DATE.test(a.from || '')) q.set('from', a.from);
      if (ISO_DATE.test(a.to || '')) q.set('to', a.to);
      if (a.account) q.set('account', s(a.account, 8));
      const data = await api(user, row, 'GET', `/api/journal?${q}`);
      return {company: c.slug, entries: data.items.map((e) => ({entry_id: String(e.id), date: day(e.entry_date), description: e.description, source: e.source_type, ...(e.source_id && {source_id: e.source_id}), amount: two(e.amount),
        lines: (e.lines || []).map((l) => ({account: l.account, ...(Number(l.debit) ? {debit: two(l.debit)} : {credit: two(l.credit)}), ...(l.description && {description: l.description})})),
        made_by: e.created_by_name || '', ...(e.via && {via: e.via}), ...(e.reversed_by && {reversed_by_entry: String(e.reversed_by)}), ...(e.reverses_entry_id && {reverses_entry: String(e.reverses_entry_id)})})), more: data.hasMore, url: `${origin}${c.url}#/ataskaitos/zurnalas`};
    },

    async trial_balance(user, a, origin) {
      const {c, row} = await open(user, a);
      const q = new URLSearchParams();
      if (ISO_DATE.test(a.from || '')) q.set('from', a.from);
      if (ISO_DATE.test(a.to || '')) q.set('to', a.to);
      const rep = await api(user, row, 'GET', `/api/reports/trial-balance?${q}`);
      return {company: c.slug, period: rep.filters, accounts: rep.rows.map((r) => ({code: r.code, name: r.name, type: r.type, opening: r.opening, debit: r.debit, credit: r.credit, closing: r.closing})),
        totals: rep.totals, balanced: rep.balanced, note: 'Debetas teigiamas, kreditas neigiamas. Pradinis likutis – įrašai iki laikotarpio pradžios.', url: `${origin}${c.url}#/ataskaitos/bandomasis`};
    },

    // ---------------------------------------------------------------- bank
    async list_open_invoices(user, a, origin) {
      const {c, row} = await open(user, a);
      const q = new URLSearchParams();
      if (['purchase', 'sales'].includes(a.register)) q.set('register', a.register);
      if (a.search) q.set('q', s(a.search, 100));
      const rows = await api(user, row, 'GET', `/api/bank/open-invoices?${q}`);
      return {company: c.slug, invoices: rows.map((i) => ({invoice_id: String(i.id), register: i.register, number: `${i.series || ''} ${i.number || ''}`.trim(), counterparty: i.counterparty_name, issue_date: day(i.issue_date), due_date: day(i.due_date), gross: i.gross_total, unpaid: i.outstanding, currency: i.currency})),
        note: rows.length >= 100 ? 'Rodoma 100 – susiaurinkite paiešką.' : undefined, url: `${origin}${c.url}#/bankas`};
    },

    async get_bank_transaction(user, a, origin) {
      const {c, row} = await open(user, a);
      const t = await loadTx(user, row, id(a.transaction_id, 'transaction_id'));
      return describeTx(c, t, origin);
    },

    async reconcile_bank_transaction(user, a, origin) {
      const {c, row} = await openToWrite(user, a);
      const txId = id(a.transaction_id, 'transaction_id');
      const t = await loadTx(user, row, txId);
      if (t.status === 'approved') return {...describeTx(c, t, origin), reconciled: true, already_reconciled: true, message: 'Operacija jau sudengta anksčiau – antrą kartą nieko neįrašyta. Jei sudengta ne taip, pirma undo_bank_reconciliation.'};
      if (t.status === 'ignored') fail('Operacija pažymėta kaip dublikatas – ji nesudengiama.');
      if (!Array.isArray(a.allocations) || !a.allocations.length) fail('Nurodykite „allocations“ – kam skirta operacija.');
      const total = cents(amount(t.amount, 'operacijos suma')), sign = total < 0n ? -1n : 1n;
      const created = [];
      // Each part in the program's own terms; "effect" is what it adds to the bank account.
      const parts = [];
      for (const [i, x] of a.allocations.entries()) {
        const n = i + 1, given = x.amount === undefined || x.amount === '' ? null : cents(amount(x.amount, `${n} dalis`, {positive: true}));
        if (x.type === 'invoice') {
          const inv = await tryApi(user, row, 'GET', `/api/invoices/${id(x.invoice_id, `${n} dalies invoice_id`)}`);
          if (!inv) fail(`${n} dalis: sąskaita #${x.invoice_id} nerasta (žr. list_open_invoices).`);
          const unpaid = cents(amount(inv.balance?.outstanding ?? '0', 'sąskaitos likutis'));
          if (unpaid === 0n) fail(`${n} dalis: sąskaita ${inv.series || ''} ${inv.number} jau visa apmokėta.`);
          const dir = (inv.register === 'sales' ? 1n : -1n) * (unpaid < 0n ? -1n : 1n);
          parts.push({kind: 'invoice', invoiceId: String(inv.id), given, dir, cap: unpaid < 0n ? -unpaid : unpaid, own: unpaid < 0n ? -1n : 1n, label: `${inv.series || ''} ${inv.number}`.trim()});
        } else if (x.type === 'account') {
          if (!/^\d{1,8}$/.test(s(x.account, 8))) fail(`${n} dalis: nurodykite sąskaitos kodą („account“) iš list_accounts.`);
          if (!s(x.note)) fail(`${n} dalis: nurodykite, kas tai per operacija („note“).`);
          parts.push({kind: 'other', accountCode: s(x.account, 8), note: s(x.note, 300), given, dir: sign, own: sign, cp: x.counterparty});
        } else if (x.type === 'bank_fee') {
          parts.push({kind: 'fee', accountCode: x.account ? s(x.account, 8) : undefined, note: s(x.note, 300) || 'Banko mokestis', given, dir: -1n, own: 1n});
        } else if (x.type === 'advance' || x.type === 'own_transfer') {
          parts.push({kind: x.type, note: s(x.note, 300), given, dir: sign, own: sign, cp: x.counterparty});
        } else fail(`${n} dalis: „type“ – invoice, account, bank_fee, advance arba own_transfer.`);
      }
      const unset = parts.filter((p) => p.given === null);
      if (unset.length > 1) fail('Suma („amount“) gali būti praleista tik vienoje dalyje – ji gauna likutį. Kitoms nurodykite sumas.');
      const sumGiven = parts.reduce((acc, p) => acc + (p.given === null ? 0n : p.given * p.dir), 0n);
      if (unset.length) {
        const rest = (total - sumGiven) * unset[0].dir;
        if (rest <= 0n) fail(`Likusi suma ${fromCents(total - sumGiven)} netinka šiai daliai – patikrinkite sumas ir operacijos kryptį (operacija ${t.amount}).`);
        unset[0].given = rest;
      }
      for (const p of parts) if (p.kind === 'invoice' && p.given > p.cap) fail(`Sąskaitai ${p.label} skiriama ${fromCents(p.given)}, o neapmokėta tik ${fromCents(p.cap)}. Perteklių priskirkite kitai sąskaitai arba avansui (type "advance").`);
      const effect = parts.reduce((acc, p) => acc + p.given * p.dir, 0n);
      if (effect !== total) fail(`Dalių suma ${fromCents(effect)} nelygi operacijos sumai ${t.amount} (skirtumas ${fromCents(total - effect)}). Nieko neįrašyta.`);
      const allocations = [];
      for (const p of parts) {
        const counterpartyId = p.cp ? await counterparty(user, row, p.cp, created) : undefined;
        allocations.push({kind: p.kind, amount: fromCents(p.given * p.own), ...(p.invoiceId && {invoiceId: p.invoiceId}), ...(p.accountCode && {accountCode: p.accountCode}), ...(counterpartyId && {counterpartyId}), note: p.note || '', evidence: ['Nurodyta per AI jungtį.']});
      }
      const openP = (t.proposals || []).find((p) => p.status === 'open');
      const saved = await api(user, row, 'PUT', `/api/bank/transactions/${txId}/proposal`, {contentHash: openP?.content_hash, kind: parts[0].kind === 'invoice' ? 'invoice' : parts[0].kind, allocations});
      const entries = (saved.validation?.entries || []).map((e) => ({account: e.account, debit: e.debit, credit: e.credit, description: e.description || ''}));
      const errors = (saved.validation?.issues || []).filter((i) => i.level === 'error').map((i) => i.message);
      const url = `${origin}${c.url}#/bankas/tx/${txId}`;
      if (saved.blocking) return {company: c.slug, transaction_id: txId, reconciled: false, message: 'Nesudengta: liko neišspręstų klaidų. Į didžiąją knygą nieko neįrašyta.', problems: errors, url};
      if (a.preview_only) return {company: c.slug, transaction_id: txId, reconciled: false, preview: true, would_post: entries, message: 'Tik peržiūra – į didžiąją knygą nieko neįrašyta. Paskirstymas išsaugotas kaip pasiūlymas.', url};
      const r = await api(user, row, 'POST', `/api/bank/transactions/${txId}/approve`, {contentHash: saved.content_hash});
      await audit(pool, user.id, 'mcp.bank_reconcile', c.id, {transactionId: txId, journalEntryId: String(r.journalEntryId), allocations: allocations.map((x) => ({kind: x.kind, invoiceId: x.invoiceId, accountCode: x.accountCode, amount: x.amount}))});
      return {company: c.slug, transaction_id: txId, reconciled: true, journal_entry_id: String(r.journalEntryId), posted: entries,
        changed: `Banko operacija ${day(t.booking_date)} ${t.amount} ${t.currency} sudengta ir įrašyta į didžiąją knygą (įrašas #${r.journalEntryId}): ${parts.map((p) => (p.kind === 'invoice' ? `sąskaita ${p.label} ${fromCents(p.given)}` : p.kind === 'fee' ? `mokestis ${fromCents(p.given)}` : p.kind === 'other' ? `sąskaita ${p.accountCode} ${fromCents(p.given)}` : `${p.kind === 'advance' ? 'avansas' : 'pervedimas tarp savų sąskaitų'} ${fromCents(p.given)}`)).join(', ')}.`,
        ...(created.length && {counterparties_created: created}), url};
    },

    async undo_bank_reconciliation(user, a, origin) {
      const {c, row} = await openToWrite(user, a);
      const txId = id(a.transaction_id, 'transaction_id');
      const reason = s(a.reason, 200);
      if (reason.length < 5) fail('Nurodykite, kodėl sudengimas atšaukiamas („reason“, bent 5 simboliai).');
      const t = await loadTx(user, row, txId);
      const url = `${origin}${c.url}#/bankas/tx/${txId}`;
      if (t.status !== 'approved') return {company: c.slug, transaction_id: txId, undone: false, already_open: true, message: 'Operacija nesudengta – atšaukti nėra ko.', status: t.status, url};
      const r = await api(user, row, 'POST', `/api/bank/transactions/${txId}/undo`, {reason});
      await audit(pool, user.id, 'mcp.bank_undo', c.id, {transactionId: txId, reversed: r.reversedEntries, reason});
      return {company: c.slug, transaction_id: txId, undone: true, reversed_entries: r.reversedEntries, reversal_entries: r.reversalEntries,
        changed: `Banko operacijos ${day(t.booking_date)} ${t.amount} ${t.currency} sudengimas atšauktas: įrašas #${r.reversedEntries.join(', #')} atšauktas storno įrašu #${r.reversalEntries.join(', #')}, operacija grįžo į nesudengtas, jos sąskaitos vėl neapmokėtos.`, url};
    },

    async list_advances(user, a, origin) {
      const {c, row} = await open(user, a);
      const rows = await api(user, row, 'GET', '/api/bank/advances');
      return {company: c.slug, advances: rows.map((x) => ({advance_id: String(x.id), kind: x.kind, direction: Number(x.amount) < 0 ? 'paid by the company' : 'received by the company', counterparty: x.counterparty_name || x.payer || '', date: day(x.booking_date),
        amount: two(String(x.amount).replace('-', '')), left: two(String(x.remaining).replace('-', '')), transaction_id: String(x.transaction_id), purpose: x.reference || ''})), url: `${origin}${c.url}#/bankas/avansai`};
    },

    async apply_advance(user, a, origin) {
      const {c, row} = await openToWrite(user, a);
      const advId = id(a.advance_id, 'advance_id'), invoiceId = id(a.invoice_id, 'invoice_id');
      const url = `${origin}${c.url}#/bankas/avansai`;
      const inv = await tryApi(user, row, 'GET', `/api/invoices/${invoiceId}`);
      if (!inv) fail(`Sąskaita #${invoiceId} nerasta (žr. list_open_invoices).`);
      const number = `${inv.series || ''} ${inv.number || ''}`.trim();
      const adv = (await api(user, row, 'GET', '/api/bank/advances')).find((x) => String(x.id) === advId);
      // Nothing left on one side: the application was made before (or is not needed) – nothing is posted.
      if (cents(two(inv.balance?.outstanding ?? '0')) === 0n) return {company: c.slug, applied: false, already_applied: true, message: `Sąskaita ${number} jau visa apmokėta – nieko neįrašyta.`, url};
      if (!adv) return {company: c.slug, applied: false, already_applied: true, message: `Avansas #${advId} jau visas pritaikytas arba tokio nėra (žr. list_advances) – nieko neįrašyta.`, url};
      // Without an amount: as much as both the advance and the invoice allow.
      const abs = (v) => { const x = cents(two(v)); return x < 0n ? -x : x; };
      const most = abs(adv.remaining) < abs(inv.balance.outstanding) ? abs(adv.remaining) : abs(inv.balance.outstanding);
      const body = {invoiceId, amount: a.amount === undefined || a.amount === '' ? fromCents(most) : amount(a.amount, 'Suma', {positive: true})};
      const r = await api(user, row, 'POST', `/api/bank/advances/${advId}/apply`, body);
      const after = await api(user, row, 'GET', `/api/invoices/${invoiceId}`);
      await audit(pool, user.id, 'mcp.advance_apply', c.id, {advanceId: advId, invoiceId, journalEntryId: String(r.journalEntryId)});
      return {company: c.slug, applied: true, journal_entry_id: String(r.journalEntryId), advance_left: two(r.remaining), invoice_unpaid: two(after.balance?.outstanding ?? '0'),
        changed: `Avansas pritaikytas sąskaitai ${number} ir įrašytas į didžiąją knygą (įrašas #${r.journalEntryId}). Avanso likutis ${two(r.remaining)}, sąskaitos neapmokėta ${two(after.balance?.outstanding ?? '0')}.`, url};
    },

    // ---------------------------------------------------------------- year end
    async year_end_status(user, a, origin) {
      const {c, row} = await open(user, a);
      return yearState(c, await api(user, row, 'GET', `/api/year-end?year=${year(a.year)}`), origin);
    },

    async close_year(user, a, origin) {
      const {c, row} = await openToWrite(user, a);
      const y = year(a.year), url = `${origin}${c.url}#/metu-uzdarymas`;
      const st = await api(user, row, 'GET', `/api/year-end?year=${y}`);
      if (a.step === 'close') {
        if (!st.open) return {...yearState(c, st, origin), done: false, already_done: true, message: st.closing ? `${y} m. pajamų ir sąnaudų sąskaitos jau uždarytos (įrašas #${st.closing.id}) – nieko neįrašyta.` : `${y} m. pajamų ir sąnaudų sąskaitose likučių nėra – uždaryti nėra ko.`};
        const r = await api(user, row, 'POST', '/api/year-end/close', {year: y});
        await audit(pool, user.id, 'mcp.year_close', c.id, {year: y, entryId: r.entryId, result: r.result});
        return {...yearState(c, await api(user, row, 'GET', `/api/year-end?year=${y}`), origin), done: true, journal_entry_id: r.entryId,
          changed: `${y} m. pajamų ir sąnaudų sąskaitos uždarytos ${y}-12-31 įrašu #${r.entryId}; metų rezultatas ${r.result} (${Number(r.result) < 0 ? 'nuostolis' : 'pelnas'}) – sąskaitoje ${st.currentAccount}.`, url};
      }
      if (a.step === 'transfer') {
        if (st.open) fail(`Pirmiausia uždarykite ${y} m. pajamų ir sąnaudų sąskaitas (step "close"). Nieko neįrašyta.`);
        if (cents(two(st.remaining341)) === 0n) return {...yearState(c, st, origin), done: false, already_done: true, message: st.transfer ? `${y} m. rezultatas į sąskaitą ${st.retainedAccount} jau perkeltas (įrašas #${st.transfer.id}) – nieko neįrašyta.` : `Sąskaitoje ${st.currentAccount} likučio nėra – perkelti nėra ko.`};
        const r = await api(user, row, 'POST', '/api/year-end/transfer', {year: y});
        await audit(pool, user.id, 'mcp.year_transfer', c.id, {year: y, entryId: r.entryId, amount: r.amount});
        return {...yearState(c, await api(user, row, 'GET', `/api/year-end?year=${y}`), origin), done: true, journal_entry_id: r.entryId,
          changed: `${y} m. rezultatas ${r.amount} perkeltas iš ${st.currentAccount} į ${st.retainedAccount} ${y + 1}-01-01 įrašu #${r.entryId}${r.supplementary ? ' (papildomas perkėlimas po vėlesnio įrašo)' : ''}.`, url};
      }
      return fail('„step“: "close" arba "transfer".');
    },

    // ---------------------------------------------------------------- the original of an existing document
    async attach_file_to_document(user, a, origin) {
      const {c, row} = await open(user, a);
      const docId = id(a.document_id, 'document_id');
      const name = s(a.file_name, 150).replace(/[\\/]/g, '_');
      if (!/\.[a-z0-9]{2,5}$/i.test(name)) fail('Nurodykite failo vardą su plėtiniu („file_name“), pvz. "saskaita.pdf".');
      if (c.role === 'readonly') fail(`Įmonėje „${c.name}“ turite tik peržiūros teises – failų prisegti negalite.`);
      const {d} = await loadDoc(user, row, docId);
      if (d.archived) fail(`Dokumentas #${docId} pašalintas iš sąrašų – failo prie jo prisegti negalima.`);
      if (a.content_base64 !== undefined && a.content_base64 !== '') {
        const text = String(a.content_base64).replace(/^data:[^,]*,/, '').replace(/\s/g, '');
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 === 1) fail('„content_base64“ nėra base64 tekstas.');
        const buffer = Buffer.from(text, 'base64');
        if (!buffer.length) fail('Failas tuščias.');
        if (buffer.length > MAX_INLINE_FILE) fail(`Failas per didelis siųsti tekstu (${Math.round(buffer.length / 1024)} KB, riba ${MAX_INLINE_FILE / 1048576} MB). Kvieskite be „content_base64“ – gausite vienkartinį įkėlimo adresą.`);
        return attach(user, c, row, d, {name, buffer, mime: 'application/octet-stream'}, origin, 'inline');
      }
      const token = crypto.randomBytes(24).toString('hex');
      const t = now();
      await pool.query('INSERT INTO mcp_uploads(token_hash, user_id, company_id, kind, file_name, iban, document_id, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [sha(token), user.id, c.id, 'attachment', name, '', docId, t, new Date(t.getTime() + uploadMinutes * 60000)]);
      const url = `${origin}/mcp/upload/${token}`;
      return {company: c.slug, document_id: docId, upload_url: url, method: 'PUT', body: 'the raw bytes of the file', valid_minutes: uploadMinutes, max_megabytes: Math.round(config.maxUploadBytes / 1048576), example: `curl -sS -T "${name}" "${url}"`,
        note: 'The address works once. The file is attached to this document – no new inbox entry is made. Do not show the address to anyone else.'};
    },
  };

  const year = (v) => { const y = Number(v); if (!Number.isInteger(y) || y < 2000 || y > 2100) fail('Nurodykite metus („year“), pvz. 2025.'); return y; };
  function yearState(c, st, origin) {
    return {company: c.slug, year: st.year, result: two(st.result), result_is: Number(st.result) < 0 ? 'loss' : 'profit',
      income_and_expense_accounts_open: st.accounts.length, ...(st.accounts.length && {open_accounts: st.accounts.slice(0, 60).map((x) => ({code: x.code, name: x.name, balance: two(x.bal)}))}),
      closed: !st.open && !!st.closing, ...(st.closing && {closing_entry_id: String(st.closing.id)}), result_transferred: !!st.transfer && cents(two(st.remaining341)) === 0n, ...(st.transfer && {transfer_entry_id: String(st.transfer.id)}),
      current_result_account: st.currentAccount, retained_earnings_account: st.retainedAccount, left_in_current_result_account: two(st.remaining341), url: `${origin}${c.url}#/metu-uzdarymas`};
  }

  /** Attaches the file as the document's original; the same bytes are not attached twice. */
  async function attach(user, c, row, d, file, origin, via) {
    const url = `${origin}${c.url}#/dokumentai/${d.id}`;
    const digest = crypto.createHash('sha256').update(file.buffer).digest('hex');
    const same = (d.files || []).find((f) => f.role === 'original' && f.sha256 === digest);
    if (same) return {company: c.slug, document_id: String(d.id), attached: false, already_attached: true, message: `Šis failas prie dokumento jau prisegtas („${same.original_name}“) – antrą kartą nepridėtas.`, url};
    const r = (await call(user, row, 'POST', `/api/documents/${d.id}/versions`, {files: [file], fields: {note: 'Originalas prisegtas per AI jungtį'}})).data;
    await audit(pool, user.id, 'mcp.file_attach', c.id, {documentId: String(d.id), fileId: String(r.fileId), via});
    return {company: c.slug, document_id: String(d.id), attached: true, file: file.name, version: r.version, changed: `Failas „${file.name}“ prisegtas prie dokumento #${d.id} „${d.title || ''}“ kaip originalas (${r.version} versija). Naujas dėžutės įrašas nesukurtas, juodraščio duomenys nepakeisti.`, ledger: 'Didžioji knyga nepaliesta.', url};
  }
  /** For the one-time upload address (see upload() in mcp.mjs). */
  async function attachUploaded(user, c, row, documentId, file, origin) {
    const {d} = await loadDoc(user, row, documentId);
    if (d.archived) fail(`Dokumentas #${documentId} pašalintas iš sąrašų – failo prie jo prisegti negalima.`);
    return attach(user, c, row, d, file, origin, 'file');
  }

  async function loadTx(user, row, txId) {
    const t = await tryApi(user, row, 'GET', `/api/bank/transactions/${txId}`);
    if (!t) fail(`Banko operacija #${txId} šioje įmonėje nerasta (žr. list_bank_transactions).`);
    return t;
  }
  function describeTx(c, t, origin) {
    const p = (t.proposals || []).find((x) => x.status === 'open');
    const entryIds = [...new Set((t.allocations || []).map((x) => String(x.journal_entry_id)))];
    return {company: c.slug, transaction_id: String(t.id), date: day(t.booking_date), amount: t.amount, currency: t.currency, direction: Number(t.amount) < 0 ? 'paid out' : 'received', counterparty: t.counterparty_name || '', counterparty_iban: t.counterparty_iban || '',
      purpose: t.reference || t.description || '', bank_account: `${t.account_name} (${t.account_iban})`, bank_ledger_account: t.ledger_account, status: t.status,
      ...(t.status === 'approved' && {reconciled_as: (t.allocations || []).map((x) => ({type: x.kind === 'other' ? 'account' : x.kind === 'fee' ? 'bank_fee' : x.kind, amount: x.amount, ...(x.invoice_id && {invoice_id: String(x.invoice_id), invoice: `${x.series || ''} ${x.number || ''}`.trim()}), ...(x.account_code && {account: x.account_code}), ...(x.note && {note: x.note})})), journal_entry_ids: entryIds}),
      ...(p && {suggestion: {explanation: p.data?.explanation || '', candidate_invoices: (p.data?.candidates || []).slice(0, 10).map((x) => ({invoice_id: String(x.invoiceId ?? x.id ?? ''), number: x.label, counterparty: x.counterparty, unpaid: x.outstanding, evidence: (x.evidence || []).join(' ')})),
        problems: (p.validation?.issues || []).filter((i) => i.level === 'error').map((i) => i.message)}}),
      url: `${origin}${c.url}#/bankas/tx/${t.id}`};
  }

  /** The counterparty's record in the company: by company code, else by exact name; made when there is none. */
  async function counterparty(user, row, cp, created) {
    const name = s(cp?.name), code = s(cp?.company_code, 20).replace(/\s/g, '');
    if (!name) fail('Kontrahentui nurodykite pavadinimą („counterparty.name“).');
    const found = (await api(user, row, 'GET', `/api/counterparties?limit=50&q=${encodeURIComponent(code || name.slice(0, 100))}`)).items || [];
    const hit = (code && found.find((x) => x.company_code === code)) || found.find((x) => fold(x.name) === fold(name) && (!code || !x.company_code));
    if (hit) return String(hit.id);
    const made = await api(user, row, 'POST', '/api/counterparties', {name, company_code: code, country: 'LT'});
    created.push({name: made.name, ...(code && {company_code: code})});
    return String(made.id);
  }

  return {impl, attachUploaded};
}
