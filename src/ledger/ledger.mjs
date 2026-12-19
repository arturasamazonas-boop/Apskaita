// Double-entry posting. Every posting passes server validation here and the
// database's deferred balance trigger, period-lock trigger and immutability triggers.
import {AppError} from '../db.mjs';
import {currentVia} from '../lib/via.mjs';
import {money, toUnits} from '../lib/money.mjs';

export async function roleAccounts(db) {
  const r = await db.query('SELECT system_role, code FROM accounts WHERE system_role IS NOT NULL');
  return Object.fromEntries(r.rows.map((x) => [x.system_role, x.code]));
}

export async function roleAccount(db, role) {
  const code = (await roleAccounts(db))[role];
  if (!code) throw new AppError(422, 'mapping_missing', `Nenustatyta sąskaita vaidmeniui „${role}“ (Nustatymai → Kontavimo susiejimai).`);
  return code;
}

export function validateLines(lines) {
  const errors = [];
  if (!Array.isArray(lines) || lines.length < 2) errors.push('Įrašas turi turėti bent dvi eilutes.');
  let d = 0n, c = 0n;
  for (const [i, l] of (lines || []).entries()) {
    const dr = toUnits(l.debit || '0'), cr = toUnits(l.credit || '0');
    if (!l.account) errors.push(`${i + 1} eilutė: nenurodyta sąskaita.`);
    if (dr < 0n || cr < 0n) errors.push(`${i + 1} eilutė: neigiamos sumos neleidžiamos.`);
    if ((dr === 0n) === (cr === 0n)) errors.push(`${i + 1} eilutė: nurodykite arba debetą, arba kreditą.`);
    d += dr; c += cr;
  }
  if (d !== c) errors.push(`Debetas (${money.norm(d)}) nelygus kreditui (${money.norm(c)}).`);
  if (d === 0n) errors.push('Įrašo suma lygi nuliui.');
  return {ok: errors.length === 0, errors, debit: money.norm(d), credit: money.norm(c)};
}

/**
 * Post a journal entry inside the caller's transaction. Idempotent per key:
 * a repeated key returns the existing entry and never posts twice.
 */
