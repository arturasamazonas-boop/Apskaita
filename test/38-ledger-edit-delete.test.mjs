// The general ledger can be corrected in place: an entry is changed or deleted on the entry itself, with what it
// was before kept in the audit log. Accidental (raw) changes, locked periods and unbalanced entries stay refused.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestApp, ledgerTotals, errors} from './helpers.mjs';

let t, acc, ro;
before(async () => { t = await startTestApp(); acc = await t.client('accountant').login(); ro = await t.client('readonly').login(); });
after(async () => { await t.close(); });

const post = (b) => acc.post('/api/journal', {kind: 'manual', ...b});

test('a manual entry is edited in place: same number, new date, text and lines; the audit log keeps the old content', async () => {
  const e = await post({date: '2026-09-10', description: 'Kanceliarinės prekės', lines: [{account: '6312', debit: '50'}, {account: '2711', credit: '50'}]});
  assert.equal(e.status, 200, JSON.stringify(e.body));
  const id = e.body.id;
  const up = await acc.put(`/api/journal/${id}`, {date: '2026-09-12', description: 'Kanceliarinės prekės (pataisyta)', lines: [{account: '6312', debit: '70'}, {account: '2711', credit: '70', description: 'iš kasos'}]});
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const got = (await acc.get(`/api/journal/${id}`)).body;
  assert.equal(got.id, id);
  assert.equal(String(got.entry_date).slice(0, 10), '2026-09-12');
  assert.equal(got.description, 'Kanceliarinės prekės (pataisyta)');
  assert.deepEqual(got.lines.map((l) => [l.account_code, Number(l.debit), Number(l.credit)]), [['6312', 70, 0], ['2711', 0, 70]]);
  assert.ok(got.edited_at);
  const totals = await ledgerTotals(t.app.pool);
  assert.equal(totals['6312'], '70.00');
  const log = (await t.app.pool.query(`SELECT details FROM audit_log WHERE action='journal.edit' AND entity_id=$1`, [String(id)])).rows[0].details;
  assert.equal(log.before.date, '2026-09-10');
  assert.deepEqual(log.before.lines.map((l) => [l.account, Number(l.debit), Number(l.credit)]), [['6312', 50, 0], ['2711', 0, 50]]);
  assert.equal(Number(log.after.lines[0].debit), 70);

  // Unbalanced, unknown account, read-only user: refused, nothing changes.
  assert.equal((await acc.put(`/api/journal/${id}`, {lines: [{account: '6312', debit: '70'}, {account: '2711', credit: '60'}]})).status, 422);
  assert.equal((await acc.put(`/api/journal/${id}`, {lines: [{account: '9999', debit: '70'}, {account: '2711', credit: '70'}]})).status, 422);
  assert.equal((await ro.put(`/api/journal/${id}`, {lines: [{account: '6312', debit: '1'}, {account: '2711', credit: '1'}]})).status, 403);
  assert.equal((await ledgerTotals(t.app.pool))['6312'], '70.00');
});

