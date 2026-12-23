// Priminimas skolininkui: overdue invoices with late-payment interest; nothing is posted.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestApp, ledgerTotals} from './helpers.mjs';

let t, acc;
before(async () => { t = await startTestApp(); acc = await t.client('accountant').login(); });
after(async () => { await t.close(); });

const sell = async (name, issueDate, dueDate, price) => {
  const d = await acc.post('/api/manual-invoices', {register: 'sales', issueDate, dueDate, counterparty: {name, companyCode: name === 'UAB Vėluojantis' ? '301234567' : '302345678'}, lines: [{description: 'Paslauga', quantity: '1', unitPrice: price, taxCode: 'PVM1'}]});
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const p = d.body.proposal;
  assert.equal(p.blocking, false, JSON.stringify(p.validation.issues));
  const a = await acc.post(`/api/proposals/${p.id}/approve`, {contentHash: p.content_hash});
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return a.body;
};

test('the customers who are late, and one reminder with interest to the cent', async () => {
  await sell('UAB Vėluojantis', '2026-09-01', '2026-09-11', '1000.00'); // 1 210.00 with VAT
  await sell('UAB Vėluojantis', '2026-10-01', '2026-10-21', '100.00');  // 121.00
  await sell('UAB Laiku', '2026-10-01', '2026-12-31', '500.00');        // not due yet
  const before = await ledgerTotals(t.app.pool);
  const list = (await acc.get('/api/debt-reminder?asOf=2026-11-10')).body;
  assert.deepEqual(list.items.map((c) => [c.name, c.invoices, c.debt, c.maxDays]), [['UAB Vėluojantis', 2, '1331.00', 60]]);
  const r = (await acc.get(`/api/debt-reminder?counterparty=${list.items[0].id}&asOf=2026-11-10&rate=0.02&payBy=2026-11-20`)).body;
  // 1 210.00 × 0.02 % × 60 d. = 14.52; 121.00 × 0.02 % × 20 d. = 0.48.
  assert.deepEqual(r.lines.map((l) => [l.due_date, l.outstanding, l.daysLate, l.interest]), [['2026-09-11', '1210.00', 60, '14.52'], ['2026-10-21', '121.00', 20, '0.48']]);
  assert.equal(r.debt, '1331.00'); assert.equal(r.interest, '15.00'); assert.equal(r.total, '1346.00');
  assert.match(r.text, /Skola: 1 331,00 EUR\. Delspinigiai \(0,02 % už dieną\): 15,00 EUR\. Iš viso: 1 346,00 EUR\./);
  assert.match(r.text, /apmokėti iki 2026-11-20/);
  // Without a rate there is no interest and no word about it.
  const plain = (await acc.get(`/api/debt-reminder?counterparty=${list.items[0].id}&asOf=2026-11-10&rate=0`)).body;
  assert.equal(plain.interest, '0.00'); assert.ok(!/elspinig/.test(plain.text));
  // The PDF; and a reminder to someone who is not late is refused.
  const pdf = await acc.get(`/api/debt-reminder?counterparty=${list.items[0].id}&asOf=2026-11-10&rate=0.02&format=pdf`);
  assert.equal(pdf.status, 200);
  const onTime = (await t.app.pool.query(`SELECT id FROM counterparties WHERE name='UAB Laiku'`)).rows[0].id;
  assert.equal((await acc.get(`/api/debt-reminder?counterparty=${onTime}&asOf=2026-11-10`)).body.lines.length, 0);
  assert.equal((await acc.get(`/api/debt-reminder?counterparty=${onTime}&asOf=2026-11-10&format=pdf`)).status, 422);
  assert.deepEqual(await ledgerTotals(t.app.pool), before, 'a reminder posts nothing');
});