export async function postEntry(db, {date, description, sourceType, sourceId = null, idempotencyKey, lines, userId = null, reversesEntryId = null}) {
  if (!idempotencyKey) throw new Error('idempotencyKey required');
  const norm = lines.filter((l) => !money.isZero(l.debit || '0') || !money.isZero(l.credit || '0')).map((l) => ({
    account: String(l.account), debit: money.norm(l.debit || '0'), credit: money.norm(l.credit || '0'),
    counterpartyId: l.counterpartyId || null, description: l.description || '',
  }));
  const v = validateLines(norm);
  if (!v.ok) throw new AppError(422, 'unbalanced', v.errors.join(' '), {errors: v.errors});
  const codes = [...new Set(norm.map((l) => l.account))];
  const acc = await db.query('SELECT code FROM accounts WHERE code = ANY($1) AND active AND postable', [codes]);
  if (acc.rowCount !== codes.length) {
    const found = new Set(acc.rows.map((r) => r.code));
    throw new AppError(422, 'bad_account', `Nežinoma arba neaktyvi sąskaita: ${codes.filter((c) => !found.has(c)).join(', ')}`);
  }
  const ins = await db.query(`INSERT INTO journal_entries(entry_date, description, source_type, source_id, idempotency_key, created_by, reverses_entry_id, via)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
  [date, description, sourceType, sourceId === null ? null : String(sourceId), idempotencyKey, userId, reversesEntryId, currentVia()]);
  if (!ins.rows[0]) {
    const existing = await db.query('SELECT id FROM journal_entries WHERE idempotency_key=$1', [idempotencyKey]);
    return {id: existing.rows[0].id, duplicate: true};
  }
  const id = ins.rows[0].id;
  for (const l of norm) {
    await db.query('INSERT INTO journal_lines(entry_id, account_code, debit, credit, counterparty_id, description) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, l.account, l.debit, l.credit, l.counterpartyId, l.description]);
  }
  return {id, duplicate: false};
}

export async function entryLines(db, entryId) {
  return (await db.query(`SELECT l.*, a.name AS account_name FROM journal_lines l JOIN accounts a ON a.code=l.account_code
    WHERE entry_id=$1 ORDER BY l.id`, [entryId])).rows;
}

/** Reverse an entry by posting the mirror image (never edits the original). */
export async function reverseEntry(db, {entryId, date, reason, userId}) {
  const lines = await entryLines(db, entryId);
  if (!lines.length) throw new AppError(404, 'not_found', 'Įrašas nerastas.');
  return postEntry(db, {
    date, description: `Atšaukimas: ${reason}`, sourceType: 'reversal', sourceId: entryId,
    idempotencyKey: `reverse:${entryId}`, userId, reversesEntryId: entryId,
    lines: lines.map((l) => ({account: l.account_code, debit: l.credit, credit: l.debit, counterpartyId: l.counterparty_id, description: l.description})),
  });
}

// ------------------------------------------------------------------ changes in place
/** Declare, for this transaction only, that a posted row is changed on purpose (see migration 031). */
export async function allowChange(db) {
  await db.query(`SELECT set_config('app.allow_change', 'on', true)`);
}

/** Entries the accountant makes by hand: they may be changed and deleted freely (in an open period). */
export const MANUAL_KINDS = ['manual', 'opening', 'adjustment', 'cogs'];

const day = (v) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);

async function snapshot(db, e) {
  const lines = await entryLines(db, e.id);
  return {date: day(e.entry_date), description: e.description, sourceType: e.source_type, sourceId: e.source_id,
    lines: lines.map((l) => ({account: l.account_code, debit: l.debit, credit: l.credit, counterpartyId: l.counterparty_id, description: l.description}))};
}

/**
 * Change a posted entry in place: its date, description and lines. The entry keeps its number; what it was before is
 * returned for the audit log. An entry made from a document keeps its date (that is the document's) and is changed
 * only when the caller confirms it (`confirmLinked`): the document itself is not changed by this.
 */
export async function editEntry(db, {entryId, date, description, lines, userId, confirmLinked = false}) {
  const e = (await db.query('SELECT * FROM journal_entries WHERE id=$1 FOR UPDATE', [entryId])).rows[0];
  if (!e) throw new AppError(404, 'not_found', 'Įrašas nerastas.');
  if (['year_close', 'year_transfer'].includes(e.source_type)) throw new AppError(409, 'linked', 'Metų uždarymo įrašas netaisomas – atšaukite jį ir uždarykite metus iš naujo.');
  if (e.reverses_entry_id) throw new AppError(409, 'reversal', 'Tai atšaukimo įrašas – jis turi likti atšaukto įrašo veidrodis. Ištrinkite jį, jei atšaukimas nereikalingas.');
  const rev = (await db.query('SELECT id FROM journal_entries WHERE reverses_entry_id=$1', [e.id])).rows[0];
  if (rev) throw new AppError(409, 'reversed', `Įrašas atšauktas įrašu #${rev.id}. Pirmiausia ištrinkite atšaukimą.`);
  const linked = !MANUAL_KINDS.includes(e.source_type);
  if (linked && !confirmLinked) throw new AppError(409, 'linked_confirm', 'Šis įrašas sukurtas iš dokumento. Pakeitus įrašą, pats dokumentas (sąskaita, žiniaraštis, banko operacija) nepasikeis ir registrai gali nebesutapti su didžiąja knyga. Patvirtinkite, kad norite keisti tik didžiosios knygos įrašą.');
  const before = await snapshot(db, e);
  const newDate = date || before.date;
  if (linked && newDate !== before.date) throw new AppError(422, 'linked_date', 'Iš dokumento sukurto įrašo data keičiama pataisant patį dokumentą.');
  const norm = lines.filter((l) => !money.isZero(l.debit || '0') || !money.isZero(l.credit || '0')).map((l) => ({
    account: String(l.account), debit: money.norm(l.debit || '0'), credit: money.norm(l.credit || '0'), counterpartyId: l.counterpartyId || null, description: l.description || ''}));
  const v = validateLines(norm);
  if (!v.ok) throw new AppError(422, 'unbalanced', v.errors.join(' '), {errors: v.errors});
  const codes = [...new Set(norm.map((l) => l.account))];
  const acc = await db.query('SELECT code FROM accounts WHERE code = ANY($1) AND active AND postable', [codes]);
  if (acc.rowCount !== codes.length) {
    const found = new Set(acc.rows.map((r) => r.code));
    throw new AppError(422, 'bad_account', `Nežinoma arba neaktyvi sąskaita: ${codes.filter((c) => !found.has(c)).join(', ')}`);
  }
  await allowChange(db);
  await db.query('UPDATE journal_entries SET entry_date=$2, description=$3, edited_at=now(), edited_by=$4 WHERE id=$1', [e.id, newDate, description || e.description, userId]);
  await db.query('DELETE FROM journal_lines WHERE entry_id=$1', [e.id]);
  for (const l of norm) {
    await db.query('INSERT INTO journal_lines(entry_id, account_code, debit, credit, counterparty_id, description) VALUES ($1,$2,$3,$4,$5,$6)', [e.id, l.account, l.debit, l.credit, l.counterpartyId, l.description]);
  }
  return {id: e.id, linked, before, after: {date: newDate, description: description || e.description, lines: norm}};
}

/**
 * Delete an entry made by hand, with its reversal if it has one (a reversal alone may be deleted too: the entry it
 * reversed is in force again). Entries made from documents are removed by deleting or correcting the document.
 */
export async function deleteEntry(db, {entryId}) {
  const e = (await db.query('SELECT * FROM journal_entries WHERE id=$1 FOR UPDATE', [entryId])).rows[0];
  if (!e) throw new AppError(404, 'not_found', 'Įrašas nerastas.');
  let manual = MANUAL_KINDS.includes(e.source_type);
  if (e.reverses_entry_id) {
    const target = (await db.query('SELECT source_type FROM journal_entries WHERE id=$1', [e.reverses_entry_id])).rows[0];
    manual = e.source_type === 'reversal' && !!target && MANUAL_KINDS.includes(target.source_type);
  }
  if (!manual) throw new AppError(409, 'linked', 'Šis įrašas sukurtas iš dokumento ar operacijos (sąskaitos, banko operacijos, žiniaraščio, nusidėvėjimo…). Ištrinkite arba pataisykite patį dokumentą – įrašas pasikeis kartu su juo.');
  const removed = [await snapshot(db, e)];
  await allowChange(db);
  const revs = (await db.query('SELECT * FROM journal_entries WHERE reverses_entry_id=$1 FOR UPDATE', [e.id])).rows;
  for (const r of revs) {
    removed.push({...(await snapshot(db, r)), id: r.id, reversalOf: e.id});
    await db.query('DELETE FROM journal_lines WHERE entry_id=$1', [r.id]);
    await db.query('DELETE FROM journal_entries WHERE id=$1', [r.id]);
  }
  await db.query('DELETE FROM cogs_periods WHERE journal_entry_id=$1', [e.id]);
  await db.query('DELETE FROM journal_lines WHERE entry_id=$1', [e.id]);
  try {
    await db.query('DELETE FROM journal_entries WHERE id=$1', [e.id]);
  } catch (err) {
    if (err.code === '23503') throw new AppError(409, 'linked', 'Įrašas susietas su kitu apskaitos dokumentu – ištrinkite ar pataisykite tą dokumentą.');
    throw err;
  }
  return {id: e.id, removed};
}
