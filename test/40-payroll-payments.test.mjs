// Pay-outs per employee: when and how much was paid. Each pay-out books its own entry and decides the month and
// the half of the month in which the pay and its income tax are declared in GPM313.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestApp, ledgerTotals} from './helpers.mjs';

let t, acc, ro, run, jonas, ona, roles;
before(async () => {
  t = await startTestApp();
  acc = await t.client('accountant').login(); ro = await t.client('readonly').login();
  roles = Object.fromEntries((await t.app.pool.query('SELECT system_role, code FROM accounts WHERE system_role IS NOT NULL')).rows.map((r) => [r.system_role, r.code]));
  jonas = (await acc.post('/api/employees', {first_name: 'Jonas', last_name: 'Jonaitis', employment_start: '2025-01-01', base_salary: '2000'})).body;
  ona = (await acc.post('/api/employees', {first_name: 'Ona', last_name: 'Onaitė', employment_start: '2025-01-01', base_salary: '1500'})).body;
  const r = await acc.post('/api/payroll/runs', {period: '2026-09', payment_date: '2026-10-08'});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  run = (await acc.post(`/api/payroll/runs/${r.body.id}/approve`)).body;
});
after(() => t?.close());

const line = (r, e) => r.lines.find((l) => String(l.employee_id) === String(e.id));

