// A purchase read from a document carries no product codes: the reviewer links each goods line to a product card
// (an existing one or a new one made on approval). The goods then stand in stock at their purchase cost, and their
// sale books the cost of sales with the invoice (D 6000 / K inventory).
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestApp, errors, ledgerTotals} from './helpers.mjs';

let t, acc;
before(async () => { t = await startTestApp(); acc = await t.client('accountant').login(); });
after(async () => { await t.close(); });

const proposalOf = async (documentId) => { const d = await acc.get(`/api/documents/${documentId}`); return (await acc.get(`/api/proposals/${d.body.proposals.find((p) => p.status === 'open').id}`)).body; };

test('purchase lines get product cards on approval; the sale of those goods books their cost', async () => {
  const roles = Object.fromEntries((await t.app.pool.query('SELECT system_role, code FROM accounts WHERE system_role IS NOT NULL')).rows.map((r) => [r.system_role, r.code]));
  // A purchase as it comes from a scanned invoice: descriptions only, no codes, nothing linked.
  const d = await acc.post('/api/manual-invoices', {register: 'purchase', series: 'TVR', number: '0246', issueDate: '2026-09-17',
    counterparty: {name: 'Tvoros ir tinklai, UAB', companyCode: '304455667', vatCode: 'LT777777716'},
    lines: [{description: 'Mišinys klijavimo-armavimo TU-200', quantity: '48', unit: 'vnt', unitPrice: '5.41', taxCode: 'PVM1', accountCode: roles.inventory, lineType: 'inventory', vatTreatment: 'deductible'},
      {description: 'Tinklelis armavimo 165g', quantity: '55', unit: 'm2', unitPrice: '0.45', taxCode: 'PVM1', accountCode: roles.inventory, lineType: 'inventory', vatTreatment: 'deductible'},
      {description: 'Transporto paslaugos', quantity: '1', unit: 'vnt', unitPrice: '20', taxCode: 'PVM1', accountCode: '6206', lineType: 'service', vatTreatment: 'deductible'}]});
  assert.equal(d.status, 200, JSON.stringify(d.body));
  let p = await proposalOf(d.body.documentId);
  // Goods without a card are pointed out before approval.
  assert.ok(p.validation.issues.some((i) => i.code === 'no_product_card' && /eil\. 1, 2\)/.test(i.message)), JSON.stringify(p.validation.issues));
  const data = structuredClone(p.data);
  data.lines[0].newProduct = true; data.lines[1].newProduct = true;
  const saved = await acc.put(`/api/proposals/${p.id}`, {contentHash: p.content_hash, data});
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  p = (await acc.get(`/api/proposals/${saved.body.id}`)).body;
  assert.ok(!p.validation.issues.some((i) => i.code === 'no_product_card'));
  assert.deepEqual(errors(p), []);
  const ap = await acc.post(`/api/proposals/${p.id}/approve`, {contentHash: p.content_hash});
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  assert.equal(ap.body.productsLinked, 2);
  const cards = (await t.app.pool.query(`SELECT id, name, kind, unit, purchase_price, expense_account, track_stock, supplier_id FROM products ORDER BY id`)).rows;
  assert.deepEqual(cards.map((c) => [c.name, c.kind, c.unit, Number(c.purchase_price), c.expense_account, c.track_stock]),
    [['Mišinys klijavimo-armavimo TU-200', 'goods', 'vnt', 5.41, roles.inventory, true], ['Tinklelis armavimo 165g', 'goods', 'm2', 0.45, roles.inventory, true]]);
  assert.ok(cards.every((c) => c.supplier_id));
  // The goods are in stock.
  const stock = (await acc.get('/api/stock')).body;
  const rows = stock.items || stock.rows || stock;
  const mix = rows.find((r) => /Mišinys/.test(r.name));
  assert.equal(Number(mix.stock), 48);

  // The next purchase of the same goods finds the card by its name – nothing to pick.
  const d2 = await acc.post('/api/manual-invoices', {register: 'purchase', series: 'TVR', number: '0250', issueDate: '2026-09-20', counterparty: {companyCode: '304455667', name: 'Tvoros ir tinklai, UAB', vatCode: 'LT777777716'},
    lines: [{description: 'Mišinys klijavimo-armavimo TU-200', quantity: '2', unit: 'vnt', unitPrice: '5.41', taxCode: 'PVM1', vatTreatment: 'deductible'}]});
  const p2 = await proposalOf(d2.body.documentId);
  assert.equal(String(p2.data.lines[0].productId), String(cards[0].id));
  assert.equal(p2.data.lines[0].lineType, 'inventory');
  assert.equal(p2.data.lines[0].accountCode, roles.inventory);
  const a2 = await acc.post(`/api/proposals/${p2.id}/approve`, {contentHash: p2.content_hash});
  assert.equal(a2.status, 200, JSON.stringify(a2.body));

  // Sale of 10 units: revenue and the buyer's debt, and with them the cost: D 6000 / K inventory 10 × 5,41 = 54,10.
  const before = await ledgerTotals(t.app.pool);
  const s = await acc.post('/api/manual-invoices', {register: 'sales', issueDate: '2026-09-25', counterparty: {name: 'UAB Pirkėjas', companyCode: '301111111'},
    lines: [{productId: String(cards[0].id), description: cards[0].name, quantity: '10', unitPrice: '9.00', taxCode: 'PVM1'}]});
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const ps = await proposalOf(s.body.documentId);
  assert.deepEqual(errors(ps), []);
  const as = await acc.post(`/api/proposals/${ps.id}/approve`, {contentHash: ps.content_hash});
  assert.equal(as.status, 200, JSON.stringify(as.body));
  assert.equal(as.body.cogs, '54.10');
  const now = await ledgerTotals(t.app.pool);
  const delta = (code) => (Number(now[code] || 0) - Number(before[code] || 0)).toFixed(2);
  assert.equal(delta(roles.cogs), '54.10', 'cost of sales debited');
  assert.equal(delta(roles.inventory), '-54.10', 'inventory credited');
  assert.equal(delta(roles.receivable), '108.90');
  // One entry for the invoice, with the cost lines in it.
  const lines = (await t.app.pool.query('SELECT account_code, debit, credit FROM journal_lines WHERE entry_id=$1 ORDER BY id', [as.body.journalEntryId])).rows;
  assert.ok(lines.some((l) => l.account_code === roles.cogs && Number(l.debit) === 54.1));
  assert.ok(lines.some((l) => l.account_code === roles.inventory && Number(l.credit) === 54.1));

  // A goods sale without a card is pointed out: no cost can be booked for it.
  const s2 = await acc.post('/api/manual-invoices', {register: 'sales', issueDate: '2026-09-26', counterparty: {name: 'UAB Pirkėjas', companyCode: '301111111'},
    lines: [{description: 'Prekė be kortelės', quantity: '1', unitPrice: '10', taxCode: 'PVM1'}]});
  const ps2 = await proposalOf(s2.body.documentId);
  assert.ok(ps2.validation.issues.some((i) => i.code === 'no_product_card' && i.level === 'warning'));
});
