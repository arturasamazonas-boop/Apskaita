// Browser test (Chromium via Playwright) of corrections in place:
//   product cards for purchase lines on the review screen, the cost of the sale in the ledger,
//   a ledger entry added, changed and deleted from Didžioji knyga,
//   a sales invoice corrected on the invoice itself and then deleted,
//   pay-outs per employee on the payroll sheet.
// Run: node test-browser/corrections.mjs [screenshot dir]
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright';
import {startTestApp} from '../test/helpers.mjs';
import {ROOT} from '../src/config.mjs';

const shots = process.argv[2] || process.env.SCREENSHOT_DIR || path.join(ROOT, 'var', 'screenshots');
await fs.mkdir(shots, {recursive: true});
const t = await startTestApp();
const browser = await chromium.launch(process.env.PW_CHROMIUM ? {executablePath: process.env.PW_CHROMIUM} : {});
const errors = [], results = [];
const step = async (name, fn) => { const t0 = Date.now(); await fn(); results.push(`✓ ${name} (${Date.now() - t0} ms)`); };
try {
  const acc = await t.client('accountant').login();
  const ctx = await browser.newContext({viewport: {width: 1500, height: 950}, locale: 'lt-LT'});
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  const go = async (hash) => { await page.goto(`${t.base}/${hash}`); };

  await page.goto(t.base + '/');
  await page.getByLabel('El. paštas').fill('buhaltere@test.lt');
  await page.getByLabel('Slaptažodis').fill('test-slaptazodis-123');
  await page.getByRole('button', {name: 'Prisijungti'}).click();
  await page.getByRole('heading', {name: 'Apžvalga'}).waitFor();
  // From here on (the session check before the login answers 401 by design) no console error is expected.
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  let productId;
  await step('review: purchase lines get product cards with one button; approval creates the cards', async () => {
    const d = await acc.post('/api/manual-invoices', {register: 'purchase', series: 'TVR', number: '0246', issueDate: '2026-09-17', counterparty: {name: 'Tvoros ir tinklai, UAB', companyCode: '304455667', vatCode: 'LT777777716'},
      lines: [{description: 'Mišinys klijavimo-armavimo TU-200', quantity: '48', unit: 'vnt', unitPrice: '5.41', taxCode: 'PVM1', vatTreatment: 'deductible'},
        {description: 'Tinklelis armavimo 165g', quantity: '55', unit: 'm2', unitPrice: '0.45', taxCode: 'PVM1', vatTreatment: 'deductible'},
        {description: 'Transporto paslaugos', quantity: '1', unit: 'vnt', unitPrice: '20', taxCode: 'PVM1', accountCode: '6206', lineType: 'service', vatTreatment: 'deductible'}]});
    assert.equal(d.status, 200, JSON.stringify(d.body));
    await go(`#/deze/${d.body.documentId}`);
    await page.getByRole('columnheader', {name: 'Prekės kortelė'}).waitFor();
    await page.getByRole('button', {name: 'Visos prekės – į atsargas su kortelėmis'}).click();
    assert.equal(await page.getByLabel('Prekės kortelė (1 eil.)').inputValue(), '__new');
    assert.equal(await page.getByLabel('Prekės kortelė (2 eil.)').inputValue(), '__new');
    assert.equal(await page.getByLabel('Prekės kortelė (3 eil.)').inputValue(), '', 'the service line gets no card');
    assert.equal(await page.getByLabel('Tipas (1 eil.)').inputValue(), 'inventory');
    await page.screenshot({path: path.join(shots, '30-pirkimas-prekiu-korteles.png')});
    await page.getByRole('button', {name: 'Išsaugoti pakeitimus'}).click();
    await page.getByText('Versija 2').waitFor();
    await page.getByRole('button', {name: /^Patvirtinti/}).click();
    await page.getByText(/Sukurta arba susieta prekių kortelių: 2/).waitFor();
    const cards = (await acc.get('/api/products?limit=50')).body.items;
    assert.deepEqual(cards.map((c) => c.name).sort(), ['Mišinys klijavimo-armavimo TU-200', 'Tinklelis armavimo 165g']);
    productId = cards.find((c) => /Mišinys/.test(c.name)).id;
  });

  let sale;
  await step('ledger: the sale shows its cost; an entry is added, changed and deleted from Didžioji knyga', async () => {
    const s = await acc.post('/api/manual-invoices', {register: 'sales', issueDate: '2026-09-25', counterparty: {name: 'UAB Pirkėjas', companyCode: '301111111'},
      lines: [{productId: String(productId), description: 'Mišinys klijavimo-armavimo TU-200', quantity: '10', unitPrice: '9.00', taxCode: 'PVM1'}]});
    sale = (await acc.post(`/api/proposals/${s.body.proposal.id}/approve`, {contentHash: s.body.proposal.content_hash})).body;
    assert.equal(sale.cogs, '54.10');
    await go('#/ataskaitos/knyga/6000?from=2026-09-01&to=2026-09-30');
    await page.getByRole('button', {name: '+ Naujas įrašas'}).waitFor();
    await page.getByText('54,10').first().waitFor();
    await page.screenshot({path: path.join(shots, '31-didzioji-knyga-savikaina.png')});
    // New entry.
    await page.getByRole('button', {name: '+ Naujas įrašas'}).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel('Data').fill('2026-09-26');
    await dlg.getByLabel('Aprašymas').fill('Kanceliarinės prekės');
    await dlg.locator('tbody tr').nth(0).locator('select').selectOption('6312');
    await dlg.locator('tbody tr').nth(0).locator('input').nth(0).fill('50');
    await dlg.locator('tbody tr').nth(1).locator('select').selectOption('2711');
    await dlg.locator('tbody tr').nth(1).locator('input').nth(1).fill('50');
    await dlg.getByText('sutampa').waitFor();
    await dlg.getByRole('button', {name: 'Registruoti'}).click();
    await page.getByText('Įrašas užregistruotas.').waitFor();
    const id = (await acc.get('/api/journal?limit=5&source=manual')).body.items[0].id;
    // Open it from the ledger of its account, change the amount, save.
    await go('#/ataskaitos/knyga/6312?from=2026-09-01&to=2026-09-30');
    await page.getByRole('button', {name: `#${id}`}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Taisyti'}).click();
    const ed = page.getByRole('dialog');
    await ed.locator('tbody tr').nth(0).locator('input').nth(0).fill('70');
    await ed.locator('tbody tr').nth(1).locator('input').nth(1).fill('70');
    await page.screenshot({path: path.join(shots, '32-iraso-taisymas.png')});
    await ed.getByRole('button', {name: 'Išsaugoti pakeitimus'}).click();
    await page.getByText('Įrašas pataisytas.').waitFor();
    assert.equal(Number((await acc.get(`/api/journal/${id}`)).body.lines[0].debit), 70);
    // Delete it.
    await page.getByRole('button', {name: `#${id}`}).click();
    await page.getByRole('dialog').getByRole('button', {name: 'Ištrinti'}).click();
    await page.getByRole('dialog').last().getByRole('button', {name: 'Ištrinti'}).click();
    await page.getByText('Įrašas ištrintas.').waitFor();
    assert.equal((await acc.get(`/api/journal/${id}`)).status, 404);
    // An entry made from a document: can be re-booked after a warning, has no delete button.
    await go('#/ataskaitos/knyga/6000?from=2026-09-01&to=2026-09-30');
    await page.getByRole('button', {name: `#${sale.journalEntryId}`}).click();
    await page.getByRole('dialog').getByText('trinamas ištrinant patį dokumentą').waitFor({state: 'attached'});
    await page.getByRole('dialog').getByRole('button', {name: 'Taisyti'}).click();
    await page.getByRole('dialog').getByText('Šis įrašas sukurtas iš dokumento').waitFor();
    await page.getByRole('dialog').getByRole('button', {name: 'Uždaryti'}).click();
  });

  await step('sales invoice: corrected on the invoice itself, then deleted from the list', async () => {
    await go(`#/pardavimai/s/${sale.invoiceId}`);
    await page.getByRole('button', {name: 'Taisyti'}).click();
    await page.getByText('toje pačioje sąskaitoje').first().waitFor();
    await page.getByLabel('Kiekis (1 eil.)').fill('20');
    await page.getByRole('button', {name: 'Išsaugoti pakeitimus'}).click();
    await page.getByText('Versija 3').waitFor();
    await page.getByRole('button', {name: /^Patvirtinti/}).click();
    await page.getByText(/užregistruota \(PP 000001\)/).waitFor();
    await go(`#/pardavimai/s/${sale.invoiceId}`);
    await page.getByText(/Sąskaita pataisyta/).waitFor();
    await page.getByText('217,80').first().waitFor();
    assert.equal(await page.getByText('Susiję dokumentai').count(), 0, 'no extra document');
    await page.screenshot({path: path.join(shots, '33-saskaita-pataisyta.png')});
    const list = (await acc.get('/api/invoices?register=sales&limit=50')).body.items;
    assert.equal(list.length, 1);
    await page.getByRole('button', {name: 'Ištrinti'}).click();
    await page.getByRole('dialog').getByText(/bus pašalinta iš pardavimų registro/).waitFor();
    await page.screenshot({path: path.join(shots, '34-saskaitos-trynimas.png')});
    await page.getByRole('dialog').getByRole('button', {name: 'Ištrinti'}).click();
    await page.getByText('Sąskaita ištrinta.').waitFor();
    await page.getByText('Užregistruotų sąskaitų nėra.').waitFor();
    assert.equal((await acc.get('/api/invoices?register=sales&limit=50')).body.items.length, 0);
  });

  await step('payroll sheet: pay-outs per employee with date and amount', async () => {
    await acc.post('/api/employees', {first_name: 'Jonas', last_name: 'Jonaitis', employment_start: '2025-01-01', base_salary: '2000'});
    const r = await acc.post('/api/payroll/runs', {period: '2026-09', payment_date: '2026-10-08'});
    await acc.post(`/api/payroll/runs/${r.body.id}/approve`);
    await go(`#/atlyginimai/${r.body.id}`);
    await page.getByRole('button', {name: 'Jonas Jonaitis išmokėjimai'}).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByText('Priskaičiuota neto 1 276,39').waitFor();
    await dlg.getByLabel('Data').fill('2026-09-20');
    await dlg.getByLabel('Išmokėta suma').fill('500');
    await dlg.getByLabel('Pastaba').fill('Avansas');
    await dlg.getByRole('button', {name: 'Įrašyti išmokėjimą'}).click();
    await dlg.getByText('liko 776,39').waitFor();
    await page.screenshot({path: path.join(shots, '35-du-ismokejimai.png')});
    await dlg.getByRole('button', {name: 'Uždaryti'}).click();
    await page.getByRole('button', {name: 'Jonas Jonaitis išmokėjimai'}).getByText(/500,00 \(liko 776,39\)/).waitFor();
    const g = (await acc.get('/api/eds/gpm313?year=2026&month=9')).body.values;
    assert.equal(g.G7, '130,68');
  });

  assert.deepEqual(errors, [], `browser errors:\n${errors.join('\n')}`);
  console.log(results.join('\n'));
  console.log(`Corrections browser test passed. Screenshots: ${shots}`);
} catch (e) {
  console.log(results.join('\n'));
  await browser.contexts()[0]?.pages()[0]?.screenshot({path: path.join(shots, 'zz-failure.png')}).catch(() => {});
  console.error('FAILED:', e.message, '\nerrors:', errors.join('\n'));
  process.exitCode = 1;
} finally { await browser.close(); await t.close(); }