test('pay-outs are entered per employee with a date and an amount, booked to the ledger, and can be removed', async () => {
  const j = line(run, jonas);
  assert.equal(j.net, '1276.39');
  assert.deepEqual((await acc.get('/api/payroll/pay-accounts')).body.map((a) => a.code).includes('2710'), true);
  const before = await ledgerTotals(t.app.pool);
  // An advance on 20 September from the bank, the rest on 8 October.
  const a1 = await acc.post(`/api/payroll/runs/${run.id}/payments`, {employee_id: jonas.id, date: '2026-09-20', amount: '500', account: '2710', note: 'Avansas'});
  assert.equal(a1.status, 200, JSON.stringify(a1.body));
  let j1 = line(a1.body, jonas);
  assert.deepEqual([j1.paid, j1.remaining, j1.payments.length], ['500.00', '776.39', 1]);
  const a2 = await acc.post(`/api/payroll/runs/${run.id}/payments`, {employee_id: jonas.id, date: '2026-10-08', amount: '776,39', account: '2710'});
  assert.equal(a2.status, 200, JSON.stringify(a2.body));
  j1 = line(a2.body, jonas);
  assert.deepEqual([j1.paid, j1.remaining], ['1276.39', '0.00']);
  assert.equal(a2.body.totals.paid, '1276.39');
  // Ledger: D 4480 / K 2710 on each pay-out date.
  const now = await ledgerTotals(t.app.pool);
  assert.equal((Number(now[roles.payroll_payable]) - Number(before[roles.payroll_payable])).toFixed(2), '1276.39');
  assert.equal((Number(now['2710'] || 0) - Number(before['2710'] || 0)).toFixed(2), '-1276.39');
  const e = (await acc.get(`/api/journal/${j1.payments[0].journal_entry_id}`)).body;
  assert.equal(String(e.entry_date).slice(0, 10), '2026-09-20');
  assert.equal(e.source.type, 'payroll'); assert.match(e.description, /DU išmokėjimas 2026-09: Jonas Jonaitis/);
  // More than the net pay is refused; so are bad input and a read-only user.
  const over = await acc.post(`/api/payroll/runs/${run.id}/payments`, {employee_id: jonas.id, date: '2026-10-09', amount: '0.01', account: '2710'});
  assert.equal(over.status, 422); assert.match(over.body.error, /daugiau nei priskaičiuota/);
  assert.equal((await acc.post(`/api/payroll/runs/${run.id}/payments`, {employee_id: ona.id, date: '2026-13-01', amount: '10'})).status, 400);
  assert.equal((await acc.post(`/api/payroll/runs/${run.id}/payments`, {employee_id: ona.id, date: '2026-10-08', amount: '-5'})).status, 400);
  assert.equal((await acc.post(`/api/payroll/runs/${run.id}/payments`, {employee_id: ona.id, date: '2026-10-08', amount: '10', account: '6312'})).status, 422);
  assert.equal((await ro.post(`/api/payroll/runs/${run.id}/payments`, {employee_id: ona.id, date: '2026-10-08', amount: '10'})).status, 403);
  // A pay-out already booked from the bank statement: entered without an account, no entry.
  const o = await acc.post(`/api/payroll/runs/${run.id}/payments`, {employee_id: ona.id, date: '2026-10-08', amount: '100', account: ''});
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const op = line(o.body, ona).payments[0];
  assert.equal(op.journal_entry_id, null);
  // Removed: the row and its entry are gone.
  const del = await acc.del(`/api/payroll/payments/${j1.payments[1].id}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.deepEqual([line(del.body, jonas).paid, line(del.body, jonas).remaining], ['500.00', '776.39']);
  assert.equal((await acc.get(`/api/journal/${j1.payments[1].journal_entry_id}`)).status, 404);
  assert.equal((await acc.del(`/api/payroll/payments/${op.id}`)).status, 200);
  // Put back for the next test.
  assert.equal((await acc.post(`/api/payroll/runs/${run.id}/payments`, {employee_id: jonas.id, date: '2026-10-08', amount: '776.39', account: '2710'})).status, 200);
});

test('GPM313 follows the pay-outs: the advance in September (after the 15th), the rest in October (up to the 15th)', async () => {
  const j = line(run, jonas), o = line(run, ona);
  // Jonas: 500 of 1276.39 net paid on 20 September → 2000 × 500 / 1276.39 = 783.46 gross, GPM 333.61 × 500 / 1276.39 = 130.68.
  const sep = (await acc.get('/api/eds/gpm313?year=2026&month=9')).body;
  assert.deepEqual([sep.values.G5, sep.values.G6, sep.values.G7], ['783,46', '', '130,68']);
  assert.ok(sep.notes.some((n) => /proporcingai išmokėtai neto sumai/.test(n)));
  // October: the rest of Jonas (1216.54 gross, 202.93 GPM) and all of Ona, who has no pay-outs: by the sheet's date, 8 October.
  const oct = (await acc.get('/api/eds/gpm313?year=2026&month=10')).body;
  const num = (v) => Number(String(v).replace(',', '.'));
  assert.equal(num(oct.values.G5).toFixed(2), (2000 - 783.46 + Number(o.gross)).toFixed(2));
  assert.equal(num(oct.values.G6).toFixed(2), (Number(j.gpm) - 130.68 + Number(o.gpm)).toFixed(2));
  assert.equal(oct.values.G7, '');
  // The two months together declare exactly the sheet.
  assert.equal((num(sep.values.G5) + num(oct.values.G5)).toFixed(2), (Number(j.gross) + Number(o.gross)).toFixed(2));
  assert.equal((num(sep.values.G7) + num(oct.values.G6)).toFixed(2), (Number(j.gpm) + Number(o.gpm)).toFixed(2));
});

test('an employee with pay-outs cannot be dropped from the sheet; a locked period keeps its pay-outs', async () => {
  const r = await acc.post('/api/payroll/runs', {period: '2026-08', payment_date: '2026-08-31'});
  const id = r.body.id;
  assert.equal((await acc.post(`/api/payroll/runs/${id}/payments`, {employee_id: ona.id, date: '2026-08-31', amount: '100', account: '2710'})).status, 200);
  assert.equal((await acc.put(`/api/payroll/runs/${id}`, {remove_employee_id: ona.id})).status, 409);
  assert.equal((await acc.del(`/api/payroll/runs/${id}`)).status, 409);
  const admin = await t.client('admin').login();
  assert.equal((await admin.post('/api/settings/lock-period', {lockedThrough: '2026-08-31'})).status, 200);
  const pay = line((await acc.get(`/api/payroll/runs/${id}`)).body, ona).payments[0];
  assert.equal((await acc.del(`/api/payroll/payments/${pay.id}`)).status, 409, 'the entry is in a locked period');
  assert.equal((await acc.post(`/api/payroll/runs/${id}/payments`, {employee_id: ona.id, date: '2026-08-20', amount: '10', account: '2710'})).status, 409);
});