test('a manual entry is deleted outright, with its reversal; a deleted reversal puts the entry back in force', async () => {
  const a = (await post({date: '2026-09-15', description: 'Klaidingas įrašas', lines: [{account: '6312', debit: '30'}, {account: '2711', credit: '30'}]})).body.id;
  const before = await ledgerTotals(t.app.pool);
  assert.equal((await ro.del(`/api/journal/${a}`)).status, 403);
  const del = await acc.del(`/api/journal/${a}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal((await acc.get(`/api/journal/${a}`)).status, 404);
  assert.equal(Number((await ledgerTotals(t.app.pool))['6312']), Number(before['6312']) - 30);
  const log = (await t.app.pool.query(`SELECT details FROM audit_log WHERE action='journal.delete' AND entity_id=$1`, [String(a)])).rows[0].details;
  assert.equal(log.removed[0].description, 'Klaidingas įrašas');

  // Entry + reversal: deleting the reversal alone restores the entry; deleting the entry takes its reversal along.
  const b = (await post({date: '2026-09-16', description: 'Su atšaukimu', lines: [{account: '6312', debit: '10'}, {account: '2711', credit: '10'}]})).body.id;
  const r = (await acc.post(`/api/journal/${b}/reverse`, {date: '2026-09-16', reason: 'Bandymas atšaukti'})).body.id;
  assert.equal((await acc.put(`/api/journal/${b}`, {lines: [{account: '6312', debit: '11'}, {account: '2711', credit: '11'}]})).status, 409, 'a reversed entry is not edited');
  assert.equal((await acc.del(`/api/journal/${r}`)).status, 200);
  assert.equal((await acc.get(`/api/journal/${b}`)).status, 200);
  const r2 = (await acc.post(`/api/journal/${b}/reverse`, {date: '2026-09-16', reason: 'Antras atšaukimas'}));
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.notEqual(r2.body.id, r, 'the entry can be reversed again after its reversal was deleted');
  const d2 = await acc.del(`/api/journal/${b}`);
  assert.equal(d2.status, 200); assert.equal(d2.body.deleted, 2);
  assert.equal((await acc.get(`/api/journal/${r2.body.id}`)).status, 404);
});

test('an entry made from a document: lines can be re-booked after confirmation, the entry cannot be deleted or re-dated', async () => {
  const d = await acc.post('/api/manual-invoices', {register: 'purchase', series: 'AB', number: '77', issueDate: '2026-09-18', counterparty: {name: 'Tiekėjas', vatCode: 'LT777777716', companyCode: '307777777'},
    lines: [{description: 'Biuro prekės', quantity: '1', unitPrice: '100', taxCode: 'PVM1', accountCode: '6312', lineType: 'expense', vatTreatment: 'deductible'}]});
  const doc = (await acc.get(`/api/documents/${d.body.documentId}`)).body;
  const p = (await acc.get(`/api/proposals/${doc.proposals[0].id}`)).body;
  assert.deepEqual(errors(p), []);
  const ap = await acc.post(`/api/proposals/${p.id}/approve`, {contentHash: p.content_hash});
  const id = ap.body.journalEntryId;
  const cur = (await acc.get(`/api/journal/${id}`)).body;
  const moved = cur.lines.map((l) => ({account: l.account_code === '6312' ? '6313' : l.account_code, debit: l.debit, credit: l.credit, counterpartyId: l.counterparty_id, description: l.description}));
  const first = await acc.put(`/api/journal/${id}`, {lines: moved});
  assert.equal(first.status, 409); assert.equal(first.body.code, 'linked_confirm');
  assert.equal((await acc.put(`/api/journal/${id}`, {lines: moved, confirmLinked: true, date: '2026-09-19'})).status, 422, 'the date belongs to the document');
  const ok = await acc.put(`/api/journal/${id}`, {lines: moved, confirmLinked: true});
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const totals = await ledgerTotals(t.app.pool);
  assert.equal(totals['6313'], '100.00');
  const del = await acc.del(`/api/journal/${id}`);
  assert.equal(del.status, 409); assert.equal(del.body.code, 'linked');
});

test('raw changes, locked periods and unbalanced results stay refused by the database', async () => {
  const id = (await post({date: '2026-08-05', description: 'Rugpjūčio įrašas', lines: [{account: '6312', debit: '5'}, {account: '2711', credit: '5'}]})).body.id;
  // Without the declaration no UPDATE or DELETE passes.
  await assert.rejects(t.app.pool.query('UPDATE journal_lines SET debit=6 WHERE entry_id=$1 AND debit>0', [id]), /IMMUTABLE/);
  await assert.rejects(t.app.pool.query('DELETE FROM journal_entries WHERE id=$1', [id]), /IMMUTABLE/);
  // With it, an unbalanced result is still refused at commit.
  const c = await t.app.pool.connect();
  try {
    await c.query('BEGIN'); await c.query(`SELECT set_config('app.allow_change','on',true)`);
    await c.query('UPDATE journal_lines SET debit=6 WHERE entry_id=$1 AND debit>0', [id]);
    await assert.rejects(c.query('COMMIT'), /UNBALANCED/);
  } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
  // Locked period: neither edit nor delete, nor moving an open entry into it.
  const admin = await t.client('admin').login();
  const lock = await admin.post('/api/settings/lock-period', {lockedThrough: '2026-08-31'});
  assert.equal(lock.status, 200, JSON.stringify(lock.body));
  assert.equal((await acc.put(`/api/journal/${id}`, {lines: [{account: '6312', debit: '6'}, {account: '2711', credit: '6'}]})).status, 409);
  assert.equal((await acc.del(`/api/journal/${id}`)).status, 409);
  const open = (await post({date: '2026-09-20', description: 'Atviras', lines: [{account: '6312', debit: '5'}, {account: '2711', credit: '5'}]})).body.id;
  assert.equal((await acc.put(`/api/journal/${open}`, {date: '2026-08-20', lines: [{account: '6312', debit: '5'}, {account: '2711', credit: '5'}]})).status, 409);
  assert.equal(String((await acc.get(`/api/journal/${open}`)).body.entry_date).slice(0, 10), '2026-09-20');
});
