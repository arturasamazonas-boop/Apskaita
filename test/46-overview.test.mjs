// Apžvalga: status rows, their colours and the company's own choice of rows.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestApp} from './helpers.mjs';
import {monthsBehind, cleanSettings, DEFAULT_LIMITS, overview} from '../src/reports/overview.mjs';

let t, acc, admin;
before(async () => { t = await startTestApp(); acc = await t.client('accountant').login(); admin = await t.client('admin').login(); });
after(async () => { await t.close(); });

test('how far behind the books are, in whole months', () => {
  // In December: November entered – nothing behind; only October entered – one month, still within the default term.
  assert.equal(monthsBehind('2026-11-30', '2026-12-23'), 0);
  assert.equal(monthsBehind('2026-10-31', '2026-12-31'), 1);
  // In January November is still missing: two months – past the term.
  assert.equal(monthsBehind('2026-10-31', '2027-01-05'), 2);
  // A month entered only partly does not count as done.
  assert.equal(monthsBehind('2026-11-29', '2026-12-23'), 1);
  assert.equal(monthsBehind('2026-12-10', '2026-12-23'), 0);
  assert.equal(monthsBehind(null, '2026-12-23'), null);
});

test('settings are made safe before they are stored', () => {
  const s = cleanSettings({hidden: ['lock', 'nonsense', 'lock'], order: ['checks', 'bank', 'x'], limits: {bankYellow: 3, bankRed: 1, soonDays: 'abc', debtRedDays: 9999, payrollDay: 40}});
  assert.deepEqual(s.hidden, ['lock']); assert.deepEqual(s.order, ['checks', 'bank']);
  assert.equal(s.limits.bankYellow, 3); assert.equal(s.limits.bankRed, 3, 'red never comes before yellow');
  assert.equal(s.limits.soonDays, DEFAULT_LIMITS.soonDays); assert.equal(s.limits.debtRedDays, DEFAULT_LIMITS.debtRedDays); assert.equal(s.limits.payrollDay, DEFAULT_LIMITS.payrollDay);
  assert.deepEqual(cleanSettings(null).limits, DEFAULT_LIMITS);
});

test('the rows: every one has a colour, a value and a link; the company chooses and orders them', async () => {
  const d = (await acc.get('/api/overview')).body;
  assert.ok(d.rows.length >= 4, JSON.stringify(d.rows.map((r) => r.key)));
  for (const r of d.rows) { assert.match(r.level, /^(ok|warn|error)$/); assert.ok(r.title && r.link && r.detail, JSON.stringify(r)); assert.equal(typeof r.value, 'string'); }
  const keys = d.rows.map((r) => r.key);
  for (const k of ['documents', 'checks', 'receivables', 'payables', 'lock']) assert.ok(keys.includes(k), k);
  assert.equal(d.summary.error + d.summary.warn + d.summary.ok, d.rows.length);
  assert.deepEqual(d.available.map((a) => a.key), keys);
  // No sales or profit figures here – those are the director's summary.
  assert.ok(!keys.includes('sales'));
  // Only who may change settings may rearrange the page.
  assert.equal((await acc.put('/api/overview/settings', {hidden: ['lock']})).status, 403);
  const saved = await admin.put('/api/overview/settings', {hidden: ['lock'], order: ['checks', ...keys.filter((k) => k !== 'checks')], limits: {soonDays: 20}});
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const d2 = (await acc.get('/api/overview')).body;
  assert.equal(d2.rows[0].key, 'checks'); assert.ok(!d2.rows.some((r) => r.key === 'lock'));
  assert.ok(d2.available.find((a) => a.key === 'lock').hidden, 'a hidden row can be brought back');
  assert.equal(d2.settings.limits.soonDays, 20);
  await admin.put('/api/overview/settings', {});
  assert.deepEqual((await acc.get('/api/overview')).body.rows.map((r) => r.key), keys);
});

test('returns: what was filed, what is next, and the colour by the days left', async () => {
  // Seen from a fixed day, so the deadlines do not move with the calendar.
  const at = async (today, limits) => { if (limits) await admin.put('/api/overview/settings', {limits}); return (await overview(t.app.pool, {today})).rows; };
  await t.app.pool.query(`UPDATE company_settings SET vat_registered=true WHERE id=1`);
  await t.app.pool.query(`DELETE FROM tax_filings`);
  // Before the books begin there is nothing to be late with.
  assert.equal((await at('2026-12-01')).find((r) => r.key === 'filing:FR0600').level, 'ok');
  const pay = (await t.app.pool.query(`SELECT code FROM accounts WHERE system_role='payable'`)).rows[0].code;
  assert.equal((await admin.post('/api/journal', {date: '2026-01-15', description: 'Pirmas įrašas', lines: [{account: '272', debit: '10.00'}, {account: pay, credit: '10.00'}]})).status, 200);
  let vat = (await at('2026-12-01')).find((r) => r.key === 'filing:FR0600');
  assert.equal(vat.level, 'error', 'nothing was ever marked as filed: the past periods are late');
  assert.match(vat.detail, /Vėluoja: 10 laikotarpiai nuo 2026-01/); assert.equal(vat.lateAll.length, 10);
  // Everything up to October filed: November is due on 28 December (the 25th–27th are holidays and a weekend).
  for (let m = 1; m <= 10; m++) await admin.post('/api/tax-filings', {form: 'FR0600', period: `2026-${String(m).padStart(2, '0')}`, filedOn: '2026-11-20'});
  vat = (await at('2026-12-01')).find((r) => r.key === 'filing:FR0600');
  assert.equal(vat.level, 'ok'); assert.equal(vat.value, 'Pateikta už 2026-10'); assert.match(vat.detail, /Kita – už 2026-11 iki 2026-12-28 \(liko 27 d\.\)/);
  assert.deepEqual(vat.items[0].filing, {form: 'FR0600', period: '2026-11', title: vat.items[0].filing.title, payment: false});
  assert.equal((await at('2026-12-22')).find((r) => r.key === 'filing:FR0600').level, 'warn', 'within a week of the deadline');
  assert.equal((await at('2026-12-01', {soonDays: 30})).find((r) => r.key === 'filing:FR0600').level, 'warn', 'the company set a longer warning');
  assert.equal((await at('2026-12-29', {})).find((r) => r.key === 'filing:FR0600').level, 'error', 'the day after the deadline');
});
