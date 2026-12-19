// Browser test (Chromium via Playwright) of what the AI connector's work looks like in the program:
//   an entry made through the connector is marked in the journal and in the audit log,
//   a reconciled bank transaction is taken back with one button (reversal entry, the transaction is open again).
// Run: node test-browser/connector.mjs [screenshot dir]
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright';
import {startTestApp} from '../test/helpers.mjs';
import {ROOT} from '../src/config.mjs';
import {runVia, VIA_AI} from '../src/lib/via.mjs';
import {tx} from '../src/db.mjs';
import {postEntry} from '../src/ledger/ledger.mjs';
import {audit} from '../src/audit.mjs';

const shots = process.argv[2] || process.env.SCREENSHOT_DIR || path.join(ROOT, 'var', 'screenshots');
await fs.mkdir(shots, {recursive: true});
const t = await startTestApp();
const browser = await chromium.launch(process.env.PW_CHROMIUM ? {executablePath: process.env.PW_CHROMIUM} : {});
const errors = [], results = [];
const step = async (name, fn) => { const t0 = Date.now(); await fn(); results.push(`✓ ${name} (${Date.now() - t0} ms)`); };
try {
  const admin = await t.client('admin').login();
  const ctx = await browser.newContext({viewport: {width: 1500, height: 950}, locale: 'lt-LT'});
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(t.base + '/');
  await page.getByLabel('El. paštas').fill('admin@test.lt');
  await page.getByLabel('Slaptažodis').fill('test-slaptazodis-123');
  await page.getByRole('button', {name: 'Prisijungti'}).click();
  await page.getByRole('heading', {name: /Apžvalga|Pradžia/}).first().waitFor();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  if (!(await admin.get('/api/settings/company')).body.onboarding_done) await admin.put('/api/settings/company', {...(await admin.get('/api/settings/company')).body, onboarding_done: true});

  await step('journal and audit log: an entry made through the connector is marked, a person\'s entry is not', async () => {
    // The connector runs the company application in-process inside runVia – the same is done here.
    await runVia(VIA_AI, () => tx(t.app.pool, async (db) => {
      const e = await postEntry(db, {date: '2026-09-01', description: 'Kapitalo įnašas (per jungtį)', sourceType: 'manual', idempotencyKey: 'test:via:1', userId: t.users.admin.id, lines: [{account: '2710', debit: '500'}, {account: '3011', credit: '500'}]});
      await audit(db, {userId: t.users.admin.id, action: 'journal.manual', entityType: 'journal_entry', entityId: e.id});
    }));
    assert.equal((await admin.post('/api/journal', {date: '2026-09-02', description: 'Žmogaus įrašas', lines: [{account: '2710', debit: '10'}, {account: '3011', credit: '10'}]})).status, 200);
    await page.goto(`${t.base}/#/ataskaitos/zurnalas`);
    const ai = page.getByRole('row', {name: /Kapitalo įnašas \(per jungtį\)/});
    await ai.waitFor();
    assert.match(await ai.innerText(), /AI jungtis/);
    assert.doesNotMatch(await page.getByRole('row', {name: /Žmogaus įrašas/}).innerText(), /AI jungtis/);
    await page.screenshot({path: path.join(shots, '60-zurnalas-ai-jungtis.png')});
    await ai.click();
    await page.getByText(/įvesta per AI jungtį/).waitFor();
    await page.keyboard.press('Escape');
    const log = (await admin.get('/api/audit?entityType=journal_entry')).body.items;
    assert.deepEqual(log.map((a) => a.actor).sort(), ['ai_connector', 'user']);
  });

  await step('bank: a reconciled transaction is taken back with a reason; it is open again and the ledger shows the reversal', async () => {
    const bankAcc = await admin.post('/api/bank/accounts', {iban: 'LT307300010000000001', name: 'Pagrindinė'});
    assert.equal(bankAcc.status, 200, JSON.stringify(bankAcc.body));
    const csv = 'Data;Suma;Valiuta;Mokėtojas/gavėjas;Sąskaita;Paskirtis;Operacijos ID\r\n2026-09-10;-0.70;EUR;Bankas;;Mokėjimo mokestis;B-1\r\n';
    const up = await admin.upload([{name: 'israsas.csv', buffer: Buffer.from(csv, 'utf8')}], {workflow: 'bank'});
    const imp = await admin.post('/api/bank/statements/import', {documentId: up.body.results[0].documentId, bankAccountId: bankAcc.body.id, opening: '0', closing: '-0.70'});
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    const row = (await admin.get('/api/bank/transactions')).body.items[0];
    const saved = await admin.put(`/api/bank/transactions/${row.id}/proposal`, {contentHash: row.content_hash, kind: 'fee', allocations: [{kind: 'fee', amount: '0.70', accountCode: '6314', note: 'Banko mokestis'}]});
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal((await admin.post(`/api/bank/transactions/${row.id}/approve`, {contentHash: saved.body.content_hash})).status, 200);
    await page.goto(`${t.base}/#/bankas/tx/${row.id}`);
    await page.getByRole('button', {name: 'Atšaukti sudengimą'}).click();
    await page.getByRole('dialog').getByRole('textbox').fill('Ne banko mokestis');
    await page.screenshot({path: path.join(shots, '61-bankas-atsaukti-sudengima.png')});
    await page.getByRole('dialog').getByRole('button', {name: /Patvirtinti|Gerai|Tęsti|Išsaugoti/}).click();
    await page.getByText('Sudengimas atšauktas.').waitFor();
    await page.getByRole('button', {name: 'Išsaugoti paskirstymą'}).waitFor();
    assert.equal(await page.getByRole('button', {name: 'Atšaukti sudengimą'}).count(), 0);
    const after = (await admin.get(`/api/bank/transactions/${row.id}`)).body;
    assert.notEqual(after.status, 'approved'); assert.equal(after.allocations.length, 0);
    const fee = (await admin.get('/api/reports/trial-balance?from=2026-09-01&to=2026-09-30')).body.rows.find((r) => r.code === '6314');
    assert.equal(Number(fee.debit), 0.7); assert.equal(Number(fee.credit), 0.7); assert.equal(Number(fee.closing), 0);
    await page.screenshot({path: path.join(shots, '62-bankas-po-atsaukimo.png')});
  });

  assert.deepEqual(errors, [], errors.join('\n'));
  console.log(results.join('\n'));
  console.log(`OK – ${results.length} steps; screenshots: ${shots}`);
} catch (e) {
  console.error(results.join('\n'));
  console.error('FAILED:', e.stack || e.message, errors.length ? `\nbrowser errors:\n${errors.join('\n')}` : '');
  process.exitCode = 1;
} finally {
  await browser.close();
  await t.close();
}
