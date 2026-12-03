// Sales invoices are corrected on the invoice itself and can be deleted outright (annulled or not); a deleted
// purchase goes back to the inbox. Registers, ledger and stock follow; the audit log keeps what was deleted.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestApp, ledgerTotals} from './helpers.mjs';

let t, acc, ro, prod, roles;
const approve = async (p) => { const r = await acc.post(`/api/proposals/${p.id}/approve`, {contentHash: p.content_hash}); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const sale = async (lines, date = '2026-09-10') => approve((await acc.post('/api/manual-invoices', {register: 'sales', issueDate: date, counterparty: {name: 'UAB Pirkėjas', companyCode: '301111111'}, lines: lines.map((l) => ({taxCode: 'PVM1', ...l}))})).body.proposal);
const stockOf = async (id) => Number((await t.app.pool.query('SELECT coalesce(sum(quantity),0) AS q FROM stock_moves WHERE product_id=$1', [id])).rows[0].q);

before(async () => {
  t = await startTestApp(); acc = await t.client('accountant').login(); ro = await t.client('readonly').login();
  roles = Object.fromEntries((await t.app.pool.query('SELECT system_role, code FROM accounts WHERE system_role IS NOT NULL')).rows.map((r) => [r.system_role, r.code]));
  prod = (await acc.post('/api/products', {sku: 'TV-1', name: 'Tvoros stulpas', kind: 'goods', unit: 'vnt.', track_stock: true})).body;
  await approve((await acc.post('/api/manual-invoices', {register: 'purchase', series: 'TP', number: '1', issueDate: '2026-09-01', counterparty: {name: 'UAB Tiekėjas', companyCode: '302222222', vatCode: 'LT222222219'},
    lines: [{productId: String(prod.id), quantity: '100', unitPrice: '4', taxCode: 'PVM1'}]})).body.proposal);
});
after(async () => { await t.close(); });

test('goods invoice corrected in place: quantity, buyer and cost follow on the same invoice and entry', async () => {
  const s = await sale([{productId: String(prod.id), description: 'Tvoros stulpas', quantity: '10', unitPrice: '9'}]);
  assert.equal(s.cogs, '40.00');
  assert.equal(await stockOf(prod.id), 90);
  const c = (await acc.post(`/api/invoices/${s.invoiceId}/correct`, {})).body;
  const p = (await acc.get(`/api/proposals/${c.proposalId}`)).body;
  assert.ok(p.validation.issues.some((i) => i.code === 'correction' && /toje pačioje sąskaitoje/.test(i.message)));
  const ed = (await acc.put(`/api/proposals/${p.id}`, {contentHash: p.content_hash, data: {...p.data, counterparty: {name: 'UAB Kitas pirkėjas', companyCode: '303333333'}, lines: p.data.lines.map((l) => ({...l, quantity: '25'}))}})).body;
  const r = await approve(ed);
  assert.equal(String(r.invoiceId), String(s.invoiceId)); assert.equal(String(r.journalEntryId), String(s.journalEntryId));
  assert.equal(r.cogs, '100.00');
  const inv = (await acc.get(`/api/invoices/${s.invoiceId}`)).body;
  assert.equal(inv.counterparty_snapshot.name, 'UAB Kitas pirkėjas');
  assert.equal(inv.net_total, '225.00'); assert.equal(Number(inv.lines[0].cogs_amount), 100);
  assert.equal(await stockOf(prod.id), 75, '25 sold now, not 10 + 25');
  // The entry carries the new amounts only: receivable 272.25, revenue 225, VAT 47.25, cost 100.
  const e = Object.fromEntries(inv.entry.map((l) => [l.account_code, Number(l.debit) - Number(l.credit)]));
  assert.equal(e[roles.receivable], 272.25); assert.equal(e[roles.cogs], 100); assert.equal(e[roles.inventory], -100);
  const list = (await acc.get('/api/invoices?register=sales&limit=50')).body.items;
  assert.equal(list.filter((x) => x.number === inv.number).length, 1, 'one row in the list');
  assert.equal(list.some((x) => x.doc_type === 'correction'), false);
});

test('a sales invoice is deleted outright: the last number goes back to the series, an earlier one leaves a gap', async () => {
  const a = await sale([{productId: String(prod.id), description: 'Tvoros stulpas', quantity: '5', unitPrice: '9'}], '2026-09-12');
  const b = await sale([{description: 'Paslauga', quantity: '1', unitPrice: '50'}], '2026-09-12');
  const before = await ledgerTotals(t.app.pool), stockBefore = await stockOf(prod.id);
  assert.equal((await ro.del(`/api/invoices/${b.invoiceId}`)).status, 403);
  // The last invoice of the series: deleted, and the number is issued again.
  const delB = await acc.del(`/api/invoices/${b.invoiceId}`);
  assert.equal(delB.status, 200, JSON.stringify(delB.body));
  assert.deepEqual([delB.body.numberFreed, delB.body.gap], [true, false]);
  assert.equal((await acc.get(`/api/invoices/${b.invoiceId}`)).status, 404);
  assert.equal((await acc.get(`/api/journal/${b.journalEntryId}`)).status, 404);
  const mid = await ledgerTotals(t.app.pool);
  assert.equal((Number(mid[roles.receivable]) - Number(before[roles.receivable])).toFixed(2), '-60.50');
  const again = await sale([{description: 'Paslauga', quantity: '1', unitPrice: '50'}], '2026-09-12');
  assert.equal(again.number, b.number, 'the freed number is used again');
  // An earlier invoice: deleted, the goods are back in stock, the cost is out of the ledger; a gap is reported.
  const delA = await acc.del(`/api/invoices/${a.invoiceId}`);
  assert.equal(delA.status, 200, JSON.stringify(delA.body));
  assert.deepEqual([delA.body.numberFreed, delA.body.gap], [false, true]);
  assert.equal(await stockOf(prod.id), stockBefore + 5);
  const now = await ledgerTotals(t.app.pool);
  assert.equal((Number(now[roles.cogs]) - Number(before[roles.cogs])).toFixed(2), '-20.00');
  assert.equal((Number(now[roles.inventory]) - Number(before[roles.inventory])).toFixed(2), '20.00');
  const list = (await acc.get('/api/invoices?register=sales&limit=50')).body.items;
  assert.equal(list.some((x) => String(x.id) === String(a.invoiceId)), false);
  const log = (await t.app.pool.query(`SELECT details FROM audit_log WHERE action='invoice.delete' AND entity_id=$1`, [String(a.invoiceId)])).rows[0].details;
  assert.equal(log.number, a.number.split(' ').pop()); assert.equal(Number(log.lines[0].quantity), 5); assert.equal(log.entries.length, 1);
  // The i.SAF of the month no longer has it.
  const {buildIsaf} = await import('../src/isaf/isaf.mjs');
  const x = await buildIsaf(t.app.pool, {from: '2026-09-01', to: '2026-09-30', dataType: 'S'});
  assert.ok(!x.xml.includes(`<InvoiceNo>${a.number.replace(/\s+/g, '')}</InvoiceNo>`));
});

test('an annulled invoice can be deleted from the list; paid or credited invoices cannot', async () => {
  const a = await sale([{description: 'Paslauga', quantity: '1', unitPrice: '30'}], '2026-09-14');
  assert.equal((await acc.post(`/api/invoices/${a.invoiceId}/annul`, {reason: 'Išrašyta per klaidą'})).status, 200);
  const card = (await acc.get(`/api/invoices/${a.invoiceId}`)).body;
  assert.equal(card.change.annulled, true); assert.deepEqual(card.removal.blockers, []);
  assert.equal((await acc.del(`/api/invoices/${a.invoiceId}`)).status, 200);
  assert.equal((await acc.get('/api/invoices?register=sales&limit=50')).body.items.some((x) => String(x.id) === String(a.invoiceId)), false);
  // Paid: refused.
  const b = await sale([{description: 'Paslauga', quantity: '1', unitPrice: '30'}], '2026-09-14');
  await t.app.pool.query(`INSERT INTO cash_order_series(kind, prefix, next_number, padding) VALUES ('receipt','KPO',1,4) ON CONFLICT DO NOTHING`).catch(() => {});
  assert.equal((await acc.post('/api/cash/orders', {kind: 'receipt', purpose: 'invoice', invoiceId: b.invoiceId, date: '2026-09-15', amount: '10'})).status, 200);
  const no = await acc.del(`/api/invoices/${b.invoiceId}`);
  assert.equal(no.status, 409); assert.match(no.body.error, /mokėjimas/);
  // Credited: the credit note goes first.
  const c = await sale([{description: 'Prekė', quantity: '2', unitPrice: '10'}], '2026-09-14');
  const cn = await acc.post(`/api/invoices/${c.invoiceId}/credit-note`, {lines: [{lineNo: 1, quantity: '1'}], reason: 'Grąžinta', issueDate: '2026-09-15'});
  const cnInv = await approve(cn.body.proposal);
  const no2 = await acc.del(`/api/invoices/${c.invoiceId}`);
  assert.equal(no2.status, 409); assert.match(no2.body.error, /kreditinę/);
  const dcn = await acc.del(`/api/invoices/${cnInv.invoiceId}`);
  assert.equal(dcn.status, 200, JSON.stringify(dcn.body));
  assert.equal((await acc.del(`/api/invoices/${c.invoiceId}`)).status, 200);
});

test('a deleted purchase leaves the registers and stock; its document is back in the inbox with what was registered', async () => {
  const d = await acc.post('/api/manual-invoices', {register: 'purchase', series: 'TP', number: '2', issueDate: '2026-09-16', counterparty: {name: 'UAB Tiekėjas', companyCode: '302222222', vatCode: 'LT222222219'},
    lines: [{productId: String(prod.id), quantity: '10', unitPrice: '4', taxCode: 'PVM1'}]});
  const before = await ledgerTotals(t.app.pool), stockBefore = await stockOf(prod.id);
  const p = await approve(d.body.proposal);
  assert.equal(await stockOf(prod.id), stockBefore + 10);
  const del = await acc.del(`/api/invoices/${p.invoiceId}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(String(del.body.reopened), String(d.body.documentId));
  assert.equal(await stockOf(prod.id), stockBefore);
  assert.deepEqual(await ledgerTotals(t.app.pool), before, 'the ledger is as before the purchase');
  const doc = (await acc.get(`/api/documents/${d.body.documentId}`)).body;
  const open = doc.proposals.find((x) => x.status === 'open');
  assert.ok(open, 'an open proposal again');
  // Approved again after the deletion: registered once.
  const again = await approve((await acc.get(`/api/proposals/${open.id}`)).body);
  assert.notEqual(String(again.invoiceId), String(p.invoiceId));
  assert.equal(await stockOf(prod.id), stockBefore + 10);
});

test('a locked period protects invoices from correction and deletion', async () => {
  const a = await sale([{description: 'Rugpjūčio paslauga', quantity: '1', unitPrice: '30'}], '2026-08-20');
  const admin = await t.client('admin').login();
  assert.equal((await admin.post('/api/settings/lock-period', {lockedThrough: '2026-08-31'})).status, 200);
  const del = await acc.del(`/api/invoices/${a.invoiceId}`);
  assert.equal(del.status, 409); assert.match(del.body.error, /užrakintas/);
  assert.equal((await acc.post(`/api/invoices/${a.invoiceId}/correct`, {})).status, 409);
});
